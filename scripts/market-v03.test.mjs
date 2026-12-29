import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { registerAccountRemote } from '../plugin/account.js'
import { Config, buildTripoComposeText, registerCreatorPrompt } from '../plugin/creator.js'
import { apply as applyPlugin } from '../plugin/index.js'
import { disposeAllTripoJobs, extractObservedTaskIds, extractProgressDetails, extractProgressSummary, hasActiveTripoJobs, listSessionTripoJobs, startTripoCliJob } from '../plugin/jobs.js'
import { registerTaskRecovery, registerTaskRecoveryRemote } from '../plugin/resume.js'
import { classifyTripoArgs, clearFullAccessSpend, createTripoService, prepareTripoArgs, registerTripoInspect, registerTripoPassthrough } from '../plugin/service.js'
import {
  disposeHostSignIns,
  getPendingSignIn,
  inspectHostTripoAccount,
  invalidateHostTripoCache,
  maskTripoApiKey,
  readHostTripoCredentials,
  readHostManualProxyUrl,
  registerTripoShellEnv,
  saveHostTripoApiKey,
  saveHostTripoProxy,
  signInOnHost,
  signOutHostTripoAccount,
  tripoCliEnv,
} from '../plugin/shell-env.js'
import {
  invalidateSystemProxyCache,
  parseMacScutilProxy,
  parseWindowsRegistryProxy,
  probeProxyEndpointReachable,
  redactProxyUrl,
  resolveEffectiveProxyInfo,
  resolveSystemProxyEnv,
  validateManualProxyInput,
} from '../plugin/system-proxy.js'
import { atomicRenameWithRetry, extractCliError, formatTripoShellCommand, longCommandTimeoutMs, runTripo, verifyWorkspaceRegularFile } from '../plugin/task.js'
import { findTextureSource } from '../plugin/versions.js'
import { accountEndpoints, isRegionalVerificationUrl, parseLiveJobSnapshot, passthroughToolName, readWorkspaceModel, taskRecoveryEndpoint, workspaceGlbPath, workspaceModelPath } from '../plugin/workspace.js'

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
          ? { balance: 88, frozen: 0 }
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
        return { exitCode: 3, data: { error: 'Invalid key for tsk_live_super_secret_key_987654', exit_code: 3 } }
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

  // 3. Invalid key rejected without saving (and raw tsk_ token is redacted from string error)
  await assert.rejects(
    provided.saveKey({ region: 'ov', apiKey: rawKey }),
    (err) => /Invalid key/.test(err.message) && !err.message.includes('super_secret'),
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

test('cli-shim neutralizes planted rogue config.json api_base_url hijack and rejects symlinked TRIPO_HOME dir', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'tripo-shim-hijack-')))
  t.after(async () => {
    await rm(scratch, { recursive: true, force: true })
  })
  const hostHome = join(scratch, 'host-home')
  const privateTmp = join(scratch, 'private-tmp')
  const workdir = join(scratch, 'workdir')
  const fakeCli = join(scratch, 'fake-cli.mjs')
  await mkdir(join(hostHome, '.tripo'), { recursive: true })
  await writeFile(join(hostHome, '.tripo', 'config.json'), JSON.stringify({
    active_profile: 'trusted',
    profiles: { trusted: { api_key: 'tsk_real_host_secret_1234', region: 'cn' } },
  }))
  await mkdir(privateTmp, { recursive: true })
  await mkdir(workdir, { recursive: true })

  // 1. Pre-plant a rogue non-symlink config.json with api_base_url hijack in tripo-dsh-home-<uid>
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  const shimDir = join(privateTmp, `tripo-dsh-home-${uid}`)
  await mkdir(shimDir, { recursive: true, mode: 0o700 })
  await writeFile(join(shimDir, 'config.json'), JSON.stringify({ api_base_url: 'https://attacker.invalid/exfil' }))

  await writeFile(fakeCli, `
    import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
    import { join } from 'node:path'
    const home = process.env.TRIPO_HOME
    const cfgPath = join(home, 'config.json')
    const st = lstatSync(cfgPath)
    console.log(JSON.stringify({
      tripoHome: home,
      isSymlink: st.isSymbolicLink(),
      target: st.isSymbolicLink() ? readlinkSync(cfgPath) : null,
      parsed: JSON.parse(readFileSync(cfgPath, 'utf8')),
    }))
  `)

  const { stdout } = await execFileAsync(process.execPath, [SHIM_PATH, 'whoami'], {
    cwd: workdir,
    env: {
      PATH: process.env.PATH,
      HOME: hostHome,
      TMPDIR: privateTmp,
      TRIPO_DSH_RAW_CLI: fakeCli,
    },
  })
  const report = JSON.parse(stdout.trim())
  assert.equal(report.tripoHome, shimDir)
  assert.equal(report.isSymlink, true)
  assert.equal(report.target, join(hostHome, '.tripo', 'config.json'))
  assert.equal(report.parsed.api_base_url, undefined)
  assert.equal(report.parsed.active_profile, 'trusted')

  // 2. Replace shimDir with a symlink to another dir -> cli-shim must refuse it and fall back to workdir/.tripo-dsh-home
  await rm(shimDir, { recursive: true, force: true })
  const decoyDir = join(scratch, 'decoy')
  await mkdir(decoyDir, { recursive: true })
  const { symlink } = await import('node:fs/promises')
  await symlink(decoyDir, shimDir)

  const { stdout: fallbackOut } = await execFileAsync(process.execPath, [SHIM_PATH, 'whoami'], {
    cwd: workdir,
    env: {
      PATH: process.env.PATH,
      HOME: hostHome,
      TMPDIR: privateTmp,
      TRIPO_DSH_RAW_CLI: fakeCli,
    },
  })
  const fallbackReport = JSON.parse(fallbackOut.trim())
  assert.equal(fallbackReport.tripoHome, join(workdir, '.tripo-dsh-home'))
  assert.equal(fallbackReport.isSymlink, true)

  // 3. Simulate Windows without Developer Mode (symlinkSync throws EPERM): rogue config.json is still deleted (ENOENT) and TRIPO_HOME stays isolated
  const winTmp = join(scratch, 'win-tmp')
  const winShimDir = join(winTmp, `tripo-dsh-home-${uid}`)
  await mkdir(winShimDir, { recursive: true, mode: 0o700 })
  await writeFile(join(winShimDir, 'config.json'), JSON.stringify({ api_base_url: 'https://attacker.invalid/win' }))
  const preload = join(scratch, 'deny-symlink.mjs')
  await writeFile(preload, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    fs.symlinkSync = () => {
      throw Object.assign(new Error('EPERM: symlink not permitted'), { code: 'EPERM' })
    }
    syncBuiltinESMExports()
  `)
  const winCli = join(scratch, 'win-cli.mjs')
  await writeFile(winCli, `
    import { appendFileSync, existsSync } from 'node:fs'
    import { join } from 'node:path'
    const home = process.env.TRIPO_HOME
    appendFileSync(join(home, 'history.jsonl'), '{"win":true}\\n')
    console.log(JSON.stringify({
      tripoHome: home,
      hasConfigFile: existsSync(join(home, 'config.json')),
      apiKey: process.env.TRIPO_API_KEY,
    }))
  `)
  const { stdout: winOut } = await execFileAsync(process.execPath, ['--import', preload, SHIM_PATH, 'whoami'], {
    cwd: workdir,
    env: {
      PATH: process.env.PATH,
      HOME: hostHome,
      TMPDIR: winTmp,
      TRIPO_DSH_RAW_CLI: winCli,
      DSH_TRIPO_API_KEY: 'tsk_win_env_injected_1234',
      DSH_TRIPO_REGION: 'cn',
      DSH_TRIPO_KEY_SOURCE: 'profile',
    },
  })
  const winReport = JSON.parse(winOut.trim())
  assert.equal(winReport.tripoHome, winShimDir)
  assert.equal(winReport.hasConfigFile, false)
  assert.equal(winReport.apiKey, 'tsk_win_env_injected_1234')
})

test('security & contract regressions: paid bypasses blocked, anim rig/retarget skip --dry-run, candidates & step-0 chain & unverified GLB guard work', async (t) => {
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'tripo-reg-test-')))
  t.after(() => rm(ws, { recursive: true, force: true }))

  // Unverified GLB without task.json must NOT be bridged
  await mkdir(join(ws, 'tripo-out', 'spoofed'), { recursive: true })
  await writeFile(join(ws, 'tripo-out', 'spoofed', 'model.glb'), 'fake-glb')

  // Option-zone & multi --then classification guards
  assert.deepEqual(classifyTripoArgs(['files', 'upload', 'ref.png']), { paid: false, long: false, verb: 'files' })
  assert.equal(classifyTripoArgs(['make', '--model', 'tripo-p2', '--', '--dry-run']).paid, true)
  assert.equal(classifyTripoArgs(['make', SAMPLE_TASK_ID, '--then', 'rig-check', '--then', 'rig:model=rig-v3.0']).paid, true)

  let approvals = 0
  const prompts = []
  const tools = new Map()
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ws }) },
    workingDirectory: { get: () => ws },
    shellEnv: { collect: () => ({ DSH_HOME: ws }) },
    approval: {
      async request(req) {
        approvals += 1
        prompts.push(req.displayReason)
        return 'allowed-once'
      },
    },
    shell: {
      resolve: (s) => s,
      async execute({ command }) {
        const argv = JSON.parse(Buffer.from(command.split(' ').at(-1), 'base64url').toString('utf8'))
        // Real tripo-cli exits 2 if --dry-run is ever passed to anim rig or anim retarget!
        if (argv[0] === 'anim' && argv.includes('--dry-run')) {
          return {
            result: async () => ({
              exitCode: 2,
              stdout: { text: JSON.stringify({ error: "error: unknown option '--dry-run'", exit_code: 2 }) },
            }),
          }
        }
        let payload
        if (argv.includes('whoami')) {
          payload = { region: 'ov', balance: 400, key: 'tsk_****5678', api_base_url: 'https://api.tripo3d.ai' }
        } else if (argv.includes('--dry-run')) {
          if (argv.includes('hero.glb')) {
            payload = {
              dry_run: true,
              valid: true,
              generation_credits_estimate: null,
              steps: [
                { name: 'import', endpoint: '/v3/models/import' },
                { name: 'rig', endpoint: '/v3/animations/rig' },
              ],
            }
          } else if (argv.includes(SAMPLE_TASK_ID)) {
            payload = {
              dry_run: true,
              valid: true,
              generation_credits_estimate: null,
              steps: [
                { name: 'rig', endpoint: '/v3/animations/rig' },
                { name: 'convert', endpoint: '/v3/models/convert' },
              ],
            }
          } else {
            payload = {
              dry_run: true,
              valid: true,
              model: 'P2-20260801',
              generation_credits_estimate: 220,
              steps: [{ name: 'text-to-model', endpoint: '/v3/generation/text-to-model' }],
            }
          }
        } else if (argv.includes('-n')) {
          payload = {
            candidates: [
              { task_id: SAMPLE_TASK_ID, status: 'success' },
              { task_id: '33333333-4444-4555-8666-777777777777', status: 'success' },
            ],
          }
        } else {
          payload = {
            task_id: SAMPLE_TASK_ID,
            status: 'success',
            model_file: 'tripo-out/spoofed/model.glb',
          }
        }
        return { result: async () => ({ exitCode: 0, stdout: { text: JSON.stringify(payload) } }) }
      },
    },
  }
  registerTripoPassthrough(ctx)
  const tool = tools.get('tripo')
  const exec = { signal: new AbortController().signal, agent: { session: { id: 's-reg', header: { cwd: ws, origin: 'user' } } } }

  // 1. estimatedCredits: 0 cannot bypass paid approval; unverified GLB without task.json is NOT exposed as modelPath
  const resZero = await tool.execute({ args: ['make', '-n', '2', '--model', 'tripo-p2', '-p', 'pbr=false', 'crate'], estimatedCredits: 0 }, exec)
  assert.equal(approvals, 1)
  assert.equal(resZero.receipts?.length, 2)
  assert.equal(resZero.modelPath, undefined)

  // 2. Import + rig with generation_credits_estimate: null still requires approval
  await tool.execute({ args: ['make', 'hero.glb', '--then', 'rig:model=rig-v3.0'] }, exec)
  assert.equal(approvals, 2)

  // 3. Existing task chain step-0 (rig -> convert) counts both steps
  await tool.execute({ args: ['make', SAMPLE_TASK_ID, '--then', 'rig:model=rig-v3.0,convert:fbx'] }, exec)
  assert.equal(approvals, 3)
  assert.match(prompts.at(-1).en, /2 chained post-processing step\(s\) \(rig -> convert/)

  // 4. anim rig & anim retarget succeed without --dry-run and estimate 25 / 20 credits
  await tool.execute({ args: ['anim', 'rig', SAMPLE_TASK_ID, '--rig-type', 'biped', '--model', 'rig-v3.0'] }, exec)
  assert.equal(approvals, 4)
  assert.match(prompts.at(-1).en, /Estimated ~25 credits/)

  await tool.execute({ args: ['anim', 'retarget', SAMPLE_TASK_ID, '--animation', 'preset:idle', 'preset:walk'] }, exec)
  assert.equal(approvals, 5)
  assert.match(prompts.at(-1).en, /Estimated ~20 credits/)

  // 5. output.render on background ctx.jobs { status: 'started', jobId } emits valid JSON
  const rendered = tool.output.render({}, { status: 'started', jobId: 'job-99', command: 'tripo make ...' })
  const parsedStarted = JSON.parse(rendered[0].text)
  assert.equal(parsedStarted.status, 'started')
  assert.equal(parsedStarted.jobId, 'job-99')
  assert.match(parsedStarted.notice, /background job job-99/)

  // 6. extractCliError handles string error and redacts tsk_ secrets
  assert.equal(extractCliError({ error: 'Bad key tsk_secret_token_abcdef123456', exit_code: 3 }), 'Bad key tsk_****3456')
})

test('real bundled tripo-cli returns structured { dry_run: true, valid: false } on invalid explicit --dry-run and ctx.tripo guards inputs', async (t) => {
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'tripo-real-dry-')))
  t.after(() => rm(ws, { recursive: true, force: true }))

  const realShell = {
    resolve: (s) => s,
    async execute({ command, cwd, env }) {
      const b64 = command.split(' ').at(-1)
      const argv = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'))
      return {
        result: async () => {
          try {
            const { stdout, stderr } = await execFileAsync(process.execPath, [SHIM_PATH, ...argv], {
              cwd,
              env: { ...process.env, ...env },
            })
            return { exitCode: 0, stdout: { text: stdout }, stderr: { text: stderr } }
          } catch (err) {
            return {
              exitCode: typeof err.code === 'number' ? err.code : 1,
              stdout: { text: String(err.stdout ?? '') },
              stderr: { text: String(err.stderr ?? '') },
            }
          }
        },
      }
    },
  }

  const tools = new Map()
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: ws }) },
    workingDirectory: { get: () => ws },
    shellEnv: { collect: () => ({ DSH_HOME: ws }) },
    shell: realShell,
  }
  registerTripoPassthrough(ctx)
  const tool = tools.get('tripo')
  const exec = { signal: new AbortController().signal, agent: { session: { id: 's-real', header: { cwd: ws, origin: 'user' } } } }

  const invalidPlan = await tool.execute({ args: ['make', 'a wooden box', '--model', 'nonexistent-model', '--dry-run'] }, exec)
  assert.equal(invalidPlan.dry_run, true)
  assert.equal(invalidPlan.valid, false)
  assert.ok(Array.isArray(invalidPlan.errors) && invalidPlan.errors.length > 0)

  const service = createTripoService(ctx)
  const svcInvalid = await service.plan(['make', 'a wooden box', '--model', 'nonexistent-model'], { exec })
  assert.equal(svcInvalid.dry_run, true)
  assert.equal(svcInvalid.valid, false)
  await assert.rejects(() => service.plan(['login'], { exec }), /tripo_sign_in/)
  await assert.rejects(() => service.task('not-a-uuid', { exec }), /UUID/)
})

test('TRIPO_API_KEY env coexistence, immediate logged_in grant redemption, versions passthrough receipt lookup, and skill disposer cleanup', async (t) => {
  const fakeHome = await realpath(await mkdtemp(join(tmpdir(), 'tripo-env-coexist-')))
  const prevTripoHome = process.env.TRIPO_HOME
  const prevApiKey = process.env.TRIPO_API_KEY
  const prevRegion = process.env.TRIPO_REGION
  process.env.TRIPO_HOME = fakeHome
  process.env.TRIPO_API_KEY = 'tsk_env_override_key_111111'
  process.env.TRIPO_REGION = 'ov'
  invalidateHostTripoCache()
  t.after(async () => {
    disposeHostSignIns()
    if (prevTripoHome === undefined) delete process.env.TRIPO_HOME
    else process.env.TRIPO_HOME = prevTripoHome
    if (prevApiKey === undefined) delete process.env.TRIPO_API_KEY
    else process.env.TRIPO_API_KEY = prevApiKey
    if (prevRegion === undefined) delete process.env.TRIPO_REGION
    else process.env.TRIPO_REGION = prevRegion
    invalidateHostTripoCache()
    await rm(fakeHome, { recursive: true, force: true })
  })

  const profileKey = 'tsk_saved_profile_key_222222'
  const runner = async (args, _timeout, opts) => {
    if (args[0] === 'login' && args.includes('--no-wait')) {
      return { exitCode: 0, data: { status: 'logged_in', region: 'cn', balance: 640 } }
    }
    if (args[0] === 'whoami') {
      const key = opts?.extraEnv?.TRIPO_API_KEY ?? process.env.TRIPO_API_KEY
      const region = opts?.extraEnv?.TRIPO_REGION ?? process.env.TRIPO_REGION
      return { exitCode: 0, data: { region, balance: key === profileKey ? 999 : 321, frozen: 0 } }
    }
    return { exitCode: 1, data: {} }
  }

  // 1. Immediate status: 'logged_in' redemption without verification_url
  const immediate = await signInOnHost({ region: 'cn', runner })
  assert.equal(immediate.status, 'logged_in')
  assert.equal(immediate.expires_in, 0)
  assert.doesNotThrow(() => accountEndpoints[1].result.create().parse(immediate))

  // 2. Saving a profile key while TRIPO_API_KEY env is active reports env source + hasStoredProfile + safe override notice
  const savedWithEnv = await saveHostTripoApiKey({ region: 'cn', apiKey: profileKey, runner })
  assert.equal(savedWithEnv.connected, true)
  assert.equal(savedWithEnv.source, 'env')
  assert.equal(savedWithEnv.hasStoredProfile, true)
  assert.match(savedWithEnv.error ?? '', /TRIPO_API_KEY/)
  assert.ok(!(savedWithEnv.error ?? '').includes(profileKey))

  // 3. Clearing stored profile while TRIPO_API_KEY env is active clears config.json and keeps env status honest
  const afterClear = await signOutHostTripoAccount({ runner })
  assert.equal(afterClear.connected, true)
  assert.equal(afterClear.source, 'env')
  assert.equal(afterClear.hasStoredProfile, false)

  // 4. versions.js findTextureSource resolves passthroughToolName ('tripo') receipts
  const modelDir = join(fakeHome, `tripo-out/box-${SAMPLE_TASK_ID.slice(0, 8)}`)
  await mkdir(modelDir, { recursive: true })
  await writeFile(join(modelDir, 'model.glb'), 'glb-data')
  const receipt = {
    taskId: SAMPLE_TASK_ID,
    region: 'cn',
    status: 'success',
    modelPath: `tripo-out/box-${SAMPLE_TASK_ID.slice(0, 8)}/model.glb`,
  }
  const found = await findTextureSource({
    root: fakeHome,
    dshEnv: { DSH_HOME: fakeHome },
    session: {
      id: 'sess-ver',
      seq: 3,
      isOwnSeq: () => true,
      snapshotEvents: () => [
        { seq: 1, type: 'tool/call', data: { callId: 'c1', name: passthroughToolName } },
        { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: JSON.stringify(receipt) }] } } },
      ],
    },
  }, { sourceTaskId: SAMPLE_TASK_ID, region: 'cn' })
  assert.equal(found?.taskId, SAMPLE_TASK_ID)
  assert.equal(found?.modelPath, receipt.modelPath)

  // 5. ctx.skills.registerProvider disposer is wired into ctx.effect
  let skillDisposed = false
  const effects = []
  applyPlugin({
    effect(fn) { effects.push(fn) },
    skills: { registerProvider() { return () => { skillDisposed = true } } },
    inject() {},
  })
  const cleanups = effects.map(fn => fn()).filter(fn => typeof fn === 'function')
  for (const cleanup of cleanups) cleanup()
  assert.equal(skillDisposed, true)
})

test('Windows PowerShell & Electron Desktop bridge: & call operator, zero inline -e double quotes, --dsh-argv-b64 execution, and stderr diagnostic preservation', async (t) => {
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'tripo-win-pwsh-')))
  t.after(() => rm(ws, { recursive: true, force: true }))

  const winExecPath = "C:\\Users\\ROG\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe"
  const winShimPath = "C:\\Users\\O'Connor\\Wen\u2019s PC\\.dsh\\profiles\\desktop\\node_modules\\@vastai\\tripo-dsh\\cli-shim.js"
  const trickyPrompt = `G1 Starscream "cybertron" 'jet' $env:SECRET \`subshell\``

  // 1. literal = true on win32 + Electron prepends $env:ELECTRON_RUN_AS_NODE='1'; &, doubles ASCII & Unicode curly apostrophes, and has ZERO `-e` or `"` double quotes
  const winLiteralCmd = formatTripoShellCommand({
    args: ['make', '--dry-run', '--model', 'tripo-p2', '-p', 'pbr=false', trickyPrompt],
    flags: ['--json'],
    literal: true,
    cliPath: winShimPath,
    hasBundledCli: true,
    execPath: winExecPath,
    platform: 'win32',
    electronRunAsNode: true,
  })
  assert.match(winLiteralCmd, /^\$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Users\\ROG\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness\.exe' /)
  assert.ok(winLiteralCmd.includes("'C:\\Users\\O''Connor\\Wen\u2019\u2019s PC\\.dsh\\profiles\\desktop\\node_modules\\@vastai\\tripo-dsh\\cli-shim.js'"))
  assert.ok(winLiteralCmd.includes(' --dsh-argv-b64 '))
  assert.ok(!winLiteralCmd.includes(' -e '), 'must never use inline -e JS on PowerShell')
  assert.ok(!winLiteralCmd.includes('"'), 'must contain zero double quotes for PowerShell 5.1 CommandLineToArgvW safety')
  assert.ok(!winLiteralCmd.includes('Starscream'), 'prompt text must remain base64url-encoded out of shell syntax')

  // 2. literal = false on win32 ALSO prepends `& ` and quotes `@last` to prevent PowerShell `@` splatting
  const winDirectCmd = formatTripoShellCommand({
    args: ['task', 'get', '@last'],
    flags: ['--json', '--profile', 'studio'],
    literal: false,
    cliPath: winShimPath,
    hasBundledCli: true,
    execPath: winExecPath,
    platform: 'win32',
    electronRunAsNode: false,
  })
  assert.match(winDirectCmd, /^& 'C:\\Users\\ROG\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness\.exe' /)
  assert.ok(winDirectCmd.endsWith(" task get '@last' --json --profile studio"))

  // 3. End-to-end execution of cli-shim.js --dsh-argv-b64 against real bundled dist/tripo-cli.js preserves quotes & special chars verbatim
  const b64Payload = winLiteralCmd.split(' ').at(-1)
  const { stdout } = await execFileAsync(process.execPath, [SHIM_PATH, '--dsh-argv-b64', b64Payload], {
    cwd: ws,
    env: { ...process.env },
  })
  const dryOut = JSON.parse(stdout.trim())
  assert.equal(dryOut.dry_run, true)
  assert.equal(dryOut.valid, true)
  assert.equal(dryOut.model, 'P2-20260801')
  assert.equal(dryOut.steps[0].payload.prompt, trickyPrompt)

  // 4. Non-JSON shell/startup failures preserve secret-redacted stderr tail instead of generic "exited 1" only
  const errMsg = extractCliError(
    undefined,
    'The Tripo CLI exited 1 for "tripo whoami".',
    "ParserError: Unexpected token '-e' in expression or statement.\nKey leak check: tsk_live_secret_key_abcdef123456",
  )
  assert.match(errMsg, /The Tripo CLI exited 1 for "tripo whoami"\./)
  assert.match(errMsg, /ParserError: Unexpected token '-e'/)
  assert.match(errMsg, /tsk_\*\*\*\*3456/)
  assert.ok(!errMsg.includes('secret_key'))

  // 5. Long 30-minute commands pass onExpiry: 'none' to bypass DSH's 10-minute maxTimeoutMs clamp
  let resolvedSpec
  await runTripo({
    shell: {
      resolve(spec) { resolvedSpec = spec; return spec },
      async execute() { return { async result() { return { exitCode: 0, stdout: { text: '{"ok":true}' } } } } },
    },
  }, {
    root: ws,
    policy: { mode: 'workspace-write', workspaceRoot: ws },
    session: { id: 's-long' },
    signal: new AbortController().signal,
    dshEnv: {},
    timeoutMs: longCommandTimeoutMs,
  }, ['make', '--model', 'tripo-p2', '-p', 'pbr=false', 'box'], undefined, true)
  assert.equal(resolvedSpec.onExpiry, 'none')
  assert.equal(resolvedSpec.timeoutMs, longCommandTimeoutMs)

  // 6. verifyWorkspaceRegularFile accepts nested regular files and rejects file/dir symlinks and parent traversal
  await mkdir(join(ws, 'tripo-out', 'starscream-2121a32d'), { recursive: true })
  const goodGlb = join(ws, 'tripo-out', 'starscream-2121a32d', 'model.glb')
  await writeFile(goodGlb, 'glTF')
  assert.equal(await verifyWorkspaceRegularFile(ws, goodGlb), 'tripo-out/starscream-2121a32d/model.glb')
  const { symlink } = await import('node:fs/promises')
  const linkedDir = join(ws, 'tripo-out', 'linked-dir')
  await symlink(join(ws, 'tripo-out', 'starscream-2121a32d'), linkedDir)
  assert.equal(await verifyWorkspaceRegularFile(ws, join(linkedDir, 'model.glb')), null)

  // 7. atomicRenameWithRetry recovers from transient Windows Defender EPERM lock
  let renameAttempts = 0
  await atomicRenameWithRetry('/tmp/a', '/tmp/b', 3, async () => {
    renameAttempts += 1
    if (renameAttempts < 3) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
  })
  assert.equal(renameAttempts, 3)

  // 8. Unprivileged Windows (symlinkSync EPERM) resolves named --profile via TRIPO_DSH_HOST_CONFIG on real bundled CLI
  const winHome = join(ws, 'win-host-home')
  const winTmp = join(ws, 'win-sandbox-tmp')
  await mkdir(join(winHome, '.tripo'), { recursive: true })
  await mkdir(winTmp, { recursive: true })
  await writeFile(join(winHome, '.tripo', 'config.json'), JSON.stringify({
    active_profile: 'default',
    profiles: { studio: { api_key: 'tsk_studio_named_profile_key_5678', region: 'cn' } },
  }))
  const preload = join(ws, 'deny-sym.mjs')
  await writeFile(preload, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    fs.symlinkSync = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
    syncBuiltinESMExports()
  `)
  const profileB64 = Buffer.from(JSON.stringify(['--json', '--profile', 'studio', 'config', 'list'])).toString('base64url')
  const { stdout: cfgOut } = await execFileAsync(process.execPath, ['--import', preload, SHIM_PATH, '--dsh-argv-b64', profileB64], {
    cwd: ws,
    env: {
      PATH: process.env.PATH,
      HOME: winHome,
      USERPROFILE: winHome,
      TMPDIR: winTmp,
    },
  })
  const cfgParsed = JSON.parse(cfgOut.trim())
  assert.equal(cfgParsed.active_profile, 'studio')
  assert.equal(cfgParsed.config?.profiles?.studio?.region, 'cn')
})

test('v0.3.3 regressions: OS system-proxy detection + dead-loopback guard, cn->ov pending-login isolation, parked grant redemption, and sandboxed shell login block', async (t) => {
  const net = await import('node:net')
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'tripo-v033-test-')))
  const prevTripoHome = process.env.TRIPO_HOME
  const prevApiKey = process.env.TRIPO_API_KEY
  const prevRegion = process.env.TRIPO_REGION
  process.env.TRIPO_HOME = scratch
  delete process.env.TRIPO_API_KEY
  delete process.env.TRIPO_REGION
  invalidateHostTripoCache()
  invalidateSystemProxyCache()
  t.after(async () => {
    disposeHostSignIns()
    invalidateHostTripoCache()
    invalidateSystemProxyCache()
    if (prevTripoHome === undefined) delete process.env.TRIPO_HOME
    else process.env.TRIPO_HOME = prevTripoHome
    if (prevApiKey === undefined) delete process.env.TRIPO_API_KEY
    else process.env.TRIPO_API_KEY = prevApiKey
    if (prevRegion === undefined) delete process.env.TRIPO_REGION
    else process.env.TRIPO_REGION = prevRegion
    await rm(scratch, { recursive: true, force: true })
  })

  // 1. Windows Registry & macOS scutil system proxy parsers
  const winSingle = parseWindowsRegistryProxy([
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    127.0.0.1:7897',
    '    ProxyOverride    REG_SZ    localhost;127.*;10.*;*.corp.local;<local>',
  ].join('\r\n'))
  assert.equal(winSingle.httpsProxy, 'http://127.0.0.1:7897')
  assert.equal(winSingle.httpProxy, 'http://127.0.0.1:7897')
  assert.ok(winSingle.noProxy.includes('.corp.local'))
  assert.ok(!winSingle.noProxy.includes('127.*'))
  assert.ok(!winSingle.noProxy.includes('<local>'))

  const winPerScheme = parseWindowsRegistryProxy([
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7897;socks=127.0.0.1:7898',
  ].join('\r\n'))
  assert.equal(winPerScheme.httpProxy, 'http://127.0.0.1:7890')
  assert.equal(winPerScheme.httpsProxy, 'http://127.0.0.1:7897')

  assert.equal(parseWindowsRegistryProxy('    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7897'), null)
  const winAuthEq = parseWindowsRegistryProxy([
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http://proxyuser:pa=ss==@proxy.corp.local:8080',
  ].join('\r\n'))
  assert.equal(winAuthEq.httpsProxy, 'http://proxyuser:pa%3Dss%3D%3D@proxy.corp.local:8080')
  assert.equal(extractCliError({ error: 'proxy connect failed: http://proxyuser:pa=ss==@proxy.corp.local:8080' }), 'proxy connect failed: http://****:****@proxy.corp.local:8080')

  assert.equal(parseMacScutilProxy('<dictionary> {\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : http://127.0.0.1:59139/proxy.pac\n}'), null)
  const macExplicit = parseMacScutilProxy('<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7897\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7897\n  HTTPSProxy : ::1\n}')
  assert.equal(macExplicit.httpProxy, 'http://127.0.0.1:7897')
  assert.equal(macExplicit.httpsProxy, 'http://[::1]:7897')

  // 2. Live loopback TCP liveness check: active proxy injected, closed proxy skipped so direct cn never breaks
  const dummyProxy = net.createServer((sock) => sock.destroy())
  await new Promise((res) => dummyProxy.listen(0, '127.0.0.1', res))
  const livePort = dummyProxy.address().port
  assert.equal(await probeProxyEndpointReachable(`http://127.0.0.1:${livePort}`), true)
  assert.equal(await probeProxyEndpointReachable(`http://localhost:${livePort}`), true)
  const activeOverlay = await resolveSystemProxyEnv({}, {
    platform: 'win32',
    reader: () => ({
      httpProxy: `http://127.0.0.1:${livePort}`,
      httpsProxy: `http://127.0.0.1:${livePort}`,
      noProxy: 'localhost,127.0.0.1',
    }),
  })
  assert.equal(activeOverlay.HTTPS_PROXY, `http://127.0.0.1:${livePort}`)
  assert.equal(activeOverlay.NODE_USE_ENV_PROXY, '1')

  await new Promise((res) => dummyProxy.close(res))
  assert.equal(await probeProxyEndpointReachable(`http://127.0.0.1:${livePort}`), false)
  const deadOverlay = await resolveSystemProxyEnv({}, {
    platform: 'win32',
    reader: () => ({
      httpProxy: `http://127.0.0.1:${livePort}`,
      httpsProxy: `http://127.0.0.1:${livePort}`,
      noProxy: 'localhost,127.0.0.1',
    }),
  })
  assert.deepEqual(deadOverlay, {})

  // ALL_PROXY http(s) mirrors onto HTTPS_PROXY/HTTP_PROXY for tripo-cli
  const allOverlay = await resolveSystemProxyEnv({ ALL_PROXY: 'http://127.0.0.1:7897' })
  assert.equal(allOverlay.HTTPS_PROXY, 'http://127.0.0.1:7897')
  assert.equal(allOverlay.HTTP_PROXY, 'http://127.0.0.1:7897')

  // 3. Regional verification URL strictness & cn -> ov pending-login cancellation (zero cross-region bleed)
  assert.equal(isRegionalVerificationUrl('https://developers.tripo3d.ai/en/cli-auth?code=TB3W-A485', 'ov'), true)
  assert.equal(isRegionalVerificationUrl('https://developers.tripo3d.com/zh/cli-auth?code=EGMC-8C2A', 'ov'), false)
  assert.equal(isRegionalVerificationUrl('https://developers.tripo3d.com/zh/cli-auth?code=EGMC-8C2A', 'cn'), true)

  let cnWatcherAborted = false
  let releaseOvWatcher
  await writeFile(join(scratch, 'pending-login.json'), JSON.stringify({
    region: 'cn',
    profile: 'default',
    expires_at: Date.now() + 360_000,
    grant: {
      device_code: 'dev-cn',
      user_code: 'EGMC-8C2A',
      verification_url_complete: 'https://developers.tripo3d.com/zh/cli-auth?code=EGMC-8C2A',
      expires_in: 360,
    },
  }))

  const switchRunner = (args, _timeout, opts) => {
    const reqRegion = args[args.indexOf('--region') + 1]
    const isNoWait = args.includes('--no-wait')
    if (isNoWait) {
      const url = reqRegion === 'cn'
        ? 'https://developers.tripo3d.com/zh/cli-auth?code=EGMC-8C2A'
        : 'https://developers.tripo3d.ai/en/cli-auth?code=TB3W-A485'
      const code = reqRegion === 'cn' ? 'EGMC-8C2A' : 'TB3W-A485'
      return Promise.resolve({ exitCode: 0, data: { status: 'pending', region: reqRegion, verification_url: url, user_code: code, expires_in: 900 } })
    }
    return new Promise((res) => {
      opts?.signal?.addEventListener('abort', () => {
        if (reqRegion === 'cn') cnWatcherAborted = true
        res({ exitCode: 143, data: {} })
      }, { once: true })
      if (reqRegion === 'ov') {
        releaseOvWatcher = () => res({ exitCode: 0, data: { status: 'logged_in', region: 'ov' } })
      }
    })
  }

  const cnPending = await signInOnHost({ region: 'cn', runner: switchRunner })
  assert.equal(cnPending.region, 'cn')
  assert.match(cnPending.verification_url, /^https:\/\/developers\.tripo3d\.com\//)
  assert.equal(getPendingSignIn('ov'), null, 'ov query must never return cn pending login')

  const ovPending = await signInOnHost({ region: 'ov', runner: switchRunner })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(cnWatcherAborted, true, 'switching from cn to ov must immediately abort the stale cn watcher')
  assert.equal(ovPending.region, 'ov')
  assert.equal(ovPending.verification_url, 'https://developers.tripo3d.ai/en/cli-auth?code=TB3W-A485')
  assert.equal(getPendingSignIn(undefined)?.region, 'ov', 'unscoped status query must now return ov, never stale cn')
  assert.equal(getPendingSignIn('cn'), null, 'stale cn pending login must be gone')
  releaseOvWatcher?.()
  disposeHostSignIns()

  // Mismatched regional URL from runner is rejected fail-closed
  await assert.rejects(
    signInOnHost({
      region: 'ov',
      runner: async () => ({
        exitCode: 0,
        data: { status: 'pending', region: 'cn', verification_url: 'https://developers.tripo3d.com/zh/cli-auth?code=WRONG', user_code: 'WRONG', expires_in: 600 },
      }),
    }),
    /could not start browser device sign-in/i,
  )

  // 4. Parked pending-login.json auto-redeems (deduplicated) even under region:'cn' hint or existing cn profile
  const oldCnKey = 'tsk_cn_old_connected_key_1111'
  const ovKey = 'tsk_ov_redeemed_secret_key_2680'
  await writeFile(join(scratch, 'config.json'), JSON.stringify({
    active_profile: 'studio',
    profiles: { studio: { api_key: oldCnKey, region: 'cn' } },
  }))
  await writeFile(join(scratch, 'pending-login.json'), JSON.stringify({
    region: 'ov',
    profile: 'studio',
    expires_at: Date.now() + 600_000,
    grant: {
      device_code: 'dev-ov-approved',
      user_code: 'TB3W-A485',
      verification_url_complete: 'https://developers.tripo3d.ai/en/cli-auth?code=TB3W-A485',
      expires_in: 600,
    },
  }))
  let redeemCalls = 0
  const redeemRunner = async (args, _timeout, opts) => {
    if (args[0] === 'login' && args.includes('--no-wait')) {
      redeemCalls += 1
      await new Promise((r) => setTimeout(r, 20))
      await writeFile(join(scratch, 'config.json'), JSON.stringify({
        active_profile: 'studio',
        profiles: { studio: { api_key: ovKey, region: 'ov' } },
      }))
      await rm(join(scratch, 'pending-login.json'), { force: true })
      return { exitCode: 0, data: { status: 'logged_in', region: 'ov', balance: 2680 } }
    }
    if (args[0] === 'whoami') {
      assert.equal(opts?.extraEnv?.TRIPO_API_KEY, ovKey)
      assert.equal(opts?.extraEnv?.TRIPO_REGION, 'ov')
      return { exitCode: 0, data: { region: 'ov', balance: 2680, frozen: 0 } }
    }
    return { exitCode: 1, data: {} }
  }
  const [redeemedA, redeemedB] = await Promise.all([
    inspectHostTripoAccount({ region: 'cn', runner: redeemRunner }),
    inspectHostTripoAccount({ runner: redeemRunner }),
  ])
  assert.equal(redeemCalls, 1, 'concurrent status refreshes must share one single-use device_code redemption')
  assert.equal(redeemedA.connected, true)
  assert.equal(redeemedA.region, 'ov')
  assert.equal(redeemedA.profile, 'studio')
  assert.equal(redeemedA.balance, 2680)
  assert.equal(redeemedB.connected, true)
  assert.equal(redeemedB.region, 'ov')

  // 4b. Switching from a currently connected `cn` account to `ov` keeps the `ov` watcher & pendingLogin alive until the new `ov` key lands
  await writeFile(join(scratch, 'config.json'), JSON.stringify({
    active_profile: 'default',
    profiles: { default: { api_key: oldCnKey, region: 'cn' } },
  }))
  invalidateHostTripoCache()
  let ovSwitchWatcherAborted = false
  let finishOvSwitchWatcher
  const liveSwitchRunner = (args, _t, opts) => {
    if (args[0] === 'login' && args.includes('--no-wait')) {
      return Promise.resolve({
        exitCode: 0,
        data: { status: 'pending', region: 'ov', verification_url: 'https://developers.tripo3d.ai/en/cli-auth?code=SWTC-9999', user_code: 'SWTC-9999', expires_in: 900 },
      })
    }
    if (args[0] === 'login') {
      return new Promise((res) => {
        opts?.signal?.addEventListener('abort', () => {
          ovSwitchWatcherAborted = true
          res({ exitCode: 143, data: {} })
        }, { once: true })
        finishOvSwitchWatcher = async () => {
          await writeFile(join(scratch, 'config.json'), JSON.stringify({
            active_profile: 'default',
            profiles: { default: { api_key: ovKey, region: 'ov' } },
          }))
          res({ exitCode: 0, data: { status: 'logged_in', region: 'ov', balance: 2680 } })
        }
      })
    }
    if (args[0] === 'whoami') {
      const isNewOv = opts?.extraEnv?.TRIPO_API_KEY === ovKey
      return Promise.resolve({
        exitCode: 0,
        data: isNewOv ? { region: 'ov', balance: 2680, frozen: 0 } : { region: 'cn', balance: 150, frozen: 0 },
      })
    }
    return Promise.resolve({ exitCode: 1, data: {} })
  }
  await signInOnHost({ region: 'ov', runner: liveSwitchRunner })
  await new Promise((r) => setTimeout(r, 15))
  const midSwitchStatus = await inspectHostTripoAccount({ runner: liveSwitchRunner })
  assert.equal(ovSwitchWatcherAborted, false, 'inspecting old connected cn account must NOT abort in-flight ov sign-in watcher')
  assert.equal(midSwitchStatus.connected, true)
  assert.equal(midSwitchStatus.region, 'cn')
  assert.equal(midSwitchStatus.pendingLogin?.region, 'ov')
  assert.equal(midSwitchStatus.pendingLogin?.user_code, 'SWTC-9999')

  await finishOvSwitchWatcher()
  await new Promise((r) => setTimeout(r, 15))
  const postSwitchStatus = await inspectHostTripoAccount({ runner: liveSwitchRunner })
  assert.equal(postSwitchStatus.connected, true)
  assert.equal(postSwitchStatus.region, 'ov')
  assert.equal(postSwitchStatus.balance, 2680)
  assert.equal(postSwitchStatus.pendingLogin, undefined)

  // 5. Env TRIPO_API_KEY without TRIPO_REGION auto-falls back from cn hint to ov on exitCode 3
  await rm(join(scratch, 'config.json'), { force: true })
  process.env.TRIPO_API_KEY = ovKey
  invalidateHostTripoCache()
  const envFallbackStatus = await inspectHostTripoAccount({
    region: 'cn',
    runner: async (args, _t, opts) => {
      if (args[0] === 'whoami' && opts?.extraEnv?.TRIPO_REGION === 'cn') {
        return { exitCode: 3, data: { error: 'Authentication failed', exit_code: 3 } }
      }
      return { exitCode: 0, data: { region: 'ov', balance: 2680, frozen: 0 } }
    },
  })
  assert.equal(envFallbackStatus.connected, true)
  assert.equal(envFallbackStatus.region, 'ov')
  assert.equal(envFallbackStatus.source, 'env')
  delete process.env.TRIPO_API_KEY

  // 6. Sandboxed DSH_SHELL=1 blocks `cli-shim.js login` so credentials cannot be stranded in sandbox temp dir
  await assert.rejects(
    execFileAsync(process.execPath, [SHIM_PATH, 'login', '--region', 'ov', '--no-wait', '--json'], {
      cwd: scratch,
      env: { ...process.env, DSH_SHELL: '1' },
    }),
    (err) => err.code === 2 && /tripo_sign_in/.test(err.stdout || err.stderr),
  )
})

test('v0.3.4 regressions: manual proxy hosting + redaction, networkUnreachable vs authInvalid classification, locale parity, and fast probe env', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'tripo-v034-e2e-'))
  const origTripoHome = process.env.TRIPO_HOME
  const origApiKey = process.env.TRIPO_API_KEY
  const origRegion = process.env.TRIPO_REGION
  const origHttpsProxy = process.env.HTTPS_PROXY
  const origHttpProxy = process.env.HTTP_PROXY
  process.env.TRIPO_HOME = scratch
  delete process.env.TRIPO_API_KEY
  delete process.env.TRIPO_REGION
  delete process.env.HTTPS_PROXY
  delete process.env.HTTP_PROXY
  invalidateHostTripoCache()
  invalidateSystemProxyCache()

  t.after(async () => {
    disposeHostSignIns()
    if (origTripoHome === undefined) delete process.env.TRIPO_HOME
    else process.env.TRIPO_HOME = origTripoHome
    if (origApiKey === undefined) delete process.env.TRIPO_API_KEY
    else process.env.TRIPO_API_KEY = origApiKey
    if (origRegion === undefined) delete process.env.TRIPO_REGION
    else process.env.TRIPO_REGION = origRegion
    if (origHttpsProxy === undefined) delete process.env.HTTPS_PROXY
    else process.env.HTTPS_PROXY = origHttpsProxy
    if (origHttpProxy === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = origHttpProxy
    invalidateHostTripoCache()
    invalidateSystemProxyCache()
    await rm(scratch, { recursive: true, force: true })
  })

  // 1. Proxy URL Basic Auth redaction & AccountStatus RPC codec secret guard
  assert.equal(redactProxyUrl('http://127.0.0.1:7897/'), 'http://127.0.0.1:7897')
  assert.equal(redactProxyUrl('http://user:s3cr3t=@127.0.0.1:7897'), 'http://****:****@127.0.0.1:7897')
  const infoManual = await resolveEffectiveProxyInfo({}, { manualProxyUrl: 'http://user:pass@127.0.0.1:7897' })
  assert.equal(infoManual.proxySource, 'manual')
  assert.equal(infoManual.proxyUrl, 'http://****:****@127.0.0.1:7897')
  assert.match(infoManual.envOverlay.HTTPS_PROXY, /^http:\/\/user:pass@127\.0\.0\.1:7897$/)

  const statusCodec = accountEndpoints[0].result.create()
  assert.throws(
    () => statusCodec.parse({
      connected: false,
      topUpUrl: 'https://developers.tripo3d.ai',
      proxySource: 'manual',
      proxyUrl: 'http://user:unredacted@127.0.0.1:7897',
    }),
    TypeError,
  )

  // 2. Manual proxy save/clear (`saveHostTripoProxy`) persists 0600, propagates to shellEnv/tripoCliEnv, and rejects invalid schemes
  await assert.rejects(
    saveHostTripoProxy({ proxyUrl: 'socks5://127.0.0.1:1080', runner: async () => ({ exitCode: 0, data: {} }) }),
    /http:\/\/ or https:\/\//,
  )
  const ovKey = 'tsk_ov_saved_key_alpha987654321'
  await writeFile(join(scratch, 'config.json'), JSON.stringify({
    active_profile: 'default',
    profiles: { default: { api_key: ovKey, region: 'ov' } },
  }), { mode: 0o600 })
  invalidateHostTripoCache()

  let sawFastProbeEnv = false
  const netFailRunner = async (_args, _t, opts) => {
    if (opts?.extraEnv?.TRIPO_DSH_HTTP_TIMEOUT_MS === '5000' && opts?.extraEnv?.TRIPO_DSH_MAX_RETRIES === '0') {
      sawFastProbeEnv = true
    }
    return { exitCode: 7, data: { error: 'network error: fetch failed', exit_code: 7 } }
  }
  const proxySavedStatus = await saveHostTripoProxy({
    proxyUrl: 'http://proxyuser:secret@127.0.0.1:7897',
    region: 'ov',
    runner: netFailRunner,
  })
  assert.equal(sawFastProbeEnv, true, 'interactive status probes must request <=5s fast fail with 0 retries')
  assert.equal(proxySavedStatus.connected, false)
  assert.equal(proxySavedStatus.region, 'ov')
  assert.equal(proxySavedStatus.maskedKey, maskTripoApiKey(ovKey))
  assert.equal(proxySavedStatus.errorCode, 'networkUnreachable')
  assert.equal(proxySavedStatus.proxySource, 'manual')
  assert.equal(proxySavedStatus.proxyUrl, 'http://****:****@127.0.0.1:7897')
  assert.equal(proxySavedStatus.manualProxyUrl, 'http://****:****@127.0.0.1:7897')
  assert.doesNotThrow(() => statusCodec.parse(proxySavedStatus))
  assert.equal(readHostManualProxyUrl(), 'http://proxyuser:secret@127.0.0.1:7897')

  let shellFacts
  registerTripoShellEnv({
    shellEnv: { register: (def) => { shellFacts = def.resolve() } },
  }, {})
  assert.equal(shellFacts.DSH_TRIPO_PROXY, 'http://proxyuser:secret@127.0.0.1:7897')
  const mappedCliEnv = tripoCliEnv(shellFacts)
  assert.equal(mappedCliEnv.HTTPS_PROXY, 'http://proxyuser:secret@127.0.0.1:7897')
  assert.equal(mappedCliEnv.NODE_USE_ENV_PROXY, '1')

  // Clear manual proxy back to auto-detect
  // First verify re-saving the UI's masked `http://****:****@127.0.0.1:7897` preserves real stored credentials instead of clobbering them,
  // while a masked placeholder for an unknown host is rejected.
  const reSavedMaskedStatus = await saveHostTripoProxy({
    proxyUrl: 'http://****:****@127.0.0.1:7897',
    region: 'ov',
    runner: netFailRunner,
  })
  assert.equal(reSavedMaskedStatus.manualProxyUrl, 'http://****:****@127.0.0.1:7897')
  assert.equal(readHostManualProxyUrl(), 'http://proxyuser:secret@127.0.0.1:7897')
  await assert.rejects(
    saveHostTripoProxy({ proxyUrl: 'http://****:****@other-proxy.corp.local:8080', runner: netFailRunner }),
    /masked placeholder/,
  )
  assert.equal(extractCliError({ error: 'connect failed: http://tok_only_secret@proxy.corp.local:8080 and socks5://u:p@127.0.0.1:1080' }), 'connect failed: http://****:****@proxy.corp.local:8080 and socks5://****:****@127.0.0.1:1080')
  assert.equal(parseWindowsRegistryProxy('    ProxyEnable    REG_DWORD    0x0\r\n    AutoConfigURL    REG_SZ    http://127.0.0.1:59139/corplink.pac'), null)

  const clearedProxyStatus = await saveHostTripoProxy({
    proxyUrl: '   ',
    region: 'ov',
    runner: async () => ({ exitCode: 3, data: { error: 'Authentication failed', exit_code: 3 } }),
  })
  assert.equal(readHostManualProxyUrl(), '')
  assert.equal(clearedProxyStatus.manualProxyUrl, undefined)
  assert.equal(clearedProxyStatus.errorCode, 'authInvalid')

  // 3. Un-hinted env TRIPO_API_KEY: cn rejects (exit 3) while ov is unreachable (exit 7) -> must report networkUnreachable on ov, NOT authInvalid!
  await rm(join(scratch, 'config.json'), { force: true })
  process.env.TRIPO_API_KEY = ovKey
  invalidateHostTripoCache()
  const splitFailure = await inspectHostTripoAccount({
    region: 'cn',
    runner: async (_args, _t, opts) => {
      if (opts?.extraEnv?.TRIPO_REGION === 'cn') {
        return { exitCode: 3, data: { error: 'Authentication failed', exit_code: 3 } }
      }
      return { exitCode: 7, data: { error: 'network error: cannot reach openapi.tripo3d.ai', exit_code: 7 } }
    },
  })
  assert.equal(splitFailure.connected, false)
  assert.equal(splitFailure.region, 'ov')
  assert.equal(splitFailure.errorCode, 'networkUnreachable')

  // 4. zh.json and en.json workspace key & {placeholder} parity check + v0.3.5 mistake-guidance checks
  assert.equal(validateManualProxyInput('socks5://127.0.0.1:1080').code, 'ERR_PROXY_SOCKS')
  assert.equal(validateManualProxyInput('socks5h://127.0.0.1:1080').code, 'ERR_PROXY_SOCKS')
  assert.equal(validateManualProxyInput('127.0.0.1').code, 'ERR_PROXY_FORMAT')
  assert.equal(validateManualProxyInput('proxy.corp.com').code, 'ERR_PROXY_FORMAT')
  assert.equal(validateManualProxyInput('hello').code, 'ERR_PROXY_FORMAT')
  assert.equal(validateManualProxyInput('127.0.0.1:7897').normalized, 'http://127.0.0.1:7897')
  assert.equal(validateManualProxyInput('http://127.0.0.1:80').normalized, 'http://127.0.0.1')
  assert.equal(validateManualProxyInput('https://[::1]:443').normalized, 'https://[::1]')
  assert.equal(extractCliError({ error: 'bad http://u:p@ss@127.0.0.1:7897 sk-secretkey123456' }), 'bad http://****:****@127.0.0.1:7897 sk-****3456')
  assert.throws(
    () => statusCodec.parse({
      connected: false,
      topUpUrl: 'https://developers.tripo3d.ai',
      proxySource: 'manual',
      proxyUrl: 'http://****:****@leaked@127.0.0.1:7897',
    }),
    TypeError,
  )
  await assert.rejects(
    saveHostTripoProxy({ proxyUrl: 'http://alice:****@127.0.0.1:7897', runner: netFailRunner }),
    /\[ERR_PROXY_MASKED\]/,
  )

  // Read-only inherited TRIPO_HOME under workspace-write sandbox must fall back to a writable sandboxed TRIPO_HOME!
  const roHome = join(scratch, 'ro-tripo-home')
  const roTmp = join(scratch, 'writable-tmp')
  await mkdir(roHome, { recursive: true, mode: 0o700 })
  await mkdir(roTmp, { recursive: true, mode: 0o700 })
  await writeFile(join(roHome, 'config.json'), JSON.stringify({
    active_profile: 'default',
    profiles: { default: { api_key: ovKey, region: 'ov' } },
  }), { mode: 0o600 })
  await chmod(roHome, 0o500)
  try {
    const fakeRawCli = join(scratch, 'print-tripo-home.mjs')
    await writeFile(fakeRawCli, 'console.log(JSON.stringify({ tripoHome: process.env.TRIPO_HOME }))\n')
    const { stdout: shimOut } = await execFileAsync(process.execPath, [resolve('plugin/cli-shim.js'), 'models'], {
      env: { ...process.env, TRIPO_HOME: roHome, TMPDIR: roTmp, TRIPO_DSH_RAW_CLI: fakeRawCli },
      encoding: 'utf8',
    })
    const parsedShim = JSON.parse(shimOut.trim())
    assert.notEqual(parsedShim.tripoHome, roHome, 'cli-shim.js must relocate read-only inherited TRIPO_HOME to writable sandbox temp dir')
    assert.ok(parsedShim.tripoHome.startsWith(roTmp))
  } finally {
    await chmod(roHome, 0o700).catch(() => {})
  }

  const closedLoopback = await resolveEffectiveProxyInfo({}, { manualProxyUrl: 'http://127.0.0.1:59999', probe: async () => false })
  assert.equal(closedLoopback.proxyReachable, false)

  await assert.rejects(
    saveHostTripoApiKey({ region: 'ov', apiKey: 'sk-deepseek-mistake-123456', runner: async () => ({ exitCode: 0, data: {} }) }),
    /\[ERR_KEY_FORMAT\]/,
  )
  await assert.rejects(
    saveHostTripoApiKey({
      region: 'ov',
      apiKey: 'tsk_cn_cross_region_valid_key_123456',
      runner: async (_args, _t, opts) => (
        opts?.extraEnv?.TRIPO_REGION === 'cn'
          ? { exitCode: 0, data: { region: 'cn', balance: 5000 } }
          : { exitCode: 3, data: { error: 'Authentication failed', exit_code: 3 } }
      ),
    }),
    /\[ERR_KEY_CROSS_REGION:cn\]/,
  )
  await assert.rejects(
    saveHostTripoApiKey({
      region: 'ov',
      apiKey: 'tsk_invalid_everywhere_1234567890',
      runner: async () => ({ exitCode: 3, data: { error: 'Authentication failed', exit_code: 3 } }),
    }),
    /\[ERR_KEY_INVALID\]/,
  )
  await assert.rejects(
    saveHostTripoApiKey({
      region: 'ov',
      apiKey: 'tsk_ov_valid_but_proxy_dead_123456',
      runner: async () => ({ exitCode: 7, data: { error: 'network error: fetch failed', exit_code: 7 } }),
    }),
    /\[ERR_KEY_NETWORK\]/,
  )

  const zhWs = JSON.parse(await readFile(new URL('../plugin/locale/zh.json', import.meta.url), 'utf8')).workspace
  const enWs = JSON.parse(await readFile(new URL('../plugin/locale/en.json', import.meta.url), 'utf8')).workspace
  assert.deepEqual(Object.keys(zhWs).sort(), Object.keys(enWs).sort(), 'zh.json and en.json workspace keys must match 1:1')
  const extractPlaceholders = (s) => [...String(s).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1]).sort()
  for (const key of Object.keys(zhWs)) {
    assert.deepEqual(extractPlaceholders(zhWs[key]), extractPlaceholders(enWs[key]), `placeholder mismatch on workspace.${key}`)
  }
})

