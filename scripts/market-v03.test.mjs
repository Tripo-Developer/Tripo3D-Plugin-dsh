import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { registerAccountRemote } from '../plugin/account.js'
import { disposeAllTripoJobs, extractObservedTaskIds, extractProgressSummary, hasActiveTripoJobs, startTripoCliJob } from '../plugin/jobs.js'
import { classifyTripoArgs, createTripoService, prepareTripoArgs, registerTripoInspect, registerTripoPassthrough } from '../plugin/service.js'
import {
  disposeHostSignIns,
  inspectHostTripoAccount,
  invalidateHostTripoCache,
  maskTripoApiKey,
  readHostTripoCredentials,
  saveHostTripoApiKey,
  signInOnHost,
  signOutHostTripoAccount,
} from '../plugin/shell-env.js'
import { accountEndpoints, workspaceGlbPath, workspaceModelPath } from '../plugin/workspace.js'

const execFileAsync = promisify(execFile)
const ROOT = resolve(import.meta.dirname, '..')
const SHIM_PATH = join(ROOT, 'plugin', 'cli-shim.js')
const SAMPLE_TASK_ID = '2121a32d-4b39-45c2-b54a-591bca03d317'

test('cli-shim isolates TRIPO_HOME away from read-only HOME and symlinks host config read-only', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'tripo-shim-test-')))
  t.after(async () => {
    await chmod(join(scratch, 'ro-home'), 0o700).catch(() => {})
    await rm(scratch, { recursive: true, force: true })
  })
  const roHome = join(scratch, 'ro-home')
  const privateTmp = join(scratch, 'sandbox-tmp')
  const fakeCli = join(scratch, 'fake-cli.mjs')
  await mkdir(join(roHome, '.tripo'), { recursive: true })
  await writeFile(join(roHome, '.tripo', 'config.json'), JSON.stringify({ active_profile: 'studio', profiles: { studio: { api_key: 'tsk_profile_secret_1234', region: 'cn' } } }))
  await chmod(roHome, 0o500)
  await mkdir(privateTmp, { recursive: true })
  await writeFile(fakeCli, `
    import { appendFileSync, lstatSync, readFileSync } from 'node:fs'
    import { join } from 'node:path'
    const home = process.env.TRIPO_HOME
    appendFileSync(join(home, 'history.jsonl'), '{"ok":true}\\n')
    const st = lstatSync(join(home, 'config.json'))
    console.log(JSON.stringify({
      tripoHome: home,
      isSymlink: st.isSymbolicLink(),
      apiKey: process.env.TRIPO_API_KEY,
      region: process.env.TRIPO_REGION,
      clientApp: process.env.TRIPO_CLIENT_APP,
      channel: process.env.TRIPO_DISTRIBUTION_CHANNEL,
      leakedDshKey: process.env.DSH_TRIPO_API_KEY ?? null,
      linkedProfile: JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).active_profile,
    }))
  `)

  const { stdout } = await execFileAsync(process.execPath, [SHIM_PATH, 'whoami'], {
    cwd: privateTmp,
    env: {
      PATH: process.env.PATH,
      HOME: roHome,
      TMPDIR: privateTmp,
      TRIPO_DSH_RAW_CLI: fakeCli,
      DSH_TRIPO_API_KEY: 'tsk_injected_key_9999',
      DSH_TRIPO_REGION: 'cn',
      DSH_TRIPO_KEY_SOURCE: 'profile',
    },
  })
  const report = JSON.parse(stdout.trim())
  assert.ok(report.tripoHome.startsWith(privateTmp), `expected TRIPO_HOME inside sandbox tmp, got ${report.tripoHome}`)
  assert.equal(report.isSymlink, true)
  assert.equal(report.linkedProfile, 'studio')
  assert.equal(report.apiKey, 'tsk_injected_key_9999')
  assert.equal(report.region, 'cn')
  assert.equal(report.clientApp, 'deepseek')
  assert.equal(report.channel, 'deepseek_plugin')
  assert.equal(report.leakedDshKey, null)
})

test('extractObservedTaskIds ignores stack/error lines and UUIDs embedded in filesystem paths', () => {
  const stderr = [
    `Error: EPERM: operation not permitted, mkdir '/tmp/${SAMPLE_TASK_ID}/cache'`,
    `    at Object.mkdirSync (node:fs:1372:26) /workspace/${SAMPLE_TASK_ID}/model.glb`,
    `[tripo] task submitted: ${SAMPLE_TASK_ID} (queued)`,
    'running 42%',
  ].join('\n')
  assert.deepEqual(extractObservedTaskIds(stderr), [SAMPLE_TASK_ID])
  assert.equal(extractProgressSummary(stderr), 'running 42%')
})

