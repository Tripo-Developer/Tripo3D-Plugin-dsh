import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { registerPaidTools } from '../plugin/paid.js'

const input = {
  operation: 'generate', region: 'cn', profile: 'studio',
  model: 'tripo-v3.1', prompt: "A 'stone' arch", texture: false,
}
const taskId = '2121a32d-4b39-45c2-b54a-591bca03d317'
const approve = 'Submit Tripo task'
const reject = 'Cancel'
const answer = label => ({ answers: [{ id: 'tripo-submit', selected: [label] }] })

function fixture({ ask = async () => answer(approve), submission = { task_id: taskId }, dryRun } = {}) {
  const workspaceRoot = tmpdir()
  const execFor = id => ({
    agent: { session: { id, header: { cwd: workspaceRoot, origin: 'user' } } },
    signal: new AbortController().signal,
  })
  const calls = { plans: [], submissions: [], questions: [] }
  const identity = {
    profile: input.profile, source: `profile:${input.profile}`, region: input.region,
    key: 'masked-before', balance: 100, api_base_url: 'https://example.invalid/',
  }
  const tools = new Map()
  registerPaidTools({
    tools: { register(tool) { tools.set(tool.name, tool) } },
    userQuestions: { async ask(request) { calls.questions.push(request); return await ask(request) } },
    sandboxPolicy: { resolve() { return { mode: 'workspace-write', workspaceRoot } } },
    shellEnv: { collect() { return {} } },
    shell: {
      resolve(spec) { return spec },
      async execute(spec) {
        assert.equal(spec.workdir, workspaceRoot)
        const command = spec.command
        let data
        if (command.startsWith('tripo whoami ')) {
          data = identity
        } else if (command.startsWith('tripo task get ')) {
          const id = command.split(' ')[3]
          data = { task_id: id, status: 'success', type: 'animate_rig', input: { topology: 'biped', model: 'v3.0-20260909' } }
        } else {
          assert.match(command, /^node -e /)
          assert.ok(!command.includes(input.prompt))
          const args = JSON.parse(Buffer.from(command.split(' ').at(-1), 'base64url').toString())
          if (!dryRun) assert.equal(args.at(-2), '--')
          if (args[3] === 'task' && args[4] === 'get') {
            data = { task_id: args.at(-1), status: 'success', type: 'animate_rig', input: { topology: 'biped', model: 'v3.0-20260909' } }
          } else if (args.includes('--dry-run')) {
            calls.plans.push(args)
            data = dryRun ? dryRun(args) : {
              valid: true, generation_credits_estimate: 10, warnings: [], errors: [],
              steps: [{ endpoint: '/v3/generation/text-to-model', payload: {
                prompt: args.at(-1), model: 'v3.1-20260211', texture: false, pbr: false,
              } }],
            }
          } else {
            calls.submissions.push(args)
            data = submission
          }
        }
        return { async result() { return { exitCode: 0, stdout: { text: JSON.stringify(data), truncated: false } } } }
      },
    },
  })
  const exec = execFor('owner')
  return {
    exec, calls, identity,
    estimate: (overrides = {}) => tools.get('tripo_estimate').execute({ ...input, ...overrides }, exec),
    submit: (quoteId, owner = exec) => tools.get('tripo_submit').execute({ quoteId }, owner),
    anotherSession: execFor('another'),
  }
}

test('quotes an exact request without creating a task, then one native approval submits those same arguments', async () => {
  const { calls, exec, estimate, submit } = fixture()
  const quote = await estimate()
  assert.equal(quote.estimatedCredits, 10)
  assert.equal(quote.model, 'v3.1-20260211')
  assert.equal(quote.prompt, input.prompt)
  assert.doesNotMatch(JSON.stringify(quote), /masked-before|example\.invalid/)
  assert.equal(calls.plans.length, 1)
  assert.equal(calls.questions.length, 0)
  assert.equal(calls.submissions.length, 0)

  assert.deepEqual(await submit(quote.quoteId), { taskId, status: 'queued', region: input.region, profile: input.profile })
  const [request] = calls.questions
  const [question] = request.questions
  assert.equal(request.agent, exec.agent)
  assert.equal(request.signal, exec.signal)
  assert.deepEqual(question.intent, { kind: 'approval', approve, reject })
  assert.match(question.detail, /10 credits/)
  assert.ok(question.detail.includes(input.prompt))
  assert.deepEqual(calls.submissions, [calls.plans[0].filter(arg => arg !== '--dry-run')])
})

test('quotes H3.5 through the same CLI call and still rejects other generation models', async () => {
  const { calls, estimate } = fixture()
  await estimate({ model: 'tripo-v3.5' })
  const [args] = calls.plans
  assert.equal(args[args.indexOf('--model') + 1], 'tripo-v3.5')
  await assert.rejects(estimate({ model: 'tripo-v3.0' }), /tripo-v3\.1, tripo-v3\.5 or tripo-p2/)
  assert.equal(calls.plans.length, 1)
})

test('denial consumes the quote without any paid CLI invocation', async () => {
  const { calls, estimate, submit } = fixture({ ask: async () => answer(reject) })
  const { quoteId } = await estimate()
  assert.equal((await submit(quoteId)).status, 'cancelled')
  assert.equal((await submit(quoteId)).status, 'alreadyUsed')
  assert.equal(calls.questions.length, 1)
  assert.equal(calls.submissions.length, 0)
})