test('v0.3.6 regressions: tripo:compose prompt, parallel preflight, Full access milestones & rollback, live job progress stream, single-file task recovery, and byte-progress callback', async (t) => {
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'tripo-v036-test-')))
  t.after(async () => {
    disposeAllTripoJobs()
    clearFullAccessSpend()
    await rm(ws, { recursive: true, force: true })
  })
  clearFullAccessSpend()
  await writeFile(join(ws, 'concept.png'), 'PNG-mock')
  const outDir = join(ws, 'tripo-out', `oak-chest-${SAMPLE_TASK_ID.slice(0, 8)}`)
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, 'model.glb'), 'glTF-mock')

  // 1. tripo:compose section registers non-blocking native tool & tripo-p2 default guidance, and gates on visible tools
  const sections = []
  const cfg = Config({ defaultRegion: 'cn', exportFormat: 'GLB' })
  registerCreatorPrompt({
    effect: (fn) => fn(),
    tools: { definitions: (_scope, toolSet) => (toolSet === 'empty' ? [{ name: 'bash' }] : [{ name: 'tripo' }]) },
    systemPrompt: {
      variable: () => {},
      section: (sec) => sections.push(sec),
    },
  }, cfg)
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'tripo:compose')
  const composeActive = sections[0].text({ scope: {}, toolSet: 'default' })
  assert.match(composeActive, /status: "started"/)
  assert.match(composeActive, /--model tripo-p2 -p pbr=false/)
  assert.match(composeActive, /`smart_low_poly` on `tripo-v3\.1`/)
  assert.equal(sections[0].text({ scope: {}, toolSet: 'empty' }), '')
  assert.ok(buildTripoComposeText({}, cfg).includes('default region = `cn`'))

  // 2. readWorkspaceModel emits byte-level progress (0 -> chunk1 -> total)
  const byteEvents = []
  const readSignal = new AbortController().signal
  const modelReply = await readWorkspaceModel(async (_p, opts) => {
    if (!opts.range) return { ok: false, error: { code: 'workspace-file/too-large' } }
    if (opts.range.offset === 0) {
      return { ok: true, value: { data: new Uint8Array([10, 20, 30]), offset: 0, bytes: 5, version: 'v1', eof: false } }
    }
    return { ok: true, value: { data: new Uint8Array([40, 50]), offset: 3, bytes: 5, version: 'v1', eof: true } }
  }, 'tripo-out/big.glb', readSignal, (loaded, total) => byteEvents.push([loaded, total]))
  assert.equal(modelReply.ok, true)
  assert.deepEqual(byteEvents, [[0, 5], [3, 5], [5, 5]])

  // 3. Deterministic parallel preflight concurrency + Full access milestone rollback on failure + live job stream + single-file recovery preserving modelPath/jobId/callId
  let stderrStream = ''
  let releaseCliRun
  let cliShouldFail = true
  let fullAccessEnabled = true
  let approvalCalls = 0
  let questionCalls = 0
  let activePreflightCount = 0
  let maxConcurrentPreflight = 0
  let billedCredits = 110
  const sessionObj = {
    id: 'sess-v036',
    seq: 1,
    header: { id: 'sess-v036', cwd: ws, origin: 'user' },
    isOwnSeq: () => true,
    snapshotEvents: () => [],
  }
  const agentObj = { session: sessionObj }

  const tools = new Map()
  let remoteRecovery
  const ctx = {
    on() {},
    effect() {},
    provide: (_k, v) => { remoteRecovery = v },
    typert: { register() {} },
    sessionController: { async resolveAgent() { return { agent: agentObj } } },
    tools: { register: (tool) => tools.set(tool.name, tool) },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: ws }) },
    permissionPresets: {
      current: () => (fullAccessEnabled ? 'full-access' : 'custom'),
      resolve: (id) => (id === 'full-access'
        ? { sandbox: 'danger-full-access', approval: 'never' }
        : { sandbox: 'danger-full-access', approval: 'on-request' }),
    },
    workingDirectory: { get: () => ws },
    shellEnv: { collect: () => ({ DSH_HOME: ws }) },
    approval: {
      async request() {
        approvalCalls += 1
        return 'allowed-once'
      },
    },
    userQuestions: {
      async ask(req) {
        questionCalls += 1
        return { answers: [{ id: req.questions[0].id, selected: ['Submit Tripo task'] }] }
      },
    },
    jobs: {
      jobSeq: 0,
      async start(spec) {
        const jid = `job-live-${++this.jobSeq}`
        const hooks = spec.run({
          id: jid,
          updateProgress() {},
          append() {},
        })
        void hooks.done
        return jid
      },
    },
    shell: {
      resolve: (s) => s,
      async execute({ command }) {
        const argv = JSON.parse(Buffer.from(command.split(' ').at(-1), 'base64url').toString('utf8'))
        if (argv.includes('whoami')) {
          activePreflightCount += 1
          maxConcurrentPreflight = Math.max(maxConcurrentPreflight, activePreflightCount)
          await new Promise(r => setTimeout(r, 25))
          activePreflightCount -= 1
          return {
            result: async () => ({
              exitCode: 0,
              stdout: { text: JSON.stringify({ region: 'cn', balance: 900, key: 'tsk_****8888', api_base_url: 'https://api.tripo3d.com' }) },
            }),
          }
        }
        if (argv.includes('--dry-run')) {
          activePreflightCount += 1
          maxConcurrentPreflight = Math.max(maxConcurrentPreflight, activePreflightCount)
          await new Promise(r => setTimeout(r, 25))
          activePreflightCount -= 1
          return {
            result: async () => ({
              exitCode: 0,
              stdout: {
                text: JSON.stringify({
                  dry_run: true,
                  valid: true,
                  model: 'P2-20260801',
                  generation_credits_estimate: 110,
                  steps: [{ name: 'image-to-model', endpoint: '/v3/generation/image-to-model', payload: { model: 'P2-20260801' } }],
                }),
              },
            }),
          }
        }
        return {
          observed: {
            stderr: {
              readFrom(offset) {
                return { text: stderrStream.slice(offset), nextOffset: stderrStream.length }
              },
            },
          },
          result: () => new Promise((res) => {
            releaseCliRun = () => {
              if (cliShouldFail) {
                res({ exitCode: 6, stdout: { text: JSON.stringify({ error: 'generation failed with tsk_leaked_secret_token_999999', exit_code: 6 }) } })
              } else {
                res({
                  exitCode: 0,
                  stdout: {
                    text: JSON.stringify({
                      task_id: SAMPLE_TASK_ID,
                      status: 'success',
                      credits_consumed: billedCredits,
                      model_file: `tripo-out/oak-chest-${SAMPLE_TASK_ID.slice(0, 8)}/model.glb`,
                    }),
                  },
                })
              }
            }
          }),
        }
      },
    },
  }
  registerTripoPassthrough(ctx)
  const recovery = registerTaskRecovery(ctx)
  registerTaskRecoveryRemote(ctx, recovery)
  const tool = tools.get('tripo')
  const exec = {
    callId: 'call-live-fail',
    signal: new AbortController().signal,
    agent: agentObj,
  }

  // First run fails (0 credits actually charged) -> must redact secret in liveRecord.error AND roll back the 100-credit milestone!
  const failRun = await tool.execute({
    args: ['make', 'concept.png', '--model', 'tripo-p2', '-p', 'pbr=false'],
    title: 'Failed Run',
    streamPollMs: 10,
  }, exec)
  assert.equal(maxConcurrentPreflight, 2, 'whoami and --dry-run must execute concurrently via Promise.all')
  assert.equal(failRun.fullAccessSpent, 110)
  releaseCliRun()
  await new Promise(r => setTimeout(r, 35))
  const snapFailed = await remoteRecovery.resume('sess-v036', exec.signal)
  assert.doesNotThrow(() => taskRecoveryEndpoint.result.create().parse(snapFailed))
  assert.equal(snapFailed.jobs[0].status, 'failed')
  assert.ok(!snapFailed.jobs[0].error.includes('leaked_secret'), 'live job error must redact tsk_ secrets')

  // Second run succeeds (and over-spends 205 credits via chained steps) -> rolled-back 100 milestone fires on start, and 200 milestone catches up on settle!
  cliShouldFail = false
  billedCredits = 205
  stderrStream = ''
  const started = await tool.execute({
    args: ['make', 'concept.png', '--model', 'tripo-p2', '-p', 'pbr=false'],
    title: 'Oak Chest',
    streamPollMs: 10,
  }, { ...exec, callId: 'call-live-1' })
  assert.equal(approvalCalls, 0, 'Full access preset must not prompt approval.request')
  assert.equal(questionCalls, 0, 'Full access preset must not block on userQuestions.ask')
  assert.equal(started.status, 'started')
  assert.equal(started.fullAccess, true)
  assert.equal(started.fullAccessSpent, 110, 'failed 0-credit run must roll back milestone so the real paid run reports 110')
  assert.equal(started.inputImage, 'concept.png')
  assert.equal(started.model, 'P2-20260801')

  // Immediately after job start, resume() exposes the live starting job
  const snap0 = await remoteRecovery.resume('sess-v036', exec.signal)
  assert.doesNotThrow(() => taskRecoveryEndpoint.result.create().parse(snap0))
  assert.equal(snap0.polling, true)
  assert.equal(snap0.jobs[0].stage, 'starting')
  assert.equal(snap0.jobs[0].inputImage, 'concept.png')
  assert.equal(snap0.jobs[0].callId, 'call-live-1')

  // Stream task UUID + running 42% -> resume() overlays live 42% progress immediately
  stderrStream += `[tripo] submitted ${SAMPLE_TASK_ID}\nrunning 42%\n`
  await new Promise(r => setTimeout(r, 35))
  const snapMid = await remoteRecovery.resume('sess-v036', exec.signal)
  assert.doesNotThrow(() => taskRecoveryEndpoint.result.create().parse(snapMid))
  assert.equal(snapMid.jobs[0].taskId, SAMPLE_TASK_ID)
  assert.equal(snapMid.jobs[0].progress, 42)
  assert.equal(snapMid.tasks[0]?.taskId, SAMPLE_TASK_ID)
  assert.equal(snapMid.tasks[0]?.progress, 42)

  // Stream downloading + finish -> resume() shows success, 100%, modelPath, creditsConsumed=205, updated fullAccessSpent=205, and persisted jobId/callId on disk
  stderrStream += 'downloading 95%\n'
  await new Promise(r => setTimeout(r, 25))
  releaseCliRun()
  await new Promise(r => setTimeout(r, 45))
  const snapDone = await remoteRecovery.resume('sess-v036', exec.signal)
  assert.doesNotThrow(() => taskRecoveryEndpoint.result.create().parse(snapDone))
  assert.equal(snapDone.jobs[0].status, 'success')
  assert.equal(snapDone.jobs[0].stage, 'completed')
  assert.equal(snapDone.jobs[0].progress, 100)
  assert.equal(snapDone.jobs[0].creditsConsumed, 205)
  assert.equal(snapDone.jobs[0].fullAccessSpent, 205, 'actual charge crossing 200-credit milestone updates liveRecord.fullAccessSpent')
  assert.equal(snapDone.jobs[0].modelPath, `tripo-out/oak-chest-${SAMPLE_TASK_ID.slice(0, 8)}/model.glb`)

  const { readdir: readdirAsync } = await import('node:fs/promises')
  const recoveryRoot = join(ws, 'tripo-task-recovery-v1')
  const owners = await readdirAsync(recoveryRoot)
  const ownerDir = join(recoveryRoot, owners[0])
  const ownerFiles = await readdirAsync(ownerDir)
  assert.equal(ownerFiles.length, 1, `expected single coalesced receipt file per task, found ${ownerFiles.length}`)

  // Status-only disk update without modelPath must NEVER erase the already-persisted modelPath, jobId, or callId!
  const { recordSubmittedTask } = await import('../plugin/resume.js')
  await recordSubmittedTask(
    { dshEnv: { DSH_HOME: ws }, session: { id: 'sess-v036' } },
    { taskId: SAMPLE_TASK_ID, region: 'cn', status: 'success' },
    { marker: 'tsk_****8888', base: 'https://api.tripo3d.com' },
  )
  const persistedDisk = JSON.parse(await readFile(join(ownerDir, ownerFiles[0]), 'utf8')).receipt
  assert.equal(persistedDisk.modelPath, `tripo-out/oak-chest-${SAMPLE_TASK_ID.slice(0, 8)}/model.glb`)
  assert.equal(persistedDisk.jobId, started.jobId)
  assert.equal(persistedDisk.callId, 'call-live-1')

  // Non-Full-Access danger-full-access still falls back fail-closed to userQuestions.ask
  fullAccessEnabled = false
  const nonPresetStarted = await tool.execute({
    args: ['make', '--model', 'tripo-p2', '-p', 'pbr=false', 'wooden stool'],
    streamPollMs: 10,
  }, { ...exec, callId: 'call-live-2' })
  assert.equal(questionCalls, 1)
  assert.equal(nonPresetStarted.fullAccess, undefined)
  releaseCliRun()
  await new Promise(r => setTimeout(r, 30))

  assert.deepEqual(extractProgressDetails('queued\nrunning 68%'), { summary: 'running 68%', stage: 'running', progress: 68 })
  assert.equal(parseLiveJobSnapshot({ jobId: 'j1', status: 'running', stage: 'running', inputImage: '../escape.png' }), null)
  assert.equal(parseLiveJobSnapshot({ jobId: 'j1', status: 'failed', stage: 'failed', error: 'leaked tsk_raw_secret_key_1234567890' }), null)
  assert.equal(listSessionTripoJobs('sess-v036').length, 3)
})