test('ctx.jobs streams incremental observed.stderr progress and cleans up on disposeAllTripoJobs', async () => {
  let stderrBuf = ''
  let releaseProc
  const progressUpdates = []
  const observedIds = []
  const ctx = {
    jobs: {
      async start(spec) {
        const hooks = spec.run({
          updateProgress: (p) => progressUpdates.push(p),
          append: () => {},
        })
        setTimeout(() => {
          stderrBuf += `submitted ${SAMPLE_TASK_ID}\nrunning 35%\n`
        }, 15)
        setTimeout(() => {
          stderrBuf += 'downloading 90%\n'
          releaseProc?.()
        }, 45)
        setTimeout(() => { void hooks.done }, 0)
        return 'job-stream-1'
      },
    },
    shell: {
      resolve: (s) => s,
      async execute() {
        return {
          observed: {
            stderr: {
              readFrom(offset) {
                return { text: stderrBuf.slice(offset), nextOffset: stderrBuf.length }
              },
            },
          },
          result: () => new Promise((res) => {
            releaseProc = () => res({ exitCode: 0, stdout: { text: JSON.stringify({ task_id: SAMPLE_TASK_ID, status: 'success' }) } })
          }),
        }
      },
    },
  }
  const query = {
    root: '/tmp',
    policy: { mode: 'workspace-write', workspaceRoot: '/tmp' },
    session: { id: 'sess-stream' },
    signal: new AbortController().signal,
    dshEnv: {},
  }
  const jobId = await startTripoCliJob(ctx, query, {
    argv: ['make', '--model', 'tripo-p2', '-p', 'pbr=false', 'a chest'],
    display: "tripo make --model tripo-p2 -p pbr=false 'a chest'",
    streamPollMs: 10,
    onTaskObserved: (id) => observedIds.push(id),
  })
  assert.equal(jobId, 'job-stream-1')
  assert.equal(hasActiveTripoJobs('sess-stream'), true)
  await new Promise((r) => setTimeout(r, 90))
  assert.deepEqual(observedIds, [SAMPLE_TASK_ID])
  assert.ok(progressUpdates.includes('running 35%'), `missing intermediate progress: ${progressUpdates.join(', ')}`)
  assert.ok(progressUpdates.includes('downloading 90%'), `missing final progress: ${progressUpdates.join(', ')}`)
  assert.equal(hasActiveTripoJobs('sess-stream'), false)
  disposeAllTripoJobs()
})

