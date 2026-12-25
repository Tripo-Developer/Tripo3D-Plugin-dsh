// Public Cordis host service (`ctx.provide('tripo', service)`) and the unified
// `tripo` CLI passthrough tool (with native approval + `ctx.jobs` background streaming).
import { constants as fsConstants, readFileSync } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { setLiveJobFullAccessSpent, startTripoCliJob } from './jobs.js'
import { clearSessionPreviewOpen, recordSessionPreviewOpen, recordSubmittedTask } from './resume.js'
import { signInOnHost, topUpUrlForRegion } from './shell-env.js'
import { createTripoQuery, extractCliError, inspectTask, longCommandTimeoutMs, resolveTripoProfile, runTripo, verifyWorkspaceRegularFile } from './task.js'
import { isSafeWorkspaceModelPath, isTaskId, isTaskModelPath, isTaskPreviewImagePath, isTaskProfile, previewModelExtensions, taskRegions, taskStatuses } from './workspace.js'

const MAX_ARGS = 128
const MAX_ARG_LEN = 4096
const RESULT_TEXT_MAX = 16_000
const FULL_ACCESS_STEP = 100
const UNKNOWN_FULL_ACCESS_ESTIMATE = 50
const MAX_TRACKED_SPEND_SESSIONS = 64
const FAST_PREFLIGHT_WHOAMI_ENV = Object.freeze({
  TRIPO_DSH_HTTP_TIMEOUT_MS: '8000',
  TRIPO_DSH_MAX_RETRIES: '1',
})
const zhApproval = JSON.parse(readFileSync(new URL('./locale/zh.json', import.meta.url), 'utf8')).approval
const fullAccessSpendBySession = new Map()

export function clearFullAccessSpend() {
  fullAccessSpendBySession.clear()
}

const BLOCKED_COMMANDS = new Set(['login', 'logout', 'use', 'config', 'update', 'mcp', 'completion'])
const PAID_ROOT_COMMANDS = new Set(['make', 'generate', 'model', 'anim', 'mesh', 'redo', 'ai', 'batch'])
const READ_ONLY_COMMANDS = new Set(['models', 'whoami', 'balance', 'usage', 'task', 'history', 'doctor', 'docs', 'help', 'files', 'view'])
const REFUSED_FLAGS = /^--(?:key|paste|api-key)$/
const OWNED_FLAGS = new Set(['--json', '--yes', '--no-open', '--quiet'])

function isExecContext(value) {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value)
    && ('agent' in value || 'signal' in value || 'callId' in value)
    && !('exec' in value),
  )
}

function normalizeOptionalProfile(raw) {
  return raw === '' || raw === null ? undefined : raw
}

function resolveServiceCallContext(first, second) {
  if (isExecContext(first)) {
    return { exec: first, profile: normalizeOptionalProfile(second) }
  }
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    if (!first.exec) throw new Error('Pass { exec } from your tool execute(args, exec) handler when calling ctx.tripo.')
    return { exec: first.exec, profile: normalizeOptionalProfile(first.profile) }
  }
  throw new Error('Pass { exec, profile? } (or positional (exec, profile?)) when calling ctx.tripo.')
}

/** Build the public Cordis service object (`ctx.provide('tripo', service)`). */
export function createTripoService(ctx) {
  const call = async (exec, args, profile, { allowDryRunValidation = false } = {}) => {
    const query = createTripoQuery(ctx, exec)
    const { result, data } = await runTripo(ctx, query, args, profile, true)
    if (allowDryRunValidation && data?.dry_run === true) return data
    if (result.exitCode !== 0) {
      throw new Error(extractCliError(data, `The Tripo CLI could not run: ${args[0]}`, result?.stderr?.text))
    }
    return data
  }
  return {
    /** Model ids each capability accepts, read at runtime from the bundled CLI (offline). */
    async models(first, second) {
      const { exec, profile } = resolveServiceCallContext(first, second)
      return call(exec, ['models'], profile)
    },
    /** Active account, region and credit balance. Never returns the raw API key. */
    async account(first, second) {
      const { exec, profile } = resolveServiceCallContext(first, second)
      return call(exec, ['whoami'], profile)
    },
    /** Credit balance only (`{ balance, frozen }`). */
    async balance(first, second) {
      const { exec, profile } = resolveServiceCallContext(first, second)
      return call(exec, ['balance'], profile)
    },
    /** One task's status and optional workspace GLB download, by task id. */
    async task(first, second, third) {
      let exec
      let taskId
      let opts
      if (isExecContext(first)) {
        exec = first
        taskId = second
        opts = third && typeof third === 'object' && !Array.isArray(third) ? third : { profile: third }
      } else {
        taskId = first
        opts = second && typeof second === 'object' ? second : {}
        if (!opts.exec) throw new Error('Pass { exec, region?, profile?, download? } as the second argument to ctx.tripo.task.')
        exec = opts.exec
      }
      if (!isTaskId(taskId)) throw new Error('Pass a valid 36-character Tripo task UUID to ctx.tripo.task.')
      const profile = normalizeOptionalProfile(opts.profile)
      if (opts.download !== undefined || opts.region !== undefined) {
        let region = opts.region
        if (!region) {
          const whoami = await call(exec, ['whoami'], profile)
          region = whoami?.region
        }
        return inspectTask(ctx, { taskId, region, profile, download: opts.download }, exec)
      }
      return call(exec, ['task', 'get', taskId], profile)
    },
    /** Validate a request and report resolved model, chain steps and cost without spending credits. */
    async plan(first, second, third = {}, fourth) {
      let exec
      let inputOrArgs
      let options
      let profile
      if (isExecContext(first)) {
        exec = first
        inputOrArgs = second
        options = third ?? {}
        profile = normalizeOptionalProfile(fourth ?? options.profile)
      } else {
        inputOrArgs = first
        options = second && typeof second === 'object' ? second : {}
        if (!options.exec) throw new Error('Pass { exec, profile?, model?, forScenario?, then?, params? } to ctx.tripo.plan.')
        exec = options.exec
        profile = normalizeOptionalProfile(options.profile)
      }
      if (Array.isArray(inputOrArgs)) {
        const head = inputOrArgs[0] === 'tripo' || inputOrArgs[0] === 'tripo-cli' ? inputOrArgs[1] : inputOrArgs[0]
        const rawPlanArgs = head === 'make' || BLOCKED_COMMANDS.has(head) || READ_ONLY_COMMANDS.has(head) || (PAID_ROOT_COMMANDS.has(head) && head !== 'make')
          ? inputOrArgs
          : ['make', ...inputOrArgs]
        const { argv, extractedProfile } = prepareTripoArgs(rawPlanArgs)
        if (argv[0] === 'model' && argv[1] === 'texture') {
          const filtered = argv.slice(2).filter(tok => tok !== '--dry-run' && tok !== '--dry-run=true')
          return call(exec, ['model', 'texture', '--dry-run', '--yes', '--quiet', '--no-open', ...filtered], profile ?? extractedProfile, { allowDryRunValidation: true })
        }
        if (argv[0] !== 'make') {
          throw new Error(`ctx.tripo.plan only supports "make" and "model texture" dry-run planning (received "${argv[0]}").`)
        }
        const filtered = argv.slice(1).filter(tok => tok !== '--dry-run' && tok !== '--dry-run=true')
        return call(exec, ['make', '--dry-run', '--yes', '--quiet', '--no-open', ...filtered], profile ?? extractedProfile, { allowDryRunValidation: true })
      }
      const args = ['make', '--dry-run', '--yes', '--quiet', '--no-open']
      if (options.model) args.push('--model', String(options.model))
      if (options.forScenario) args.push('--for', String(options.forScenario))
      if (options.then) args.push('--then', String(options.then))
      if (Array.isArray(options.params)) {
        for (const param of options.params) args.push('-p', String(param))
      }
      return call(exec, [...args, '--', String(inputOrArgs ?? '')], profile, { allowDryRunValidation: true })
    },
    /** Start a host-managed browser sign-in outside the shell sandbox. */
    async signIn(first, second) {
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        return signInOnHost({ region: first.region, profile: first.profile, signal: first.signal })
      }
      return signInOnHost({ region: first, profile: second })
    },
    /** Execute any Tripo CLI command with preflight dry-run, native paid approval, ctx.jobs streaming, and right-sidebar Studio sync. */
    async run(first, second, third = {}) {
      if (isExecContext(first)) {
        return executeTripoCommand(ctx, { args: second, ...(third ?? {}) }, first)
      }
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        if (!first.exec) throw new Error('Pass { exec, args, profile?, estimatedCredits?, title? } to ctx.tripo.run.')
        const { exec, ...rest } = first
        return executeTripoCommand(ctx, rest, exec)
      }
      throw new Error('Pass (exec, args, options?) or ({ exec, args, ... }) to ctx.tripo.run.')
    },
  }
}