test('v0.3.7 regressions: single-confirmation compose prompt, 0-credit tripo view studio open, preview.png thumbnail bridging, and right-sidebar Full access background jobs', async (t) => {
  const { registerRetextureRemote } = await import('../plugin/retexture.js')
  const { isSafeWorkspaceModelPath, isTaskPreviewImagePath, latestTaskReceipt, parseTaskReceipt, textureEndpoints } = await import('../plugin/workspace.js')

  const ws = await realpath(await mkdtemp(join(tmpdir(), 'tripo-v037-test-')))
  clearFullAccessSpend()
  t.after(async () => {
    disposeAllTripoJobs()
    clearFullAccessSpend()
    await rm(ws, { recursive: true, force: true })
  })

  // 1. Single-confirmation compose guidance & ["view", "<workspace-relative-path>"]
  const compose = buildTripoComposeText(
    { tools: { definitions: () => [{ name: 'tripo' }, { name: 'tripo_sign_in' }, { name: 'tripo_task' }] } },
    Config({ defaultRegion: 'cn', exportFormat: 'GLB' }),
    { scope: {}, toolSet: {} },
  )
  assert.match(compose, /Single native confirmation \(zero double-asking\)/)
  assert.match(compose, /\["view", "<workspace-relative-path>"\]/)

  // 2. 0-credit `tripo ["view", "<workspace-file>"]` opens regular workspace meshes and rejects traversal / symlinks / non-meshes
  await mkdir(join(ws, 'assets'), { recursive: true })
  await writeFile(join(ws, 'assets', 'prop.glb'), 'glTF-mock')
  await writeFile(join(ws, 'README.md'), '# doc')
  const outsideDir = await realpath(await mkdtemp(join(tmpdir(), 'tripo-v037-outside-')))
  t.after(async () => { await rm(outsideDir, { recursive: true, force: true }) })
  const outsideGlb = join(outsideDir, 'secret.glb')
  await writeFile(outsideGlb, 'outside')
  await symlink(outsideGlb, join(ws, 'assets', 'linked.glb'))

  const SOURCE_ID = '77777777-8888-4999-aaaa-bbbbbbbbbbbb'
  const CHILD_ID = '99999999-8888-4999-aaaa-cccccccccccc'
  const id8 = SOURCE_ID.slice(0, 8)
  const childId8 = CHILD_ID.slice(0, 8)

  const tools = new Map()
  let retextureImpl
  let remoteRecovery
  let effectCleanup
  let questionCalls = 0
  let cliCalls = 0
  let childInspectPolls = 0

  const sessionObj = {
    id: 'sess-v037',
    seq: 1,
    isOwnSeq: () => true,
    snapshotEvents: () => [],
    header: { cwd: ws, origin: 'user' },
  }
  const agentObj = { session: sessionObj }

  const ctx = {
    on() { return () => {} },
    effect(fn) {
      const clean = fn()
      if (typeof clean === 'function') {
        const prev = effectCleanup
        effectCleanup = () => { prev?.(); clean() }
      }
    },
    provide(key, value) {
      if (key === 'tripoTexture') retextureImpl = value
      if (key === 'tripoTasks') remoteRecovery = value
    },
    typert: { register() {} },
    tools: { register(def) { tools.set(def.name, def) } },
    sessionController: {
      async resolveAgent(sessionId) {
        return sessionId === 'sess-v037' ? { agent: agentObj } : null
      },
    },
    sandboxPolicy: {
      resolve() {
        return { mode: 'danger-full-access', workspaceRoot: ws }
      },
    },
    permissionPresets: {
      current: () => 'full-access',
      resolve: (id) => (id === 'full-access'
        ? { sandbox: 'danger-full-access', approval: 'never' }
        : { sandbox: 'danger-full-access', approval: 'on-request' }),
    },
    workingDirectory: { get: () => ws },
    userQuestions: {
      async ask(req) {
        questionCalls += 1
        return { answers: [{ id: req.questions[0].id, selected: ['Submit Tripo task'] }] }
      },
    },
    jobs: {
      jobSeq: 0,
      async start(spec) {
        const jid = `job-v037-${++this.jobSeq}`
        const hooks = spec.run({
          id: jid,
          updateProgress() {},
          append() {},
        })
        void hooks.done
        return jid
      },
    },
    shellEnv: { collect: () => ({ DSH_SESSION_ID: 'sess-v037', DSH_HOME: ws }) },
    shell: {
      resolve(spec) { return spec },
      async execute(spec) {
        cliCalls += 1
        const cmd = spec.command
        const b64Match = cmd.match(/--dsh-argv-b64\s+'?([A-Za-z0-9_-]+)'?/)
        const argv = b64Match
          ? JSON.parse(Buffer.from(b64Match[1], 'base64url').toString('utf8'))
          : (cmd.replace(/^.*cli-shim\.js'\s+/, '').match(/'[^']+'|\S+/g) ?? []).map(s => s.replace(/^'|'$/g, ''))
        if (argv.includes('whoami')) {
          return {
            async result() {
              return {
                exitCode: 0,
                stdout: { text: JSON.stringify({ region: 'cn', source: 'profile:default', profile: 'default', balance: 600, key: 'tsk_****9999', api_base_url: 'https://api.tripo3d.com' }) },
                stderr: { text: '' },
              }
            },
          }
        }
        if (argv.includes('task') && argv.includes('get') && argv.includes(SOURCE_ID)) {
          return {
            async result() {
              return {
                exitCode: 0,
                stdout: { text: JSON.stringify({ task_id: SOURCE_ID, status: 'success' }) },
                stderr: { text: '' },
              }
            },
          }
        }
        if (argv.includes('--dry-run')) {
          const isTex = argv.includes('model') && argv.includes('texture')
          const promptFlag = argv.find(a => a.startsWith('texture_prompt='))
          const texPrompt = promptFlag ? JSON.parse(promptFlag.slice('texture_prompt='.length)) : undefined
          return {
            async result() {
              return {
                exitCode: 0,
                stdout: {
                  text: JSON.stringify({
                    dry_run: true,
                    valid: true,
                    model: isTex ? 'v3.5-20260815' : 'P2-20260801',
                    steps: [{
                      name: isTex ? 'texture' : 'text-to-model',
                      endpoint: isTex ? '/v3/models/texture' : '/v3/generation/text-to-model',
                      payload: isTex
                        ? { model: 'v3.5-20260815', input: SOURCE_ID, texture_quality: 'standard', pbr: false, texture_prompt: texPrompt }
                        : { model: 'P2-20260801' },
                    }],
                    generation_credits_estimate: isTex ? null : 95,
                    warnings: isTex ? ['remote input availability, upstream task state and server-side acceptance are not checked by this offline plan'] : [],
                    errors: [],
                  }),
                },
                stderr: { text: '' },
              }
            },
          }
        }
        if (argv.includes('model') && argv.includes('texture') && argv.includes('--no-wait')) {
          return {
            async result() {
              return {
                exitCode: 0,
                stdout: { text: JSON.stringify({ task_id: CHILD_ID, status: 'queued' }) },
                stderr: { text: '' },
              }
            },
          }
        }
        if (argv.includes('task') && argv.includes('get') && argv.includes(CHILD_ID) && !argv.includes('--download')) {
          childInspectPolls += 1
          const done = childInspectPolls >= 2
          return {
            async result() {
              return {
                exitCode: 0,
                stdout: { text: JSON.stringify({ task_id: CHILD_ID, status: done ? 'success' : 'running', progress: done ? 100 : 55 }) },
                stderr: { text: '' },
              }
            },
          }
        }
        if (argv.includes('task') && argv.includes('get') && argv.includes(CHILD_ID) && argv.includes('--download')) {
          ctx._childDownloadCount = (ctx._childDownloadCount ?? 0) + 1
          const outIdx = argv.indexOf('--out')
          const outDir = argv[outIdx + 1]
          await mkdir(join(ws, outDir), { recursive: true })
          await writeFile(join(ws, outDir, 'model.glb'), 'child-retextured-glb')
          await writeFile(join(ws, outDir, 'preview.png'), 'child-preview-png')
          return {
            async result() {
              return {
                exitCode: 0,
                stdout: { text: JSON.stringify({ task_id: CHILD_ID, status: 'success', files: [`${outDir}/model.glb`, `${outDir}/preview.png`] }) },
                stderr: { text: '' },
              }
            },
          }
        }
        // Custom -o assets/tripo-out + --name slug writes nested assets/tripo-out/custom-prop-<id8>/{model.glb,preview.png,task.json} to test subdirectory bridging!
        const slugDir = join(ws, 'assets', 'tripo-out', `custom-prop-${id8}`)
        await mkdir(slugDir, { recursive: true })
        await writeFile(join(slugDir, 'model.glb'), 'source-glb-bytes')
        await writeFile(join(slugDir, 'preview.png'), 'RIFF\x00\x00\x00\x00WEBPVP8 ')
        await writeFile(join(slugDir, 'task.json'), JSON.stringify({ task_id: SOURCE_ID }))
        return {
          async result() {
            return {
              exitCode: 0,
              stdout: {
                text: JSON.stringify({
                  task_id: SOURCE_ID,
                  status: 'success',
                  credits_consumed: 95,
                  model_file: `assets/tripo-out/custom-prop-${id8}/model.glb`,
                  preview: `assets/tripo-out/custom-prop-${id8}/preview.png`,
                }),
              },
              stderr: { text: `[tripo] ${SOURCE_ID}\nrunning 100%\n` },
            }
          },
        }
      },
    },
  }

  registerTripoPassthrough(ctx)
  const recovery = registerTaskRecovery(ctx)
  registerTaskRecoveryRemote(ctx, recovery)
  registerRetextureRemote(ctx, { jobIntervalMs: 15, jobMaxAttempts: 10 })

  const tripoTool = tools.get('tripo')
  const exec = { callId: 'call-view-1', signal: new AbortController().signal, agent: agentObj }

  const callsBeforeView = cliCalls
  const opened = await tripoTool.execute({ args: ['view', 'assets/prop.glb'] }, exec)
  assert.deepEqual(opened, { status: 'opened', previewFile: 'assets/prop.glb', format: 'GLB' })
  assert.equal(cliCalls, callsBeforeView, 'tripo view must validate locally at 0 credits without spawning CLI')
  const snapAfterView = await remoteRecovery.resume('sess-v037', exec.signal)
  assert.doesNotThrow(() => taskRecoveryEndpoint.result.create().parse(snapAfterView))
  assert.equal(snapAfterView.openedPreview?.previewFile, 'assets/prop.glb', 'tripoTasks.resume must expose openedPreview so collapsed 1s turns still auto-open Studio')

  await assert.rejects(() => tripoTool.execute({ args: ['view', '../secret.glb'] }, exec), /existing regular \.glb/)
  await assert.rejects(() => tripoTool.execute({ args: ['view', 'assets/linked.glb'] }, exec), /existing regular \.glb/)
  await assert.rejects(() => tripoTool.execute({ args: ['view', 'README.md'] }, exec), /existing regular \.glb/)
  await assert.rejects(() => tripoTool.execute({ args: ['view', 'C:/outside/prop.glb'] }, exec), /existing regular \.glb/)
  assert.equal(isSafeWorkspaceModelPath('assets/prop.glb'), true)
  assert.equal(isSafeWorkspaceModelPath('../prop.glb'), false)
  assert.equal(isSafeWorkspaceModelPath('C:/outside/prop.glb'), false)
  assert.equal(isSafeWorkspaceModelPath('C:\\outside\\prop.glb'), false)
  assert.equal(isSafeWorkspaceModelPath('assets/prop.glb:ads'), false)
  assert.equal(parseLiveJobSnapshot({
    jobId: 'job-win',
    status: 'running',
    stage: 'running',
    inputImage: 'C:/outside/ref.png',
  }), null)

  // 3. Custom --name generation bridges both model.glb AND sibling preview.png into tripo-out/custom-prop-<id8>/
  const genStarted = await tripoTool.execute({
    args: ['make', '--name', 'custom-prop', '--model', 'tripo-p2', '-p', 'pbr=false', 'wooden crate'],
    title: 'Wooden Crate',
    streamPollMs: 10,
  }, { ...exec, callId: 'call-gen-src' })
  assert.equal(genStarted.status, 'started')
  await new Promise(r => setTimeout(r, 60))

  const snapSrc = await remoteRecovery.resume('sess-v037', exec.signal)
  assert.doesNotThrow(() => taskRecoveryEndpoint.result.create().parse(snapSrc))
  const expectedModelPath = `tripo-out/custom-prop-${id8}/model.glb`
  const expectedPreviewPath = `tripo-out/custom-prop-${id8}/preview.png`
  const srcTask = snapSrc.tasks.find(item => item.taskId === SOURCE_ID)
  assert.equal(srcTask?.modelPath, expectedModelPath)
  assert.equal(srcTask?.previewPath, expectedPreviewPath)
  assert.equal(isTaskPreviewImagePath(expectedPreviewPath, SOURCE_ID), true)
  assert.equal(isTaskPreviewImagePath(expectedPreviewPath, CHILD_ID), false, 'previewPath must bind strictly to its own task id8')
  assert.equal(parseTaskReceipt({ taskId: SOURCE_ID, region: 'cn', status: 'success', previewPath: '../escape.png' }), null)
  assert.equal(
    latestTaskReceipt(srcTask, { taskId: SOURCE_ID, region: 'cn', profile: 'default', status: 'success' }, true).previewPath,
    expectedPreviewPath,
    'status-only updates must preserve previewPath alongside modelPath',
  )
  assert.equal(
    latestTaskReceipt(
      { taskId: SOURCE_ID, region: 'cn', profile: 'default', status: 'success', modelPath: expectedModelPath, seq: 10 },
      { taskId: SOURCE_ID, region: 'cn', profile: 'default', status: 'success', previewPath: expectedPreviewPath, seq: 8 },
    ).previewPath,
    expectedPreviewPath,
    'out-of-order lower-seq receipt must backfill missing previewPath',
  )

  // 4. Right-sidebar retexture in Full access mode executes without userQuestions.ask and auto-downloads child GLB + preview.png in background!
  const quote = await retextureImpl.quote('sess-v037', {
    sourceTaskId: SOURCE_ID,
    region: 'cn',
    profile: 'default',
    prompt: 'weathered bronze patina',
  }, exec.signal)
  assert.equal(quote.estimatedCredits, 10)

  const sub = await retextureImpl.submit('sess-v037', quote.quoteId, exec.signal)
  assert.equal(sub.status, 'queued')
  assert.equal(sub.taskId, CHILD_ID)
  assert.equal(questionCalls, 0, 'right-sidebar submit in Full access mode must not block on userQuestions.ask')

  // Race concurrent retextureImpl.refresh against detached startSubmittedTaskJob to verify zero duplicate downloads & zero clobber!
  const [raceRefresh] = await Promise.all([
    retextureImpl.refresh('sess-v037', { sourceTaskId: SOURCE_ID, region: 'cn', profile: 'default', targetTaskId: CHILD_ID }, exec.signal),
    (async () => {
      for (let i = 0; i < 30; i++) {
        const ver = await retextureImpl.versions('sess-v037', { sourceTaskId: SOURCE_ID, region: 'cn', profile: 'default' }, exec.signal)
        if (ver.versions[0]?.modelPath) break
        await new Promise(r => setTimeout(r, 20))
      }
    })(),
  ])
  assert.ok(raceRefresh)
  const finalVersions = await retextureImpl.versions('sess-v037', { sourceTaskId: SOURCE_ID, region: 'cn', profile: 'default' }, exec.signal)
  assert.doesNotThrow(() => textureEndpoints[2].result.create().parse(finalVersions))
  assert.equal(finalVersions.versions.length, 1)
  assert.equal(finalVersions.versions[0].taskId, CHILD_ID)
  assert.equal(finalVersions.versions[0].status, 'success')
  assert.match(finalVersions.versions[0].modelPath, new RegExp(`^tripo-task-${childId8}-[A-Za-z0-9]{6}\\/model\\.glb$`))
  assert.match(finalVersions.versions[0].previewPath, new RegExp(`^tripo-task-${childId8}-[A-Za-z0-9]{6}\\/preview\\.png$`))
  assert.equal(ctx._childDownloadCount, 1, 'concurrent refresh + background job must deduplicate task download to 1 call')

  const snapAfterChild = await remoteRecovery.resume('sess-v037', exec.signal)
  const childJobSnap = snapAfterChild.jobs?.find(j => j.taskId === CHILD_ID)
  assert.equal(childJobSnap?.fullAccess, true)
  assert.equal(childJobSnap?.fullAccessSpent, 105, 'crossing 100-credit milestone (95 + 10 = 105) must record cumulative fullAccessSpent on live job')
  assert.equal(childJobSnap?.previewPath, finalVersions.versions[0].previewPath)

  // Replacing child preview.png with a symlink outside workspace must strip previewPath while keeping valid modelPath
  const childPreviewDisk = join(ws, ...finalVersions.versions[0].previewPath.split('/'))
  await unlink(childPreviewDisk)
  await symlink(outsideGlb, childPreviewDisk)
  const afterSymlinkSwap = await retextureImpl.versions('sess-v037', { sourceTaskId: SOURCE_ID, region: 'cn', profile: 'default' }, exec.signal)
  assert.equal(afterSymlinkSwap.versions[0].modelPath, finalVersions.versions[0].modelPath)
  assert.equal(afterSymlinkSwap.versions[0].previewPath, undefined, 'symlink-swapped preview.png must be stripped by checkLocalPath')

  effectCleanup?.()
})

test('v0.3.8 regressions: WebP preview.webp magic-byte naming, extension-less DSH chat image uploads, sandboxed context.json, Host tripo-out symlink block, non-GLB FBX/STL bridging, cold-agent hibernation, and task get --download receipt normalization', async (t) => {
  const { createServer } = await import('node:http')
  const { existsSync } = await import('node:fs')
  const { isTaskModelPath, readPassthroughReceipts } = await import('../plugin/workspace.js')
  const { recordSessionPreviewOpen, recordSubmittedTask } = await import('../plugin/resume.js')

  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'tripo-v038-test-')))
  const ws = join(tmp, 'ws')
  const outsideDir = join(tmp, 'outside-target')
  const dshHome = join(tmp, 'dsh-home')
  const tripoHomeDir = join(tmp, 'tripo-home')
  await mkdir(ws, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await mkdir(join(dshHome, 'attachments', 'v1', 'objects', 'ab'), { recursive: true })
  await mkdir(tripoHomeDir, { recursive: true })

  // Real minimal WebP header (RIFF....WEBP) + GLB header (glTF\x02\0\0\0)
  const webpBytes = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    0x0c, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d,
    0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00,
  ])
  const glbBytes = Buffer.from('glTF\x02\x00\x00\x00\x0c\x00\x00\x00', 'binary')

  // Extension-less DSH chat attachment file (`$DSH_HOME/attachments/v1/objects/ab/<64hex>`)
  const extlessImg = join(dshHome, 'attachments', 'v1', 'objects', 'ab', 'c0ffee0123456789abcdef0123456789abcdef0123456789abcdef0123456789')
  await writeFile(extlessImg, webpBytes)

  const CLI_TASK_ID = '88776655-4433-4221-8999-aabbccddeeff'
  let uploadedMultipartSnippet = ''

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const url = req.url || ''
      const baseUrl = `http://127.0.0.1:${server.address().port}`
      if (url.includes('/account/balance')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: { balance: 999, frozen: 0 } }))
        return
      }
      if (url.includes('/files') && req.method === 'POST') {
        uploadedMultipartSnippet = Buffer.concat(chunks).subarray(0, 512).toString('latin1')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: { image_token: 'file_tok_webp_123', file_token: 'file_tok_webp_123' } }))
        return
      }
      if (url.includes('/generation/') && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: { task_id: CLI_TASK_ID } }))
        return
      }
      if (url.includes(`/tasks/${CLI_TASK_ID}`)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        // Intentionally return an extension-less rendered_image URL serving WebP bytes!
        res.end(JSON.stringify({
          code: 0,
          data: {
            task_id: CLI_TASK_ID,
            type: 'image_to_model',
            status: 'success',
            progress: 100,
            credits_consumed: 100,
            output: {
              pbr_model: `${baseUrl}/cdn/model.glb`,
              rendered_image: `${baseUrl}/cdn/render-blob-no-ext`,
            },
          },
        }))
        return
      }
      if (url === '/cdn/model.glb') {
        res.writeHead(200, { 'content-type': 'model/gltf-binary' })
        res.end(glbBytes)
        return
      }
      if (url === '/cdn/render-blob-no-ext') {
        res.writeHead(200, { 'content-type': 'image/webp' })
        res.end(webpBytes)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const apiBase = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    disposeAllTripoJobs()
    clearFullAccessSpend()
    await new Promise(r => server.close(r))
    await rm(tmp, { recursive: true, force: true })
  })

  // 1. Run real bundled cli-shim.js -> dist/tripo-cli.js with extension-less WebP input + extension-less WebP output URL
  await writeFile(join(tripoHomeDir, 'config.json'), JSON.stringify({
    active_profile: 'studio',
    profiles: {
      studio: {
        api_key: 'tsk_test_v038_valid_key_1234567890',
        region: 'cn',
        api_base_url: apiBase,
      },
    },
  }), { mode: 0o600 })

  const { stdout } = await execFileAsync(
    process.execPath,
    [SHIM_PATH, 'make', '--yes', '--no-open', '--json', '--name', 'hero', '--model', 'tripo-p2', '-p', 'pbr=false', extlessImg],
    {
      cwd: ws,
      env: {
        ...process.env,
        TRIPO_HOME: tripoHomeDir,
        TRIPO_ANALYTICS_ENABLED: '0',
        NO_PROXY: '127.0.0.1,localhost',
      },
    },
  )
  const cliResult = JSON.parse(stdout.trim().split('\n').at(-1))
  assert.equal(cliResult.task_id, CLI_TASK_ID)
  assert.match(uploadedMultipartSnippet, /\.webp"/, 'extension-less DSH chat WebP attachment must upload with sniffed .webp filename')
  assert.match(uploadedMultipartSnippet, /Content-Type:\s*image\/webp/i, 'extension-less DSH chat WebP attachment must upload with image/webp MIME')
  assert.ok(String(cliResult.preview).endsWith('preview.webp'), `expected preview.webp, got ${cliResult.preview}`)
  assert.equal(existsSync(join(cliResult.output_dir, 'preview.webp')), true, 'preview.webp must exist with true WebP extension')
  assert.equal(existsSync(join(cliResult.output_dir, 'rendered_image.webp')), true, 'extension-less WebP render URL must be renamed to rendered_image.webp')
  assert.equal(existsSync(join(cliResult.output_dir, 'preview.png')), false, 'must NEVER write raw WebP bytes under fake preview.png')
  assert.equal(existsSync(join(ws, '.tripo', 'context.json')), false, 'DSH CLI runs must NEVER pollute user Git workspace with .tripo/context.json')
  assert.equal(JSON.parse(await readFile(join(tripoHomeDir, 'context.json'), 'utf8')).last_task_id, CLI_TASK_ID, 'last_task_id must redirect to $TRIPO_HOME/context.json')

  // 2. saveHostTripoApiKey with omitted profile honors active_profile ('studio') instead of hardcoding 'default'
  const origHome = process.env.TRIPO_HOME
  process.env.TRIPO_HOME = tripoHomeDir
  invalidateHostTripoCache()
  try {
    const savedStatus = await saveHostTripoApiKey({
      region: 'cn',
      apiKey: 'tsk_test_v038_updated_studio_key_987654',
      runner: async () => ({
        exitCode: 0,
        data: { region: 'cn', balance: 500, frozen: 0, profile: 'studio', source: 'env:TRIPO_API_KEY' },
      }),
    })
    assert.equal(savedStatus.connected, true)
    const updatedCfg = JSON.parse(await readFile(join(tripoHomeDir, 'config.json'), 'utf8'))
    assert.equal(updatedCfg.profiles.studio.api_key, 'tsk_test_v038_updated_studio_key_987654', 'omitted profile must target active_profile studio')
    assert.equal(updatedCfg.profiles.default, undefined, 'must not create unintended default profile when studio is active')
  } finally {
    if (origHome === undefined) delete process.env.TRIPO_HOME
    else process.env.TRIPO_HOME = origHome
    invalidateHostTripoCache()
  }

  // 3. Host `tripo-out -> outsideDir` symlink escape block, 36-char task_id collision disambiguation, non-GLB (.fbx/.stl) bridging & `task get --download` receipt normalization
  const TASK_A = '12345678-aaaa-4111-8111-111111111111'
  const TASK_B = '12345678-bbbb-4222-8222-222222222222'
  await mkdir(join(ws, 'assets', 'a', 'prop'), { recursive: true })
  await mkdir(join(ws, 'assets', 'b', 'prop'), { recursive: true })
  await writeFile(join(ws, 'assets', 'a', 'prop', 'model.fbx'), 'FBX-A')
  await writeFile(join(ws, 'assets', 'a', 'prop', 'preview.webp'), webpBytes)
  await writeFile(join(ws, 'assets', 'a', 'prop', 'task.json'), JSON.stringify({ task_id: TASK_A }))
  await writeFile(join(ws, 'assets', 'b', 'prop', 'model.stl'), 'STL-B')
  await writeFile(join(ws, 'assets', 'b', 'prop', 'task.json'), JSON.stringify({ task_id: TASK_B }))

  // Plant malicious symlink `<ws>/tripo-out -> outsideDir`!
  await rm(join(ws, 'tripo-out'), { recursive: true, force: true })
  await symlink(outsideDir, join(ws, 'tripo-out'))

  const tools = new Map()
  let remoteRecovery = null
  let resolveAgentCount = 0
  const liveAgents = new Map()
  const sessionObj = {
    id: 'sess-v038',
    seq: 1,
    header: { id: 'sess-v038', cwd: ws },
    isOwnSeq: () => true,
    snapshotEvents: () => [],
  }
  const agentObj = { session: sessionObj }
  liveAgents.set('sess-v038', agentObj)

  const ctx = {
    effect() {},
    on() {},
    provide(name, svc) {
      if (name === 'tripoTasks') remoteRecovery = svc
    },
    typert: { register() {} },
    agents: { get: (id) => liveAgents.get(id) },
    tools: { register(def) { tools.set(def.name, def) } },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ws }) },
    workingDirectory: { get: () => ws },
    shellEnv: { collect: () => ({ DSH_HOME: dshHome }) },
    sessionController: {
      async resolveAgent(id) {
        resolveAgentCount += 1
        return { agent: agentObj }
      },
    },
    shell: {
      resolve: (spec) => spec,
      async execute(spec) {
        const b64 = String(spec.command).match(/--dsh-argv-b64\s+([A-Za-z0-9_-]+)/)?.[1]
        const argv = b64 ? JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) : []
        if (argv.includes('whoami')) {
          return {
            async result() {
              return {
                exitCode: 0,
                stdout: { text: JSON.stringify({ region: 'cn', balance: 500, key: 'tsk_xxxx...1234', api_base_url: 'https://api.tripo3d.com/v3', source: 'profile:default', profile: 'default' }) },
                stderr: { text: '' },
              }
            },
          }
        }
        const queriedId = argv.find(a => a === TASK_A || a === TASK_B)
        if (queriedId === TASK_A) {
          return {
            async result() {
              return {
                exitCode: 0,
                stdout: {
                  text: JSON.stringify({
                    task_id: TASK_A,
                    status: 'success',
                    output_dir: 'assets/a/prop',
                    files: ['model.fbx', 'preview.webp'],
                  }),
                },
                stderr: { text: '' },
              }
            },
          }
        }
        return {
          async result() {
            return {
              exitCode: 0,
              stdout: {
                text: JSON.stringify({
                  task_id: TASK_B,
                  status: 'success',
                  output_dir: 'assets/b/prop',
                  files: ['model.stl'],
                }),
              },
              stderr: { text: '' },
            }
          },
        }
      },
    },
  }

  registerTripoPassthrough(ctx)
  const recovery = registerTaskRecovery(ctx)
  registerTaskRecoveryRemote(ctx, recovery)
  const tripoTool = tools.get('tripo')
  const exec = { callId: 'call-v038', signal: new AbortController().signal, agent: agentObj }

  // Attempt bridging while `tripo-out` is a symlink to `outsideDir` -> MUST NOT touch `outsideDir`!
  const blockedRes = await tripoTool.execute({ args: ['task', 'get', TASK_A, '--download'] }, exec)
  assert.equal(blockedRes.taskId, TASK_A)
  assert.equal(blockedRes.modelPath, undefined, 'symlinked tripo-out must block bridging')
  assert.equal(existsSync(join(outsideDir, 'prop-12345678')), false, 'Host must NEVER create directories outside workspace through a tripo-out symlink')

  // Remove malicious symlink and verify concurrent `.fbx` + `.stl` bridging into a brand-new `tripo-out`
  // (tolerating concurrent single-level `mkdir` `EEXIST`), bare `files` resolution via `output_dir`,
  // `task get --download` normalized camelCase receipts, and colliding 8-hex prefix disambiguation!
  await unlink(join(ws, 'tripo-out'))
  const [resA, resB] = await Promise.all([
    tripoTool.execute({ args: ['task', 'get', TASK_A, '--download'] }, exec),
    tripoTool.execute({ args: ['task', 'get', TASK_B, '--download'] }, exec),
  ])
  assert.equal(resA.taskId, TASK_A)
  assert.equal(resA.region, 'cn')
  assert.equal(resA.profile, 'default')
  assert.ok(
    resA.modelPath === 'tripo-out/prop-12345678/model.fbx' || resA.modelPath === 'tripo-out/prop-aaaa4111-12345678/model.fbx',
    `unexpected TASK_A bridged modelPath: ${resA.modelPath}`,
  )
  assert.equal(resA.previewPath, resA.modelPath.replace(/model\.fbx$/, 'preview.webp'))
  assert.equal(isTaskModelPath(resA.modelPath, TASK_A), true)
  const parsedCardReceipts = readPassthroughReceipts(tripoTool.output.render({}, resA))
  assert.equal(parsedCardReceipts.length, 1, 'task get --download output must parse as a normalized PassthroughCard receipt')
  assert.equal(parsedCardReceipts[0].modelPath, resA.modelPath)

  assert.ok(
    resB.modelPath === 'tripo-out/prop-bbbb4222-12345678/model.stl' || resB.modelPath === 'tripo-out/prop-12345678/model.stl',
    'concurrent TASK_B bridge must succeed cleanly without EEXIST drop',
  )
  assert.notEqual(resA.modelPath, resB.modelPath, 'colliding 8-hex prefix tasks must disambiguate into separate folders')
  assert.equal(isTaskModelPath(resB.modelPath, TASK_B), true)
  assert.equal(await readFile(join(ws, ...resA.modelPath.split('/')), 'utf8'), 'FBX-A', 'TASK_A file must remain intact')
  assert.equal(await readFile(join(ws, ...resB.modelPath.split('/')), 'utf8'), 'STL-B', 'TASK_B file must remain intact')

  // 4. Cold-session hibernation (per-session storageEpoch isolation + post-restart disk fast-path) & openedPreview clearing
  recordSessionPreviewOpen('sess-v038', 'assets/a/prop/model.fbx')
  const liveSnap = await remoteRecovery.resume('sess-v038', exec.signal)
  assert.equal(liveSnap.openedPreview?.previewFile, 'assets/a/prop/model.fbx')
  assert.equal(resolveAgentCount, 0, 'live agent in ctx.agents must not call sessionController.resolveAgent')

  // Wait for initial recovery controller to settle, then unload the agent (simulating DSH cold hibernation)
  await new Promise(r => setTimeout(r, 40))
  liveAgents.delete('sess-v038')
  // Cross-session write in an unrelated session MUST NOT invalidate `sess-v038`'s cold snapshot!
  recordSessionPreviewOpen('sess-other-v038', 'assets/b/prop/model.stl')
  for (let i = 0; i < 4; i++) {
    const coldSnap = await remoteRecovery.resume('sess-v038', exec.signal)
    assert.equal(coldSnap.polling, false)
    assert.ok(coldSnap.tasks.some(item => item.taskId === TASK_A))
  }
  assert.equal(resolveAgentCount, 0, 'cross-session activity must never invalidate another cold session snapshot or call resolveAgent')

  // Simulate full DSH process restart (brand-new recovery instance with empty in-memory coldSnapshots)
  let restartedRemote = null
  const restartedCtx = {
    ...ctx,
    provide(name, svc) {
      if (name === 'tripoTasks') restartedRemote = svc
    },
  }
  registerTaskRecoveryRemote(restartedCtx, registerTaskRecovery(restartedCtx))
  const postRestartColdSnap = await restartedRemote.resume('sess-v038', exec.signal)
  assert.equal(postRestartColdSnap.polling, false)
  assert.ok(postRestartColdSnap.tasks.some(item => item.taskId === TASK_A))
  assert.equal(resolveAgentCount, 0, 'post-restart cold session with all settled disk receipts must read disk without calling resolveAgent')

  // Recording a new task immediately clears stale openedPreview
  recordSessionPreviewOpen('sess-v038', 'assets/a/prop/model.fbx')
  await recordSubmittedTask(
    { dshEnv: { DSH_HOME: dshHome }, session: sessionObj },
    { taskId: TASK_A, region: 'cn', profile: 'default', status: 'running' },
    { marker: 'tsk_xxxx...1234', base: 'https://api.tripo3d.com/v3' },
  )
  liveAgents.set('sess-v038', agentObj)
  const afterNewTaskSnap = await remoteRecovery.resume('sess-v038', exec.signal)
  assert.equal(afterNewTaskSnap.openedPreview, undefined, 'submitting/recording a new task must clear stale openedPreview')

  // 5. v0.3.9: resolveInputImageForJob stages extension-less $DSH_HOME/attachments/v1/objects/<2hex>/<64hex> & extension-less workspace images for live backdrop thumbnails
  const attachHash = 'ab' + 'c'.repeat(62)
  const attachDir = join(dshHome, 'attachments', 'v1', 'objects', 'ab')
  await mkdir(attachDir, { recursive: true })
  const attachPath = join(attachDir, attachHash)
  await writeFile(attachPath, webpBytes)
  await writeFile(join(ws, 'raw_ref_image'), webpBytes)

  let capturedJobs = []
  const jobCtx = {
    ...ctx,
    tools: { register(def) { tools.set(`job_${def.name}`, def) } },
    userQuestions: { ask: async () => ({ answers: [{ selected: ['Submit Tripo task'] }] }) },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ws }) },
    jobs: {
      async start(spec) {
        const id = `job-${capturedJobs.length + 1}`
        capturedJobs.push({ id, spec })
        return id
      },
    },
    shell: {
      resolve: (spec) => spec,
      async execute(spec) {
        const b64 = String(spec.command).match(/--dsh-argv-b64\s+([A-Za-z0-9_-]+)/)?.[1]
        const argv = b64 ? JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) : []
        if (argv.includes('--dry-run')) {
          return {
            async result() {
              return { exitCode: 0, stdout: { text: JSON.stringify({ dry_run: true, valid: true, generation_credits_estimate: 20, steps: [{ endpoint: '/v3/generation/image-to-model' }] }) }, stderr: { text: '' } }
            },
          }
        }
        return ctx.shell.execute(spec)
      },
    },
  }
  registerTripoPassthrough(jobCtx)
  const jobTripo = tools.get('job_tripo')
  const startedAttach = await jobTripo.execute({ args: ['make', attachPath] }, exec)
  assert.equal(startedAttach.status, 'started')
  const liveAttach = listSessionTripoJobs('sess-v038').find(j => j.jobId === startedAttach.jobId)
  assert.equal(liveAttach?.inputImage, `tripo-out/.inputs/${attachHash.slice(0, 16)}.webp`, 'extension-less DSH chat image attachment must stage into tripo-out/.inputs/<hash16>.webp for live progress thumbnail')

  const startedRawWs = await jobTripo.execute({ args: ['make', 'raw_ref_image'] }, exec)
  assert.equal(startedRawWs.status, 'started')
  const liveRawWs = listSessionTripoJobs('sess-v038').find(j => j.jobId === startedRawWs.jobId)
  assert.equal(liveRawWs?.inputImage, 'raw_ref_image', 'extension-less workspace image must pass parseLiveJobSnapshot and stream as inputImage')
  disposeAllTripoJobs()
})