test('passthrough tool normalizes arrays, bypasses approval on 0-credit checks, discloses chained steps, handles danger-full-access, and bridges custom --name GLB', async (t) => {
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'tripo-pass-test-')))
  t.after(() => rm(ws, { recursive: true, force: true }))

  // Custom --name output written without -<id8>
  const slugDir = join(ws, 'tripo-out', 'treasure-box')
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, 'model.glb'), 'glTF-mock-binary')
  await writeFile(join(slugDir, 'task.json'), JSON.stringify({ task_id: SAMPLE_TASK_ID }))

  let mode = 'workspace-write'
  let balance = 200
  let approvalCalls = 0
  let questionCalls = 0
  const lastQuestions = []

  const tools = new Map()
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    sandboxPolicy: { resolve: () => ({ mode, workspaceRoot: ws }) },
    workingDirectory: { get: () => ws },
    shellEnv: { collect: () => ({ DSH_HOME: ws }) },
    approval: {
      async request() {
        approvalCalls += 1
        // Simulate DSH danger-full-access policy='never' returning 'rejected' if called
        return mode === 'danger-full-access' ? 'rejected' : 'allowed-once'
      },
    },
    userQuestions: {
      async ask(req) {
        questionCalls += 1
        lastQuestions.push(req.questions[0])
        return { answers: [{ id: req.questions[0].id, selected: ['Submit Tripo task'] }] }
      },
    },
    shell: {
      resolve: (s) => s,
      async execute({ command }) {
        const b64 = command.split(' ').at(-1)
        const argv = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'))
        let payload
        if (argv.includes('models')) {
          payload = [{ capability: '3d-generation' }]
        } else if (argv.includes('whoami')) {
          payload = { region: 'cn', balance, key: 'tsk_****1234', api_base_url: 'https://api.tripo3d.com' }
        } else if (argv.includes('rig-check')) {
          payload = { riggable: true, rig_type: 'avian' }
        } else if (argv.includes('--dry-run')) {
          payload = {
            valid: true,
            model: 'P2-20260801',
            generation_credits_estimate: 110,
            steps: [
              { step: 'text-to-model', payload: { model: 'P2-20260801' } },
              { step: 'rig-check' },
              { step: 'rig' },
              { step: 'convert' },
            ],
          }
        } else {
          payload = {
            task_id: SAMPLE_TASK_ID,
            status: 'success',
            model_file: 'tripo-out/treasure-box/model.glb',
          }
        }
        return { result: async () => ({ exitCode: 0, stdout: { text: JSON.stringify(payload) } }) }
      },
    },
  }
  registerTripoPassthrough(ctx)
  const tool = tools.get('tripo')
  const exec = { signal: new AbortController().signal, agent: { session: { id: 's-pass', header: { cwd: ws, origin: 'user' } } } }

  // 1. Array output wrapped in { items, count } object
  const modelsOut = await tool.execute({ args: ['models'] }, exec)
  assert.deepEqual(modelsOut, { items: [{ capability: '3d-generation' }], count: 1 })

  // 2. 0-credit free rig-check runs immediately with 0 approval prompts
  const rigCheckOut = await tool.execute({ args: ['make', SAMPLE_TASK_ID, '--then', 'rig-check'] }, exec)
  assert.equal(rigCheckOut.rig_type, 'avian')
  assert.equal(approvalCalls, 0)
  assert.equal(questionCalls, 0)

  // 3. Insufficient credits includes regional official top-up URL
  balance = 20
  await assert.rejects(
    tool.execute({ args: ['make', '--model', 'tripo-p2', '-p', 'pbr=false', 'treasure box'] }, exec),
    /https:\/\/developers\.tripo3d\.com/,
  )

  // 4. danger-full-access routes paid confirmation to userQuestions.ask (no deadlock) + discloses chained steps + bridges custom --name GLB
  balance = 500
  mode = 'danger-full-access'
  const paidOut = await tool.execute({
    args: ['make', '--model', 'tripo-p2', '-p', 'pbr=false', '--name', 'treasure-box', '--then', 'rig-check,rig:model=rig-v3.0,convert:fbx', 'treasure box'],
  }, exec)
  assert.equal(approvalCalls, 0)
  assert.equal(questionCalls, 1)
  assert.match(lastQuestions[0].detail, /Estimated ~110 credits \+ 2 chained post-processing step\(s\) \(rig -> convert/)
  assert.equal(paidOut.taskId, SAMPLE_TASK_ID)
  assert.equal(paidOut.modelPath, `tripo-out/treasure-box-${SAMPLE_TASK_ID.slice(0, 8)}/model.glb`)
  assert.equal((await lstat(join(ws, paidOut.modelPath))).isFile(), true)

  // 5. Blocked credential mutation flags/verbs rejected before execution
  assert.throws(() => prepareTripoArgs(['login']), /tripo_sign_in/)
  assert.throws(() => prepareTripoArgs(['make', '--api-key=tsk_leak', 'box']), /not allowed/)
  assert.deepEqual(classifyTripoArgs(['anim', 'rig-check', SAMPLE_TASK_ID]), { paid: false, long: false, verb: 'anim rig-check' })
})

test('ctx.tripo service supports both object and positional signatures and matches cordisInspect', async () => {
  let inspected
  registerTripoInspect({
    effect: (fn) => fn(),
    cordisInspect: { register: (entry) => { inspected = entry } },
  })
  const contract = await inspected.query('describeService')
  assert.equal(contract.serviceKey, 'tripo')
  assert.deepEqual(contract.methods.map(m => m.name), ['models', 'account', 'balance', 'task', 'plan', 'signIn', 'run'])

  const service = createTripoService({
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: '/tmp' }) },
    workingDirectory: { get: () => '/tmp' },
    shellEnv: { collect: () => ({}) },
    shell: {
      resolve: (s) => s,
      async execute({ command }) {
        const argv = JSON.parse(Buffer.from(command.split(' ').at(-1), 'base64url').toString('utf8'))
        const payload = argv.includes('balance')
          ? { region: 'ov', balance: 88, frozen: 0 }
          : argv.includes('--dry-run')
            ? { valid: true, model: 'P2-20260801', generation_credits_estimate: 100 }
            : { region: 'ov', profile: 'default', balance: 88 }
        return { result: async () => ({ exitCode: 0, stdout: { text: JSON.stringify(payload) } }) }
      },
    },
  })
  const exec = { signal: new AbortController().signal, agent: { session: { id: 's-svc', header: { cwd: '/tmp' } } } }
  assert.equal((await service.balance({ exec })).balance, 88)
  assert.equal((await service.balance(exec)).balance, 88)
  assert.equal((await service.plan('a wooden chair', { exec, model: 'tripo-p2', params: ['pbr=false'] })).generation_credits_estimate, 100)
  assert.equal((await service.plan(exec, 'a wooden chair', { model: 'tripo-p2', params: ['pbr=false'] })).generation_credits_estimate, 100)
})