test('a concurrent call cannot consume a quote waiting for the first decision', async () => {
  let decide
  const consent = new Promise(resolve => { decide = resolve })
  const { calls, estimate, submit } = fixture({ ask: () => consent })
  const { quoteId } = await estimate()
  const original = submit(quoteId)
  try {
    assert.equal((await submit(quoteId)).status, 'alreadyUsed')
    assert.equal(calls.questions.length, 1)
    assert.equal(calls.submissions.length, 0)
  } finally {
    decide(answer(approve))
  }
  assert.equal((await original).taskId, taskId)
  assert.equal(calls.submissions.length, 1)
})

test('a quote from a different session cannot prompt or submit', async () => {
  const { calls, estimate, submit, anotherSession } = fixture()
  const { quoteId } = await estimate()
  assert.equal((await submit(quoteId, anotherSession)).status, 'expired')
  assert.equal(calls.questions.length, 0)
  assert.equal(calls.submissions.length, 0)
  assert.equal((await submit(quoteId)).taskId, taskId)
})

test('a change of effective account after quoting blocks even an approved submission', async () => {
  const { calls, identity, estimate, submit } = fixture()
  const { quoteId } = await estimate()
  identity.key = 'masked-after'
  assert.equal((await submit(quoteId)).status, 'unavailable')
  assert.equal(calls.questions.length, 1)
  assert.equal(calls.submissions.length, 0)
})

test('a submission without a valid task ID is unknown and the quote cannot be replayed', async () => {
  const { calls, estimate, submit } = fixture({ submission: {} })
  const { quoteId } = await estimate()
  const result = await submit(quoteId)
  assert.equal(result.status, 'unknown')
  assert.equal(result.taskId, undefined)
  assert.match(result.error, /Check account usage and task history/)
  assert.equal((await submit(quoteId)).status, 'alreadyUsed')
  assert.equal(calls.submissions.length, 1)
})

test('image generation and processing steps keep the dry-run payload and the list price', async () => {
  const image = '/tmp/front.png'
  const side = '/tmp/left.png'
  const chain = 'chain legality unverified: upstream task type unknown for the fixture'
  const { estimate } = fixture({ dryRun(args) {
    if (args.includes(side)) {
      return { valid: true, generation_credits_estimate: 110, warnings: [], errors: [], steps: [{ endpoint: '/v3/generation/multiview-to-model', payload: {
        inputs: [{ front: `<upload:${image}>` }, { left: `<upload:${side}>` }], texture: true, pbr: false, model: 'P2',
      } }] }
    }
    if (args.includes(image)) {
      return { valid: true, generation_credits_estimate: 30, warnings: [], errors: [], steps: [{ endpoint: '/v3/generation/image-to-model', payload: {
        input: `<upload:${image}>`, texture: true, pbr: false, model: 'v3.1',
      } }] }
    }
    if (args.some(arg => String(arg).startsWith('decimate:'))) {
      return { valid: true, warnings: [chain], errors: [], steps: [{ endpoint: '/v3/mesh/decimate', payload: { input: '<upstream>', face_limit: 5000 } }] }
    }
    if (args.includes('--then') && args.includes('segment')) {
      return { valid: true, warnings: [chain], errors: [], steps: [{ endpoint: '/v3/mesh/segment', payload: { input: '<upstream>' } }] }
    }
    if (args.some(arg => String(arg).startsWith('convert:'))) {
      return { valid: true, warnings: [chain], errors: [], steps: [{ endpoint: '/v3/models/convert', payload: { input: '<upstream>', format: 'FBX' } }] }
    }
    if (args.includes('detailed')) {
      return { valid: true, warnings: ['remote input availability, upstream task state and server-side acceptance are not checked by this offline plan'], errors: [], steps: [{ endpoint: '/v3/models/texture', payload: {
        model: 'v3.5', input: taskId, texture_quality: 'detailed', pbr: false, texture_prompt: { text: 'copper' },
      } }] }
    }
    if (args.some(arg => String(arg).includes('spec=mixamo'))) {
      return { valid: true, warnings: [chain], errors: [], steps: [{ endpoint: '/v3/animations/rig', payload: {
        input: '<upstream>', model: 'v3.0-20260909', rig_type: 'biped', spec: 'mixamo', out_format: 'glb',
      } }] }
    }
    throw new Error(`unexpected plan ${args.join(' ')}`)
  } })
  const cleared = { prompt: undefined, model: undefined, texture: undefined }
  const picture = await estimate({ ...cleared, images: [image], model: 'tripo-v3.1', texture: true })
  assert.equal(picture.estimatedCredits, 30)
  const views = await estimate({ ...cleared, images: [image, side], model: 'tripo-p2', texture: true })
  assert.equal(views.estimatedCredits, 110)
  const texture = await estimate({ ...cleared, operation: 'texture', taskId, prompt: 'copper', quality: 'detailed' })
  assert.equal(texture.estimatedCredits, 20)
  const rig = await estimate({ ...cleared, operation: 'rig', taskId, bodyType: 'biped', spec: 'mixamo' })
  assert.equal(rig.spec, 'mixamo')
  assert.equal(rig.estimatedCredits, 25)
  const decimate = await estimate({ ...cleared, operation: 'decimate', taskId, faceLimit: 5000 })
  assert.equal(decimate.estimatedCredits, 30)
  const segment = await estimate({ ...cleared, operation: 'segment', taskId })
  assert.equal(segment.estimatedCredits, 40)
  const converted = await estimate({ ...cleared, operation: 'convert', taskId, format: 'FBX' })
  assert.equal(converted.estimatedCredits, 5)
  assert.equal(converted.format, 'FBX')
})