/** Expose the public `tripo` service when the host supports `ctx.provide`. */
export function registerTripoService(ctx) {
  if (typeof ctx.provide !== 'function') return
  ctx.provide('tripo', createTripoService(ctx))
}

/** Normalize and validate CLI arguments before running them through the literal relay. */
export function prepareTripoArgs(args) {
  if (!Array.isArray(args) || args.length === 0 || args.length > MAX_ARGS) {
    throw new Error(`Pass 1 to ${MAX_ARGS} Tripo CLI arguments, starting with the command (for example ["models"] or ["make", "--dry-run", "a wooden chair"]).`)
  }
  const raw = args.map((item, idx) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_ARG_LEN || item.includes('\0')) {
      throw new Error(`args[${idx}] must be a non-empty string without null bytes.`)
    }
    return item
  })
  if (raw[0] === 'tripo' || raw[0] === 'tripo-cli') raw.shift()
  const verb = raw[0]
  if (!verb || verb.startsWith('-')) {
    throw new Error('args must start with a Tripo CLI command name (for example "models", "balance", "make", "task").')
  }
  if (BLOCKED_COMMANDS.has(verb)) {
    if (verb === 'login' || verb === 'logout' || verb === 'use' || verb === 'config') {
      throw new Error(`"${verb}" mutates credentials. Call tripo_sign_in for host-managed browser sign-in instead.`)
    }
    throw new Error(`"${verb}" is not supported inside DSH tool calls.`)
  }
  if (!PAID_ROOT_COMMANDS.has(verb) && !READ_ONLY_COMMANDS.has(verb) && verb !== 'topup') {
    throw new Error(`Unknown Tripo CLI command "${verb}". Run ["help"] or ["models"] to inspect supported commands.`)
  }
  if (verb === 'topup') {
    throw new Error('Top-up happens in the Tripo web console (developers.tripo3d.com or developers.tripo3d.ai).')
  }

  const kept = []
  let extractedProfile
  let afterDoubleDash = false
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]
    if (afterDoubleDash) {
      kept.push(token)
      continue
    }
    if (token === '--') {
      afterDoubleDash = true
      kept.push(token)
      continue
    }
    const flag = token.startsWith('--') ? token.split('=', 1)[0] : token
    if (REFUSED_FLAGS.test(flag)) {
      throw new Error(`${flag} is not allowed in tool calls; credentials are managed by the host via tripo_sign_in or DSH shellEnv.`)
    }
    if (flag === '--profile') {
      const value = token.includes('=') ? token.slice(token.indexOf('=') + 1) : raw[++i]
      if (!isTaskProfile(value)) throw new Error('Invalid --profile name.')
      extractedProfile = value
      continue
    }
    if (OWNED_FLAGS.has(token)) continue
    kept.push(token)
  }
  return { argv: kept, extractedProfile }
}

/**
 * Classify whether a normalized Tripo CLI command spends credits (`paid`) or blocks (`long`).
 * Only inspects flags BEFORE `--` so prompt text after `--` can never spoof `--dry-run` or `--help`,
 * and checks ALL `--then` values so duplicate `--then rig-check --then rig` cannot bypass approval.
 */
export function classifyTripoArgs(argv) {
  const verb = argv[0]
  const dd = argv.indexOf('--')
  const optZone = dd >= 0 ? argv.slice(0, dd) : argv
  const afterVerb = dd >= 0 ? [...argv.slice(1, dd), ...argv.slice(dd + 1)] : argv.slice(1)

  const isHelp = verb === 'help' || optZone.includes('--help') || optZone.includes('-h') || optZone.includes('-v') || optZone.includes('--version')
  if (isHelp) return { paid: false, long: false, verb }
  const isDryRun = optZone.includes('--dry-run') || optZone.includes('--dry-run=true')
  if (isDryRun) return { paid: false, long: false, verb, dryRun: true }
  if (verb === 'anim' && (optZone[1] === 'rig-check' || optZone[1] === 'pre-rig-check')) {
    return { paid: false, long: false, verb: `anim ${optZone[1]}` }
  }

  if (verb === 'make') {
    const thenValues = []
    for (let i = 1; i < optZone.length; i++) {
      const tok = optZone[i]
      if (tok === '--then') {
        thenValues.push(optZone[i + 1] ?? '')
        i += 1
      } else if (tok.startsWith('--then=')) {
        thenValues.push(tok.slice('--then='.length))
      }
    }
    if (thenValues.length > 0 && thenValues.every(val => val === 'rig-check') && afterVerb.some(isTaskId)) {
      return { paid: false, long: false, verb: 'make rig-check' }
    }
  }

  if (verb === 'task') {
    const sub = optZone[1]
    return { paid: false, long: sub === 'watch', verb: `task ${sub ?? ''}`.trim() }
  }
  if (READ_ONLY_COMMANDS.has(verb)) {
    return { paid: false, long: false, verb }
  }
  const noWait = optZone.includes('--no-wait')
  return { paid: true, long: !noWait, verb }
}