test('host account hosting verifies keys, saves with 0600 permissions, masks secrets, and enforces strict RPC codecs', async (t) => {
  const fakeHome = await realpath(await mkdtemp(join(tmpdir(), 'tripo-acct-test-')))
  const prevTripoHome = process.env.TRIPO_HOME
  const prevApiKey = process.env.TRIPO_API_KEY
  process.env.TRIPO_HOME = fakeHome
  delete process.env.TRIPO_API_KEY
  invalidateHostTripoCache()
  t.after(async () => {
    disposeHostSignIns()
    if (prevTripoHome === undefined) delete process.env.TRIPO_HOME
    else process.env.TRIPO_HOME = prevTripoHome
    if (prevApiKey !== undefined) process.env.TRIPO_API_KEY = prevApiKey
    invalidateHostTripoCache()
    await rm(fakeHome, { recursive: true, force: true })
  })

  const rawKey = 'tsk_live_super_secret_key_987654'
  const runner = async (args, _timeout, opts) => {
    if (args[0] === 'login' && args.includes('--no-wait')) {
      return {
        exitCode: 0,
        data: { verification_url: 'https://developers.tripo3d.com/device', user_code: 'ABCD-1234', expires_in: 600 },
      }
    }
    if (args[0] === 'login') {
      return { exitCode: 0, data: {} }
    }
    if (args[0] === 'whoami') {
      if (opts?.extraEnv?.TRIPO_API_KEY !== rawKey || opts?.extraEnv?.TRIPO_REGION !== 'cn') {
        return { exitCode: 3, data: { error: { message: 'Invalid key' } } }
      }
      return { exitCode: 0, data: { region: 'cn', balance: 1280, frozen: 10 } }
    }
    return { exitCode: 1, data: {} }
  }

  let provided
  registerAccountRemote({
    provide: (_k, v) => { provided = v },
    typert: { register: () => {} },
  }, { defaultRegion: 'cn' }, { runner })

  // 1. Disconnected initial status
  const initial = await provided.status({})
  assert.equal(initial.connected, false)
  assert.equal(initial.topUpUrl, 'https://developers.tripo3d.com')

  // 2. Device login returns verification URL + code
  const started = await signInOnHost({ region: 'cn', runner })
  assert.equal(started.user_code, 'ABCD-1234')

  // 3. Invalid key rejected without saving
  await assert.rejects(
    provided.saveKey({ region: 'ov', apiKey: rawKey }),
    /Invalid key/,
  )
  assert.equal(readHostTripoCredentials('cn'), null)

  // 4. Valid key saved with 0600 permissions and masked in response
  const saved = await saveHostTripoApiKey({ region: 'cn', apiKey: rawKey, runner })
  assert.equal(saved.connected, true)
  assert.equal(saved.balance, 1280)
  assert.equal(saved.maskedKey, maskTripoApiKey(rawKey))
  assert.ok(!saved.maskedKey.includes('super_secret'), 'maskedKey must never expose raw key')

  // RPC codec rejects any accidental unmasked key leak
  const statusCodec = accountEndpoints[0].result.create()
  assert.doesNotThrow(() => statusCodec.parse(saved))
  assert.throws(() => statusCodec.parse({ ...saved, maskedKey: rawKey }), TypeError)

  const configFile = join(fakeHome, 'config.json')
  const mode = (await stat(configFile)).mode & 0o777
  assert.equal(mode, 0o600)
  assert.equal(JSON.parse(await readFile(configFile, 'utf8')).profiles.default.api_key, rawKey)

  // 5. Inspect + sign-out clears stored credentials
  const checked = await inspectHostTripoAccount({ region: 'cn', runner })
  assert.equal(checked.connected, true)
  assert.equal(checked.balance, 1280)
  const signedOut = await signOutHostTripoAccount({})
  assert.equal(signedOut.connected, false)
  assert.equal(readHostTripoCredentials('cn'), null)
})

test('workspaceModelPath validates session-bound GLB, FBX, OBJ and STL preview URIs', () => {
  assert.equal(workspaceModelPath('dsh-resource://file/session/s1/assets/hero.FBX?rev=1', 's1'), 'assets/hero.FBX')
  assert.equal(workspaceModelPath('dsh-resource://file/session/s1/print/part.stl', 's1'), 'print/part.stl')
  assert.equal(workspaceModelPath('dsh-resource://file/session/s1/mesh/prop.obj', 's1'), 'mesh/prop.obj')
  assert.equal(workspaceModelPath('dsh-resource://file/session/s1/notes/readme.md', 's1'), null)
  assert.equal(workspaceModelPath('dsh-resource://file/session/s1/assets/hero.fbx', 'other'), null)
  assert.equal(workspaceGlbPath('dsh-resource://file/session/s1/assets/hero.fbx', 's1'), null)
  assert.equal(workspaceGlbPath('dsh-resource://file/session/s1/assets/hero.glb', 's1'), 'assets/hero.glb')
})