export function formatTripoDisplay(argv) {
  const quote = (token) => (/^[A-Za-z0-9._:=,/@+-]+$/.test(token) ? token : `'${token.replace(/'/g, `'\\''`)}'`)
  return ['tripo', ...argv.map(quote)].join(' ')
}

function interpretHostApproval(outcome) {
  if (typeof outcome === 'string') return outcome === 'allowed-once' || outcome === 'allowed'
  if (outcome && typeof outcome === 'object') {
    if (outcome.allowed === true) return true
    const tag = outcome.outcome ?? outcome.decision ?? outcome.kind ?? outcome.status
    return tag === 'allowed-once' || tag === 'allowed'
  }
  return false
}

function optionalService(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined
  return typeof ctx.get === 'function' ? (ctx.get(key) ?? ctx[key]) : ctx[key]
}

/**
 * Detect whether the user explicitly set this main conversation's DSH permission preset
 * to Full access (`danger-full-access` + `approval === 'never'`). Bare headless/subagent
 * `never` overrides without `permissionPresets` stay fail-closed and still ask via `userQuestions`.
 */
export function isExplicitFullAccessPreset(ctx, exec) {
  const session = exec?.agent?.session
  if (!session || session.header?.origin === 'subagent') return false
  const presets = optionalService(ctx, 'permissionPresets')
  if (typeof presets?.current !== 'function' || typeof presets?.resolve !== 'function') return false
  try {
    const spec = presets.resolve(presets.current(session))
    return spec?.sandbox === 'danger-full-access' && spec?.approval === 'never'
  } catch {
    return false
  }
}

function tallySpendTotal(tally) {
  return Math.round(tally.runs.reduce((sum, item) => {
    if (typeof item.actual === 'number') {
      return sum + (item.open ? Math.max(item.estimate, item.actual) : item.actual)
    }
    return sum + item.estimate
  }, 0) * 100) / 100
}

export function startFullAccessSpendRun(sessionId, estimate) {
  if (typeof sessionId !== 'string' || !sessionId) return null
  let tally = fullAccessSpendBySession.get(sessionId)
  if (tally) {
    fullAccessSpendBySession.delete(sessionId)
    fullAccessSpendBySession.set(sessionId, tally)
  } else {
    tally = { runs: [], nextMark: FULL_ACCESS_STEP }
    fullAccessSpendBySession.set(sessionId, tally)
    while (fullAccessSpendBySession.size > MAX_TRACKED_SPEND_SESSIONS) {
      const oldest = fullAccessSpendBySession.keys().next().value
      if (oldest === undefined) break
      fullAccessSpendBySession.delete(oldest)
    }
  }
  const run = {
    estimate: typeof estimate === 'number' && Number.isFinite(estimate) && estimate > 0
      ? estimate
      : UNKNOWN_FULL_ACCESS_ESTIMATE,
    actual: null,
    open: true,
  }
  tally.runs.push(run)
  return run
}

export function settleFullAccessSpendRun(sessionId, run, creditsConsumed) {
  if (!run) return
  if (typeof creditsConsumed === 'number' && Number.isFinite(creditsConsumed) && creditsConsumed >= 0) {
    run.actual = creditsConsumed
  }
  run.open = false
  const tally = typeof sessionId === 'string' ? fullAccessSpendBySession.get(sessionId) : undefined
  if (tally && run.actual === 0) {
    // Roll back unreached milestone marks when an uncharged failed run had optimistically bumped nextMark.
    const total = tallySpendTotal(tally)
    const minNext = (Math.floor(total / FULL_ACCESS_STEP) + 1) * FULL_ACCESS_STEP
    if (minNext < tally.nextMark) tally.nextMark = minNext
  }
}

export function consumeFullAccessMilestone(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return undefined
  const tally = fullAccessSpendBySession.get(sessionId)
  if (!tally) return undefined
  const total = tallySpendTotal(tally)
  if (total < tally.nextMark) return undefined
  tally.nextMark = (Math.floor(total / FULL_ACCESS_STEP) + 1) * FULL_ACCESS_STEP
  return Math.round(total)
}

const VALUE_TAKING_FLAGS = new Set([
  '-o', '--out', '--output', '--model', '--for', '--then', '-p', '--param',
  '--seed', '-n', '--count', '--name', '--timeout', '--profile', '--rig-type',
  '--animation', '--out-format', '--format',
])

function extractPositionalTargets(argv) {
  const targets = []
  let afterDoubleDash = false
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i]
    if (afterDoubleDash) {
      targets.push(tok)
      continue
    }
    if (tok === '--') {
      afterDoubleDash = true
      continue
    }
    if (tok.startsWith('-')) {
      const flag = tok.split('=', 1)[0]
      if (!tok.includes('=') && VALUE_TAKING_FLAGS.has(flag)) i += 1
      continue
    }
    targets.push(tok)
  }
  return targets
}

async function sniffLocalImageExtension(filePath) {
  let fh
  try {
    fh = await open(filePath, 'r')
    const buf = Buffer.alloc(12)
    const { bytesRead } = await fh.read(buf, 0, 12, 0)
    if (bytesRead >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
      return 'webp'
    }
    if (bytesRead >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
      return 'png'
    }
    if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'jpg'
    }
  } catch {} finally {
    await fh?.close().catch(() => {})
  }
  return null
}

async function resolveInputImageForJob(workspaceRoot, argv, { dshHome, writable = false } = {}) {
  if (!['make', 'generate'].includes(argv[0]) || typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot)) {
    return undefined
  }
  const candidates = extractPositionalTargets(argv).filter(item => (
    typeof item === 'string'
    && item.trim().length > 0
    && !isTaskId(item)
    && !/^[a-z]{2,}[\w+.-]*:/i.test(item)
    && !/\.(?:glb|fbx|obj|stl|usdz|3mf|json|jsonl|ya?ml)$/i.test(item)
  ))
  if (candidates.length === 0) return undefined
  try {
    const canonicalRoot = await realpath(workspaceRoot)
    const canonicalAttachRoot = (writable && typeof dshHome === 'string' && isAbsolute(dshHome))
      ? await realpath(join(dshHome, 'attachments', 'v1', 'objects')).catch(() => null)
      : null
    for (const raw of candidates) {
      const hasKnownImageExt = /\.(?:png|jpe?g|webp)$/i.test(raw)
      const looksLikePath = hasKnownImageExt
        || isAbsolute(raw)
        || /^[A-Za-z]:[\\/]/.test(raw)
        || raw.includes('/')
        || raw.includes('\\')
        || !/\s/.test(raw)
      if (!looksLikePath) continue
      const abs = isAbsolute(raw) ? resolve(raw) : resolve(canonicalRoot, raw)
      const rel = await verifyWorkspaceRegularFile(canonicalRoot, abs)
      if (rel) {
        if (/\.(?:png|jpe?g|webp)$/i.test(rel)) return rel
        if (!extname(rel) && await sniffLocalImageExtension(abs)) return rel
        continue
      }
      if (canonicalAttachRoot && isAbsolute(raw)) {
        const st = await lstat(abs).catch(() => null)
        if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 20 * 1024 * 1024) continue
        const realAbs = await realpath(abs).catch(() => null)
        if (!realAbs) continue
        const relAttach = relative(canonicalAttachRoot, realAbs).replace(/\\/g, '/')
        if (!/^[0-9a-f]{2}\/[0-9a-f]{64}$/i.test(relAttach)) continue
        const sniffedExt = await sniffLocalImageExtension(realAbs)
        if (!sniffedExt) continue
        const inputsDir = await ensureSafeWorkspaceSubdir(canonicalRoot, 'tripo-out', '.inputs')
        if (!inputsDir) continue
        const leafName = `${relAttach.slice(3, 19).toLowerCase()}.${sniffedExt}`
        const stagedAbs = join(inputsDir, leafName)
        const stagedRel = `tripo-out/.inputs/${leafName}`
        const existingStaged = await lstat(stagedAbs).catch(() => null)
        if (existingStaged && !existingStaged.isSymbolicLink() && existingStaged.isFile() && existingStaged.size === st.size
          && await verifyWorkspaceRegularFile(canonicalRoot, stagedAbs) === stagedRel) {
          return stagedRel
        }
        if (await copyRegularFileSafely(canonicalRoot, realAbs, stagedAbs)) {
          return stagedRel
        }
      }
    }
  } catch {}
  return undefined
}

function deriveDefaultJobTitle(argv, explicitTitle) {
  if (typeof explicitTitle === 'string' && explicitTitle.trim()) {
    const clean = explicitTitle.replace(/\s+/g, ' ').trim()
    return clean.length > 72 ? `${clean.slice(0, 69)}...` : clean
  }
  const positionals = extractPositionalTargets(argv)
  const meaningful = positionals.find(tok => !isTaskId(tok) && !['text-to-model', 'image-to-model', 'multiview-to-model', 'texture', 'rig', 'retarget', 'decimate', 'convert'].includes(tok))
  if (meaningful) {
    const clean = meaningful.replace(/\s+/g, ' ').trim()
    const isPathLike = isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean) || /\.(?:png|jpe?g|webp|glb|fbx|obj|stl)$/i.test(clean)
    const base = isPathLike ? basename(clean.replace(/\\/g, '/')) : clean
    if (base) return base.length > 72 ? `${base.slice(0, 69)}...` : base
  }
  return undefined
}

function summarizeDryRunChainSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return []
  const firstRaw = String(steps[0]?.endpoint ?? steps[0]?.task_type ?? steps[0]?.name ?? steps[0]?.step ?? '').trim()
  const isFirstGeneration = /^\/v3\/generation\//.test(firstRaw)
    || /^(?:text|image|multiview)[-_]to[-_](?:model|image|multiview|splat)$/i.test(firstRaw)
  const startIndex = isFirstGeneration ? 1 : 0
  const labels = []
  for (const step of steps.slice(startIndex)) {
    const raw = String(step?.name ?? step?.step ?? step?.operation ?? step?.endpoint ?? '').trim()
    if (!raw) continue
    if (/^(?:import|rig[-_]?check|prerigcheck)$/i.test(raw) || /\/(?:models\/import|animations\/(?:rig-check|prerigcheck))$/i.test(raw)) {
      continue
    }
    const clean = raw.includes('/') ? raw.split('/').filter(Boolean).at(-1) : raw
    labels.push(clean)
  }
  return labels
}

function estimateOfflineAnimCredits(argv) {
  if (argv[0] !== 'anim') return undefined
  if (argv[1] === 'rig') return 25
  if (argv[1] === 'retarget') {
    const dd = argv.indexOf('--')
    const optZone = dd >= 0 ? argv.slice(0, dd) : argv
    let count = 0
    for (let i = 2; i < optZone.length; i++) {
      if (optZone[i] === '--animation') {
        let j = i + 1
        while (j < optZone.length && !optZone[j].startsWith('-')) {
          count += 1
          j += 1
        }
        i = j - 1
      } else if (optZone[i].startsWith('--animation=')) {
        count += 1
      }
    }
    return Math.max(1, count) * 10
  }
  return undefined
}

async function ensureSafeWorkspaceSubdir(canonicalRoot, ...segments) {
  let current = canonicalRoot
  for (const seg of segments) {
    if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      return null
    }
    const next = join(current, seg)
    const existing = await lstat(next).catch(() => null)
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) return null
    } else {
      await mkdir(next).catch(err => {
        if (err?.code !== 'EEXIST') throw err
      })
      const created = await lstat(next).catch(() => null)
      if (!created || created.isSymbolicLink() || !created.isDirectory()) return null
    }
    const canonicalNext = await realpath(next).catch(() => null)
    if (!canonicalNext) return null
    const relToRoot = relative(canonicalRoot, canonicalNext)
    if (!relToRoot || relToRoot.startsWith('..') || isAbsolute(relToRoot)) return null
    current = canonicalNext
  }
  return current
}

async function copyRegularFileSafely(canonicalRoot, srcAbs, destAbs) {
  if (destAbs === srcAbs) return true
  const existing = await lstat(destAbs).catch(() => null)
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) return false
    await unlink(destAbs)
  }
  await copyFile(srcAbs, destAbs, fsConstants.COPYFILE_EXCL)
  return Boolean(await verifyWorkspaceRegularFile(canonicalRoot, destAbs))
}

async function resolveWorkspaceGlbPath(workspaceRoot, taskId, candidates) {
  if (!isTaskId(taskId) || typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot)) return undefined
  let canonicalRoot
  try {
    canonicalRoot = await realpath(workspaceRoot)
  } catch {
    return undefined
  }
  const id8 = taskId.slice(0, 8).toLowerCase()
  const mid8 = taskId.replace(/-/g, '').slice(8, 16).toLowerCase()
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim() || !/\.(?:glb|fbx|obj|stl)$/i.test(raw)) continue
    try {
      const candidate = isAbsolute(raw) ? resolve(raw) : resolve(canonicalRoot, raw)
      const rel = await verifyWorkspaceRegularFile(canonicalRoot, candidate)
      if (!rel) continue
      if (isTaskModelPath(rel, taskId)) return rel
      if (isSafeWorkspaceModelPath(rel)) {
        const verifiedAbs = join(canonicalRoot, ...rel.split('/'))
        const metaPath = join(dirname(verifiedAbs), 'task.json')
        if (!await verifyWorkspaceRegularFile(canonicalRoot, metaPath)) continue
        const meta = JSON.parse(await readFile(metaPath, 'utf8'))
        if (typeof meta?.task_id !== 'string' || meta.task_id.toLowerCase() !== taskId.toLowerCase()) continue

        const rawDir = basename(dirname(verifiedAbs))
        const strippedDir = rawDir.toLowerCase().endsWith(`-${id8}`)
          ? rawDir.slice(0, -(id8.length + 1))
          : rawDir
        const cleanSlug = strippedDir.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'model'
        const file = basename(verifiedAbs)

        let chosenLeaf = null
        let bridgedDir = null
        for (const leaf of [`${cleanSlug}-${id8}`, `${cleanSlug}-${mid8}-${id8}`]) {
          if (!isTaskModelPath(`tripo-out/${leaf}/${file}`, taskId)) continue
          const safeDir = await ensureSafeWorkspaceSubdir(canonicalRoot, 'tripo-out', leaf)
          if (!safeDir) break
          const targetMetaPath = join(safeDir, 'task.json')
          let claimed = false
          try {
            await copyFile(metaPath, targetMetaPath, fsConstants.COPYFILE_EXCL)
            claimed = Boolean(await verifyWorkspaceRegularFile(canonicalRoot, targetMetaPath))
          } catch (err) {
            if (err?.code !== 'EEXIST') continue
            const targetMetaStat = await lstat(targetMetaPath).catch(() => null)
            if (!targetMetaStat || targetMetaStat.isSymbolicLink() || !targetMetaStat.isFile()) continue
            let existingMeta = null
            try {
              existingMeta = JSON.parse(await readFile(targetMetaPath, 'utf8'))
            } catch {}
            if (typeof existingMeta?.task_id === 'string' && existingMeta.task_id.toLowerCase() === taskId.toLowerCase()) {
              claimed = true
            }
          }
          if (!claimed) continue
          chosenLeaf = leaf
          bridgedDir = safeDir
          break
        }
        if (!chosenLeaf || !bridgedDir) continue

        const bridgedRel = `tripo-out/${chosenLeaf}/${file}`
        const bridgedAbs = join(bridgedDir, file)
        if (!await copyRegularFileSafely(canonicalRoot, verifiedAbs, bridgedAbs)) continue

        // Also bridge sibling preview image (preview.webp / preview.png / rendered_image.webp) so cards & studio display the rendered thumbnail
        for (const previewName of ['preview.webp', 'preview.png', 'preview.jpg', 'rendered_image.webp']) {
          const siblingPreview = join(dirname(verifiedAbs), previewName)
          if (await verifyWorkspaceRegularFile(canonicalRoot, siblingPreview)) {
            const bridgedPreview = join(bridgedDir, previewName)
            await copyRegularFileSafely(canonicalRoot, siblingPreview, bridgedPreview).catch(() => {})
            break
          }
        }
        if (await verifyWorkspaceRegularFile(canonicalRoot, bridgedAbs) !== bridgedRel) continue
        return bridgedRel
      }
    } catch {}
  }
  return undefined
}

async function resolveWorkspacePreviewImagePath(workspaceRoot, taskId, modelPath, candidates) {
  if (!isTaskId(taskId) || typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot)) return undefined
  let canonicalRoot
  try {
    canonicalRoot = await realpath(workspaceRoot)
  } catch {
    return undefined
  }
  const allCandidates = [...candidates]
  if (typeof modelPath === 'string' && modelPath.includes('/')) {
    allCandidates.push(
      `${dirname(modelPath)}/preview.webp`,
      `${dirname(modelPath)}/preview.png`,
      `${dirname(modelPath)}/preview.jpg`,
      `${dirname(modelPath)}/rendered_image.webp`,
    )
  }
  for (const raw of allCandidates) {
    if (typeof raw !== 'string' || !raw.trim() || !/\.(?:png|jpe?g|webp)$/i.test(raw)) continue
    try {
      const candidate = isAbsolute(raw) ? resolve(raw) : resolve(canonicalRoot, raw)
      const rel = await verifyWorkspaceRegularFile(canonicalRoot, candidate)
      if (rel && isTaskPreviewImagePath(rel, taskId)) return rel
    } catch {}
  }
  return undefined
}

function qualifyOutputFiles(files, outputDir) {
  if (!Array.isArray(files)) return []
  const dir = typeof outputDir === 'string' && outputDir.trim() ? outputDir.trim() : ''
  return files
    .filter(entry => typeof entry === 'string' && entry.trim())
    .map(entry => (dir && !entry.includes('/') && !entry.includes('\\') ? join(dir, entry) : entry))
}

async function extractCompletedTaskReceipts(workspaceRoot, region, profile, data) {
  if (!data || typeof data !== 'object' || !taskRegions.includes(region)) return []
  const out = []
  const seen = new Set()
  const add = async (taskId, status, glbCandidates, previewCandidates = []) => {
    if (!isTaskId(taskId)) return
    const key = taskId.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    const normStatus = taskStatuses.includes(status) ? status : 'queued'
    const modelPath = normStatus === 'success' ? await resolveWorkspaceGlbPath(workspaceRoot, taskId, glbCandidates) : undefined
    const previewPath = normStatus === 'success'
      ? await resolveWorkspacePreviewImagePath(workspaceRoot, taskId, modelPath, previewCandidates)
      : undefined
    out.push({
      taskId,
      region,
      ...(profile ? { profile } : {}),
      status: normStatus,
      ...(modelPath ? { modelPath } : {}),
      ...(previewPath ? { previewPath } : {}),
    })
  }
  if (isTaskId(data.source_task_id) && data.source_model_file) {
    await add(data.source_task_id, 'success', [data.source_model_file], [data.source_preview])
  }
  const primaryFiles = qualifyOutputFiles(data.files, data.output_dir)
  const primaryId = collectSubmittedTaskId(data)
  if (primaryId) {
    await add(primaryId, data.status, [
      data.model_file,
      data.modelPath,
      ...primaryFiles,
    ], [
      data.preview,
      ...primaryFiles,
    ])
  }
  for (const list of [data.results, data.candidates]) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const itemFiles = qualifyOutputFiles(item?.files, item?.output_dir ?? data.output_dir)
      await add(item?.task_id, item?.status ?? data.status, [
        item?.model_file,
        ...itemFiles,
      ], [
        item?.preview,
        ...itemFiles,
      ])
    }
  }
  return out
}

function mergeCliDataWithReceipts(data, receipts, extraMeta = {}) {
  const normalized = normalizeCliData(data)
  if (receipts.length === 1) {
    const [primary] = receipts
    return {
      ...normalized,
      ...extraMeta,
      taskId: primary.taskId,
      region: primary.region,
      status: primary.status,
      ...(primary.modelPath ? { modelPath: primary.modelPath } : {}),
      ...(primary.previewPath ? { previewPath: primary.previewPath } : {}),
      ...(primary.profile ? { profile: primary.profile } : {}),
    }
  }
  return receipts.length > 1
    ? { ...normalized, ...extraMeta, receipts }
    : { ...normalized, ...extraMeta }
}

async function requestPaidPassthroughApproval(ctx, exec, { display, estimate, estimateFromCliDryRun = false, extraChainSteps = [], model, region, balance, sandboxMode }) {
  const approvalService = optionalService(ctx, 'approval')
  const userQuestions = optionalService(ctx, 'userQuestions')
  const lines = [`Run ${display}.`]
  const zhLines = [`${zhApproval.operation}: ${display}`]
  if (model) {
    lines.push(`Model: ${model}.`)
    zhLines.push(`${zhApproval.model}: ${model}`)
  }
  const chainPlus = extraChainSteps.length > 0
    ? ` + ${extraChainSteps.length} chained post-processing step(s) (${extraChainSteps.join(' -> ')}; standard Tripo API pricing applies)`
    : ''
  const zhChain = extraChainSteps.length > 0 ? ` + ${extraChainSteps.length} (${extraChainSteps.join(' -> ')})` : ''
  if (typeof estimate === 'number' && Number.isFinite(estimate)) {
    if (extraChainSteps.length > 0 && !estimateFromCliDryRun) {
      lines.push(`Estimated ~${estimate} credits (includes chained step(s): ${extraChainSteps.join(' -> ')}; standard Tripo API pricing applies).`)
    } else {
      lines.push(`Estimated ~${estimate} credits${chainPlus}.`)
    }
    zhLines.push(`${zhApproval.estimate}: ~${estimate}${zhChain} ${zhApproval.credits}`)
  } else {
    lines.push(`List-price estimate not computed offline${chainPlus}; standard Tripo API pricing applies.`)
    zhLines.push(`${zhApproval.estimate}: ~${zhChain || 'API'} ${zhApproval.credits}`)
  }
  if (region && typeof balance === 'number' && Number.isFinite(balance)) {
    lines.push(`Account (${region}) balance: ${balance} credits.`)
    zhLines.push(`${zhApproval.account}: ${region} (${balance})`)
  }
  const summary = lines.join(' ')
  const zhSummary = zhLines.join(' | ')

  if (sandboxMode !== 'danger-full-access' && approvalService && typeof approvalService.request === 'function') {
    const res = await approvalService.request({
      agent: exec?.agent,
      toolName: 'tripo',
      callId: exec?.callId,
      reason: summary,
      displayReason: { en: summary, zh: zhSummary },
      signal: exec?.signal,
    })
    return interpretHostApproval(res)
  }

  if (userQuestions && typeof userQuestions.ask === 'function') {
    const approveLabel = 'Submit Tripo task'
    const cancelLabel = 'Cancel'
    try {
      const answer = await userQuestions.ask({
        agent: exec?.agent,
        signal: exec?.signal,
        questions: [{
          id: 'tripo-passthrough-approve',
          question: zhApproval.question,
          detail: lines.join('\n\n'),
          options: [{ label: approveLabel }, { label: cancelLabel }],
          intent: { kind: 'approval', approve: approveLabel, reject: cancelLabel },
        }],
      })
      const choice = answer?.answers?.[0]
      return answer?.answers?.length === 1 && choice?.custom === undefined
        && choice?.selected?.length === 1 && choice.selected[0] === approveLabel
    } catch (err) {
      if (err instanceof Error && err.name === 'UserQuestionError' && err.code === 'ASK_CANCELLED') return false
      throw err
    }
  }
  throw new Error(`Native approval is unavailable in this session; ${display} did not run (0 credits spent).`)
}

function collectSubmittedTaskId(data) {
  if (!data || typeof data !== 'object') return undefined
  if (isTaskId(data.task_id)) return data.task_id
  if (isTaskId(data.submitted?.task_id)) return data.submitted.task_id
  if (Array.isArray(data.steps)) {
    const found = data.steps.find(step => isTaskId(step?.task_id))
    if (found) return found.task_id
  }
  return undefined
}

function truncateResultText(data) {
  const raw = JSON.stringify(data ?? {})
  return raw.length > RESULT_TEXT_MAX ? `${raw.slice(0, RESULT_TEXT_MAX)}... (truncated)` : raw
}

function normalizeCliData(data) {
  if (Array.isArray(data)) return { items: data, count: data.length }
  if (data !== null && typeof data === 'object') return data
  return data === undefined ? {} : { value: data }
}

export function registerTripoPassthrough(ctx) {
  ctx.tools.register({
    name: 'tripo',
    description:
      'Run the bundled Tripo CLI directly in the session workspace (pass arguments after `tripo`, for example ' +
      '["models"], ["balance"], ["make", "--dry-run", "--model", "tripo-p2", "-p", "pbr=false", "a wooden chair"], ' +
      '["make", "concept.png", "--model", "tripo-p2", "-p", "pbr=false", "--then", "convert:fbx"], or ["task", "watch", "<task-id>"]). ' +
      'Read-only and `--dry-run` commands spend 0 credits and return immediately. Paid commands run a parallel preflight, ' +
      'show estimated credits + balance in a native approval prompt (or run at once with cumulative 100-credit notices when the ' +
      'chat is set to Full access), and execute non-blockingly as a background `ctx.jobs` task streaming live progress to the ' +
      'chat card and right-sidebar Tripo 3D studio so you receive a completion notice without polling. Use `tripo_sign_in` if not signed in.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['args'],
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_ARGS,
          description: 'CLI arguments after `tripo`, one token per item.',
        },
        profile: { type: 'string', description: 'Optional named CLI profile; omit for the active session credentials.' },
        estimatedCredits: { type: 'number', description: 'Optional positive credit estimate from an earlier `--dry-run` or official price list.' },
        title: { type: 'string', description: 'Short label for background job tracking when submitting a task.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{
        type: 'text',
        text: value?.status === 'started' && value?.jobId
          ? JSON.stringify({
              ...value,
              notice: `${value.command} is running as background job ${value.jobId}. A completion notice arrives automatically when finished; do not poll or resubmit.`,
            })
          : truncateResultText(value),
      }],
    },
    async execute(rawInput, exec) {
      return executeTripoCommand(ctx, rawInput, exec)
    },
  })
}

export async function executeTripoCommand(ctx, rawInput, exec) {
  const { args, estimatedCredits } = rawInput ?? {}
  const profile = normalizeOptionalProfile(rawInput?.profile)
  const title = normalizeOptionalProfile(rawInput?.title)
  if (profile !== undefined && !isTaskProfile(profile)) throw new Error('Invalid Tripo CLI profile name.')
  const { argv, extractedProfile } = prepareTripoArgs(args)
  const activeProfile = profile ?? extractedProfile
  const kind = classifyTripoArgs(argv)
  const query = createTripoQuery(ctx, exec)
  const display = formatTripoDisplay(argv)

  // 0. Studio mesh preview command (`tripo view <workspace-file.glb|fbx|obj|stl>`): 0 credits, opens in Right-Sidebar Tripo 3D Studio.
  if (argv[0] === 'view') {
    const targetRaw = extractPositionalTargets(argv)[0]
    if (typeof targetRaw !== 'string' || !targetRaw.trim()) {
      throw new Error('Pass a workspace model file path (.glb, .fbx, .obj, or .stl) to `tripo` ["view", "<file>"].')
    }
    const canonicalRoot = await realpath(query.root)
    const abs = isAbsolute(targetRaw) ? resolve(targetRaw) : resolve(canonicalRoot, targetRaw)
    const rel = await verifyWorkspaceRegularFile(canonicalRoot, abs)
    const ext = extname(rel ?? '').replace(/^\./, '').toLowerCase()
    if (!rel || !isSafeWorkspaceModelPath(rel) || !previewModelExtensions.includes(ext)) {
      throw new Error(`Model file "${targetRaw}" must be an existing regular .glb, .fbx, .obj, or .stl file inside this workspace.`)
    }
    recordSessionPreviewOpen(query.session?.id, rel)
    return {
      status: 'opened',
      previewFile: rel,
      format: ext.toUpperCase(),
    }
  }

  let accountInfo
  const ensureAccountInfo = async () => {
    if (accountInfo && taskRegions.includes(accountInfo.region)) return accountInfo
    const whoami = await runTripo(ctx, query, ['whoami'], activeProfile, true, { extraEnv: FAST_PREFLIGHT_WHOAMI_ENV }).catch(() => null)
    if (whoami?.result?.exitCode === 0 && taskRegions.includes(whoami.data?.region)) {
      accountInfo = whoami.data
    }
    return accountInfo
  }
  const resolvedReceiptProfile = (info) => (
    info && taskRegions.includes(info.region)
      ? resolveTripoProfile(info, info.region, activeProfile)?.profile
      : activeProfile
  )
  const recordTaskState = async (taskId, status = 'queued', modelPath, progress, activeJobId, previewPath) => {
    if (!taskId) return
    const info = await ensureAccountInfo()
    if (info && taskRegions.includes(info.region)) {
      const receiptProfile = resolvedReceiptProfile(info)
      await recordSubmittedTask(query, {
        taskId,
        region: info.region,
        ...(receiptProfile ? { profile: receiptProfile } : {}),
        ...(typeof activeJobId === 'string' && activeJobId ? { jobId: activeJobId } : {}),
        ...(typeof exec?.callId === 'string' && exec.callId ? { callId: exec.callId } : {}),
        status,
        ...(typeof progress === 'number' && Number.isFinite(progress) ? { progress: Math.max(0, Math.min(100, Math.round(progress))) } : {}),
        ...(modelPath ? { modelPath } : {}),
        ...(previewPath ? { previewPath } : {}),
      }, { marker: info.key, base: info.api_base_url })
    }
  }
  const recordIfSubmitted = async (data, activeJobId) => {
    if (!data || typeof data !== 'object') return []
    if (!collectSubmittedTaskId(data) && !isTaskId(data.source_task_id) && !Array.isArray(data.results) && !Array.isArray(data.candidates)) {
      return []
    }
    const info = await ensureAccountInfo()
    if (!info || !taskRegions.includes(info.region)) return []
    const receiptProfile = resolvedReceiptProfile(info)
    const receipts = await extractCompletedTaskReceipts(query.root, info.region, receiptProfile, data)
    for (const r of receipts) {
      await recordTaskState(r.taskId, r.status, r.modelPath, r.status === 'success' ? 100 : undefined, activeJobId, r.previewPath)
    }
    return receipts
  }

  // 1. Read-only and --dry-run commands: immediate safe execution, 0 credits spent.
  if (!kind.paid && !kind.long) {
    const { result, data } = await runTripo(ctx, query, argv, activeProfile, true)
    if (kind.dryRun && data?.dry_run === true) {
      return normalizeCliData(data)
    }
    if (result.exitCode !== 0) {
      throw new Error(extractCliError(data, `The Tripo CLI exited ${result.exitCode} for "${display}".`, result?.stderr?.text))
    }
    if (argv[0] === 'task' && argv.includes('--download') && collectSubmittedTaskId(data)) {
      const receipts = await recordIfSubmitted(data)
      return mergeCliDataWithReceipts(data, receipts)
    }
    return normalizeCliData(data)
  }

  // 2. Paid commands: parallel preflight dry-run + live whoami + fail-closed approval (or Full access direct run).
  let resolvedEstimate = typeof estimatedCredits === 'number' && Number.isFinite(estimatedCredits) && estimatedCredits > 0
    ? estimatedCredits
    : estimateOfflineAnimCredits(argv)
  let estimateFromCliDryRun = false
  let resolvedModel
  let extraChainSteps = []
  let fullAccess = false
  let fullAccessRun = null
  if (kind.paid) {
    if (!exec.agent || exec.agent.session?.header?.origin === 'subagent') {
      throw new Error('Paid Tripo commands require user approval in the main DSH conversation (0 credits spent).')
    }
    const supportsDryRun = argv[0] === 'make' || (argv[0] === 'model' && argv[1] === 'texture')
    const dryIdx = argv.indexOf('--')
    const dryArgs = supportsDryRun
      ? (dryIdx >= 0
          ? [...argv.slice(0, dryIdx), '--dry-run', '--yes', '--quiet', '--no-open', ...argv.slice(dryIdx)]
          : [...argv, '--dry-run', '--yes', '--quiet', '--no-open'])
      : null

    // Run live account verification and offline dry-run planning concurrently to cut preflight latency in half.
    const [whoami, dry] = await Promise.all([
      runTripo(ctx, query, ['whoami'], activeProfile, true, { extraEnv: FAST_PREFLIGHT_WHOAMI_ENV }),
      dryArgs ? runTripo(ctx, query, dryArgs, activeProfile, true) : Promise.resolve(null),
    ])

    if (whoami.result.exitCode !== 0 || !taskRegions.includes(whoami.data?.region)) {
      if (whoami.result.exitCode === 3 || whoami.data?.exit_code === 3) {
        throw new Error('No active Tripo credentials found. Call tripo_sign_in first to sign in via browser (0 credits spent).')
      }
      throw new Error(extractCliError(
        whoami.data,
        'Could not verify active Tripo account (0 credits spent).',
        whoami.result?.stderr?.text,
      ))
    }
    accountInfo = whoami.data

    let machineVerifiedFreeOnly = false
    if (dry) {
      if (dry.result.exitCode !== 0 || dry.data?.valid === false) {
        throw new Error(extractCliError(dry.data, `Tripo CLI preflight rejected "${display}" (0 credits spent).`, dry.result?.stderr?.text))
      }
      if (typeof dry.data?.generation_credits_estimate === 'number') {
        resolvedEstimate = dry.data.generation_credits_estimate
        estimateFromCliDryRun = true
      }
      resolvedModel = dry.data?.model ?? dry.data?.steps?.[0]?.payload?.model
      extraChainSteps = summarizeDryRunChainSteps(dry.data?.steps)
      const steps = dry.data?.steps
      machineVerifiedFreeOnly = Array.isArray(steps) && steps.length > 0 && steps.every(s => (
        /^\/v3\/(?:models\/import|animations\/(?:rig-check|prerigcheck))$/.test(String(s?.endpoint ?? ''))
      ))
    }

    if (typeof resolvedEstimate === 'number' && Number.isFinite(accountInfo.balance) && accountInfo.balance < resolvedEstimate) {
      throw new Error(`Insufficient Tripo credits: estimated ${resolvedEstimate}, balance ${accountInfo.balance} (0 credits spent). Top up at ${topUpUrlForRegion(accountInfo.region)} and retry.`)
    }

    if (machineVerifiedFreeOnly) {
      kind.paid = false
    } else if (isExplicitFullAccessPreset(ctx, exec)) {
      fullAccess = true
      fullAccessRun = startFullAccessSpendRun(query.session?.id, resolvedEstimate)
    } else {
      const approved = await requestPaidPassthroughApproval(ctx, exec, {
        display,
        estimate: resolvedEstimate,
        estimateFromCliDryRun,
        extraChainSteps,
        model: resolvedModel,
        region: accountInfo.region,
        balance: accountInfo.balance,
        sandboxMode: query.policy?.mode,
      })
      if (!approved) {
        return { status: 'cancelled', command: display, error: 'The user declined this paid Tripo command (0 credits spent).' }
      }
    }
  }

  const effectiveTitle = deriveDefaultJobTitle(argv, title)
  const inputImage = await resolveInputImageForJob(query.root, argv, {
    dshHome: query.dshEnv?.DSH_HOME,
    writable: kind.paid && query.policy?.mode !== 'read-only',
  })
  const execArgv = kind.paid ? ['--yes', '--no-open', ...argv] : argv

  // 3. Background execution via ctx.jobs when long-running and supported by the host.
  const sessionId = query.session?.id
  if (kind.long) {
    clearSessionPreviewOpen(sessionId)
    if (!accountInfo) await ensureAccountInfo()
    const jobId = await startTripoCliJob(ctx, query, {
      argv: execArgv,
      display,
      profile: activeProfile,
      recordedProfile: resolvedReceiptProfile(accountInfo),
      region: accountInfo?.region,
      label: effectiveTitle,
      model: resolvedModel,
      inputImage,
      estimatedCredits: resolvedEstimate,
      fullAccess,
      callId: exec?.callId,
      rootCallId: exec?.rootCallId,
      streamPollMs: rawInput?.streamPollMs,
      onTaskObserved: (taskId, progress, observedJobId) => recordTaskState(taskId, 'running', undefined, progress, observedJobId),
      onCompleted: (data, completedJobId) => recordIfSubmitted(data, completedJobId),
      onSettled: ({ ok, creditsConsumed }) => {
        if (!fullAccessRun) return undefined
        settleFullAccessSpendRun(sessionId, fullAccessRun, ok ? creditsConsumed : 0)
        if (!ok) return undefined
        const extraMilestone = consumeFullAccessMilestone(sessionId)
        return extraMilestone !== undefined ? { fullAccessSpent: extraMilestone } : undefined
      },
    })
    if (jobId) {
      const fullAccessSpent = fullAccess ? consumeFullAccessMilestone(sessionId) : undefined
      if (fullAccessSpent !== undefined) setLiveJobFullAccessSpent(sessionId, jobId, fullAccessSpent)
      return {
        status: 'started',
        command: display,
        jobId,
        ...(effectiveTitle ? { title: effectiveTitle } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(inputImage ? { inputImage } : {}),
        ...(kind.paid ? {
          paid: true,
          ...(resolvedEstimate !== undefined ? { estimatedCredits: resolvedEstimate } : {}),
          ...(extraChainSteps.length > 0 ? { chainedPaidSteps: extraChainSteps } : {}),
          ...(fullAccess ? {
            fullAccess: true,
            ...(fullAccessSpent !== undefined ? { fullAccessSpent } : {}),
          } : {}),
        } : {}),
      }
    }
  }

  // 4. Foreground fallback (when --no-wait is set or ctx.jobs is not composed).
  const runQuery = kind.long ? { ...query, timeoutMs: longCommandTimeoutMs } : query
  let result
  let data
  try {
    ({ result, data } = await runTripo(ctx, runQuery, execArgv, activeProfile, true))
  } catch (err) {
    if (fullAccessRun) settleFullAccessSpendRun(sessionId, fullAccessRun, 0)
    throw err
  }
  if (result.exitCode !== 0) {
    if (fullAccessRun) settleFullAccessSpendRun(sessionId, fullAccessRun, 0)
    throw new Error(extractCliError(data, `The Tripo CLI exited ${result.exitCode} for "${display}".`, result?.stderr?.text))
  }
  if (fullAccessRun) {
    const actualCredits = typeof data?.credits_consumed === 'number' && Number.isFinite(data.credits_consumed)
      ? data.credits_consumed
      : undefined
    settleFullAccessSpendRun(sessionId, fullAccessRun, actualCredits)
  }
  const fullAccessSpent = fullAccess ? consumeFullAccessMilestone(sessionId) : undefined
  const fullAccessMeta = fullAccess
    ? { fullAccess: true, ...(fullAccessSpent !== undefined ? { fullAccessSpent } : {}) }
    : {}
  const receipts = await recordIfSubmitted(data)
  return mergeCliDataWithReceipts(data, receipts, fullAccessMeta)
}

export function registerTripoInspect(ctx) {
  ctx.effect(() => ctx.cordisInspect.register({
    manifest: {
      id: 'Tripo',
      description: 'Public Cordis service contract for `ctx.tripo` (3D generation dry-run planning, dynamic model catalog, account & balance lookup, workspace task download, and host device sign-in).',
      methods: [{
        name: 'describeService',
        description: 'Return the exact `ctx.tripo` service key, Cordis injection pattern, and all 7 callable method signatures for Creator Mode plugin composition.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { description: 'Service contract and method signatures for `ctx.tripo`.' },
      }],
    },
    async query(method) {
      if (method !== 'describeService') throw new Error(`unknown Tripo inspect method "${method}"`)
      return {
        serviceKey: 'tripo',
        access: {
          hardDependency: { inject: ['tripo'], expression: 'ctx.tripo' },
          optional: { expression: 'ctx.get("tripo")', requiresUndefinedCheck: true },
        },
        methods: [
          { name: 'models', signature: 'models({ exec, profile? }) => Promise<object>  (also accepts positional (exec, profile?))' },
          { name: 'account', signature: 'account({ exec, profile? }) => Promise<{ region, profile, balance, frozen }>  (also accepts positional (exec, profile?))' },
          { name: 'balance', signature: 'balance({ exec, profile? }) => Promise<{ balance, frozen }>  (also accepts positional (exec, profile?))' },
          { name: 'task', signature: 'task(taskId, { exec, region?, profile?, download? }) => Promise<object>  (also accepts positional (exec, taskId, profile?))' },
          { name: 'plan', signature: 'plan(inputOrArgs, { exec, model?, forScenario?, then?, params?, profile? }) => Promise<object>  (also accepts positional (exec, input, options?, profile?))' },
          { name: 'signIn', signature: 'signIn({ region, profile? }) => Promise<{ status, region, verification_url, user_code, expires_in }>  (also accepts positional (region, profile?))' },
          { name: 'run', signature: 'run(exec, args, { profile?, estimatedCredits?, title? }?) => Promise<object>  (also accepts ({ exec, args, ... }))' },
        ],
      }
    },
  }), 'tripo-3d: cordisInspect provider')
}
