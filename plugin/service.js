// Public Cordis host service (`ctx.provide('tripo', service)`) and the unified
// `tripo` CLI passthrough tool (with native approval + `ctx.jobs` background streaming).
import { constants as fsConstants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { startTripoCliJob } from './jobs.js'
import { recordSubmittedTask } from './resume.js'
import { signInOnHost } from './shell-env.js'
import { createTripoQuery, inspectTask, longCommandTimeoutMs, runTripo } from './task.js'
import { isTaskId, isTaskModelPath, isTaskProfile, taskRegions } from './workspace.js'

const MAX_ARGS = 128
const MAX_ARG_LEN = 4096
const RESULT_TEXT_MAX = 16_000

const BLOCKED_COMMANDS = new Set(['login', 'logout', 'use', 'config', 'update', 'mcp', 'view', 'completion'])
const PAID_ROOT_COMMANDS = new Set(['make', 'generate', 'model', 'anim', 'mesh', 'redo', 'ai', 'batch'])
const READ_ONLY_COMMANDS = new Set(['models', 'whoami', 'balance', 'usage', 'task', 'history', 'doctor', 'docs', 'help'])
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
    return { exec: first, profile: normalizeOptionalProfile(second), options: {} }
  }
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    const exec = first.exec
    if (!exec) throw new Error('Pass { exec } from your tool execute(args, exec) handler when calling ctx.tripo.')
    return { exec, profile: normalizeOptionalProfile(first.profile), options: first }
  }
  throw new Error('Pass { exec, profile? } (or positional (exec, profile?)) when calling ctx.tripo.')
}

/** Build the public Cordis service object (`ctx.provide('tripo', service)`). */
export function createTripoService(ctx) {
  const call = async (exec, args, profile) => {
    const query = createTripoQuery(ctx, exec)
    const { result, data } = await runTripo(ctx, query, args, profile, true)
    if (result.exitCode !== 0) throw new Error(`The Tripo CLI could not run: ${args[0]}`)
    return data
  }
  return {
    /** Model ids each capability accepts, read at runtime from the bundled CLI (offline). */
    models(first, second) {
      const { exec, profile } = resolveServiceCallContext(first, second)
      return call(exec, ['models'], profile)
    },
    /** Active account, region and credit balance. Never returns the raw API key. */
    account(first, second) {
      const { exec, profile } = resolveServiceCallContext(first, second)
      return call(exec, ['whoami'], profile)
    },
    /** Credit balance only. */
    balance(first, second) {
      const { exec, profile } = resolveServiceCallContext(first, second)
      return call(exec, ['balance'], profile)
    },
    /** One task's status and optional workspace GLB download, by task id. */
    task(first, second, third) {
      if (isExecContext(first)) {
        const taskId = second
        if (third && typeof third === 'object' && !Array.isArray(third)) {
          const profile = normalizeOptionalProfile(third.profile)
          if (third.download !== undefined || third.region !== undefined) {
            return inspectTask(ctx, { taskId, region: third.region, profile, download: third.download }, first)
          }
          return call(first, ['task', 'get', taskId], profile)
        }
        return call(first, ['task', 'get', taskId], normalizeOptionalProfile(third))
      }
      const taskId = first
      const opts = second && typeof second === 'object' ? second : {}
      if (!opts.exec) throw new Error('Pass { exec, region?, profile?, download? } as the second argument to ctx.tripo.task.')
      const profile = normalizeOptionalProfile(opts.profile)
      if (opts.download !== undefined || opts.region !== undefined) {
        return inspectTask(ctx, { taskId, region: opts.region, profile, download: opts.download }, opts.exec)
      }
      return call(opts.exec, ['task', 'get', taskId], profile)
    },
    /** Validate a request and report resolved model, chain steps and cost without spending credits. */
    plan(first, second, third = {}, fourth) {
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
        const cleaned = inputOrArgs[0] === 'make' ? inputOrArgs.slice(1) : inputOrArgs
        const filtered = cleaned.filter(tok => !OWNED_FLAGS.has(tok) && tok !== '--dry-run')
        return call(exec, ['make', '--dry-run', '--yes', '--quiet', '--no-open', ...filtered], profile)
      }
      const args = ['make', '--dry-run', '--yes', '--quiet', '--no-open']
      if (options.model) args.push('--model', options.model)
      if (options.forScenario) args.push('--for', options.forScenario)
      if (options.then) args.push('--then', options.then)
      if (Array.isArray(options.params)) {
        for (const param of options.params) args.push('-p', String(param))
      }
      return call(exec, [...args, '--', String(inputOrArgs ?? '')], profile)
    },
    /** Start a host-managed browser sign-in outside the shell sandbox. */
    signIn(first, second) {
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        return signInOnHost({ region: first.region, profile: first.profile })
      }
      return signInOnHost({ region: first, profile: second })
    },
    /** Execute any Tripo CLI command with preflight dry-run, native paid approval, ctx.jobs streaming, and right-sidebar Studio sync. */
    run(first, second, third = {}) {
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
    if (verb === 'view') {
      throw new Error('"view" opens a standalone local server. Use tripo_task with download: true to inspect GLB models in the DSH Tripo 3D workspace panel.')
    }
    throw new Error(`"${verb}" is not supported inside DSH tool calls.`)
  }
  if (!PAID_ROOT_COMMANDS.has(verb) && !READ_ONLY_COMMANDS.has(verb) && verb !== 'files' && verb !== 'topup') {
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

/** Classify whether a normalized Tripo CLI command spends credits (`paid`) or blocks (`long`). */
export function classifyTripoArgs(argv) {
  const verb = argv[0]
  const isHelp = verb === 'help' || argv.includes('--help') || argv.includes('-h') || argv.includes('-v') || argv.includes('--version')
  if (isHelp) return { paid: false, long: false, verb }
  const isDryRun = argv.includes('--dry-run') || argv.includes('--dry-run=true')
  if (isDryRun) return { paid: false, long: false, verb }
  if (verb === 'anim' && (argv[1] === 'rig-check' || argv[1] === 'pre-rig-check')) {
    return { paid: false, long: false, verb: `anim ${argv[1]}` }
  }
  const thenIdx = argv.indexOf('--then')
  if (verb === 'make' && thenIdx >= 0 && argv[thenIdx + 1] === 'rig-check' && argv.some(isTaskId)) {
    return { paid: false, long: false, verb: 'make rig-check' }
  }
  if (verb === 'task') {
    const sub = argv[1]
    return { paid: false, long: sub === 'watch', verb: `task ${sub ?? ''}`.trim() }
  }
  if (READ_ONLY_COMMANDS.has(verb)) {
    return { paid: false, long: false, verb }
  }
  const noWait = argv.includes('--no-wait')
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

function summarizeDryRunChainSteps(steps) {
  if (!Array.isArray(steps) || steps.length <= 1) return []
  const labels = []
  for (const step of steps.slice(1)) {
    const raw = String(step?.step ?? step?.operation ?? step?.endpoint ?? '').trim()
    if (!raw) continue
    if (/rig[-_]?check|prerigcheck/i.test(raw)) continue
    const clean = raw.includes('/') ? raw.split('/').filter(Boolean).at(-1) : raw
    labels.push(clean)
  }
  return labels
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
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim() || !/\.glb$/i.test(raw)) continue
    try {
      const abs = isAbsolute(raw) ? resolve(raw) : resolve(canonicalRoot, raw)
      if (!abs.startsWith(`${canonicalRoot}${sep}`)) continue
      const st = await lstat(abs)
      if (!st.isFile() || await realpath(abs) !== abs) continue
      const rel = relative(canonicalRoot, abs).split(sep).join('/')
      if (isTaskModelPath(rel, taskId)) return rel
      if (/^tripo-out\/[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+\.glb$/i.test(rel)) {
        try {
          const meta = JSON.parse(await readFile(join(dirname(abs), 'task.json'), 'utf8'))
          if (typeof meta?.task_id === 'string' && meta.task_id.toLowerCase() !== taskId.toLowerCase()) continue
        } catch {}
        const slug = basename(dirname(abs))
        const file = basename(abs)
        const bridgedDir = join(canonicalRoot, 'tripo-out', `${slug}-${id8}`)
        const bridgedAbs = join(bridgedDir, file)
        const bridgedRel = `tripo-out/${slug}-${id8}/${file}`
        if (!isTaskModelPath(bridgedRel, taskId)) continue
        await mkdir(bridgedDir, { recursive: true })
        if (await realpath(bridgedDir) !== bridgedDir) continue
        await unlink(bridgedAbs).catch(() => {})
        await copyFile(abs, bridgedAbs, fsConstants.COPYFILE_EXCL)
        if (await realpath(bridgedAbs) !== bridgedAbs) continue
        return bridgedRel
      }
    } catch {}
  }
  return undefined
}

async function extractCompletedTaskReceipts(workspaceRoot, region, profile, data) {
  if (!data || typeof data !== 'object' || !taskRegions.includes(region)) return []
  const out = []
  const seen = new Set()
  const add = async (taskId, status, glbCandidates) => {
    if (!isTaskId(taskId)) return
    const key = taskId.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    const normStatus = status === 'success' ? 'success' : 'queued'
    const modelPath = normStatus === 'success' ? await resolveWorkspaceGlbPath(workspaceRoot, taskId, glbCandidates) : undefined
    out.push({
      taskId,
      region,
      ...(profile ? { profile } : {}),
      status: normStatus,
      ...(modelPath ? { modelPath } : {}),
    })
  }
  if (isTaskId(data.source_task_id) && data.source_model_file) {
    await add(data.source_task_id, 'success', [data.source_model_file])
  }
  const primaryId = collectSubmittedTaskId(data)
  if (primaryId) {
    await add(primaryId, data.status, [
      data.model_file,
      data.modelPath,
      ...(Array.isArray(data.files) ? data.files : []),
    ])
  }
  if (Array.isArray(data.results)) {
    for (const item of data.results) {
      await add(item?.task_id, item?.status ?? data.status, [
        item?.model_file,
        ...(Array.isArray(item?.files) ? item.files : []),
      ])
    }
  }
  return out
}

async function requestPaidPassthroughApproval(ctx, exec, { display, estimate, estimateFromCliDryRun = false, extraChainSteps = [], model, region, balance, sandboxMode }) {
  const approvalService = optionalService(ctx, 'approval')
  const userQuestions = optionalService(ctx, 'userQuestions')
  const lines = [`Run ${display}.`]
  if (model) lines.push(`Model: ${model}.`)
  const chainPlus = extraChainSteps.length > 0
    ? ` + ${extraChainSteps.length} chained post-processing step(s) (${extraChainSteps.join(' -> ')}; standard Tripo API pricing applies)`
    : ''
  if (typeof estimate === 'number' && Number.isFinite(estimate)) {
    if (extraChainSteps.length > 0 && !estimateFromCliDryRun) {
      lines.push(`Estimated ~${estimate} credits (includes chained step(s): ${extraChainSteps.join(' -> ')}; standard Tripo API pricing applies).`)
    } else {
      lines.push(`Estimated ~${estimate} credits${chainPlus}.`)
    }
  } else {
    lines.push(`List-price estimate not computed offline${chainPlus}; standard Tripo API pricing applies.`)
  }
  if (region && typeof balance === 'number' && Number.isFinite(balance)) {
    lines.push(`Account (${region}) balance: ${balance} credits.`)
  }
  const summary = lines.join(' ')

  if (sandboxMode !== 'danger-full-access' && approvalService && typeof approvalService.request === 'function') {
    const res = await approvalService.request({
      agent: exec?.agent,
      toolName: 'tripo',
      callId: exec?.callId,
      reason: summary,
      displayReason: { en: summary },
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
          question: 'Approve paid Tripo CLI command?',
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

/**
 * Unified `tripo` CLI passthrough tool:
 * - Read-only and `--dry-run` commands execute immediately via the safe base64 argv relay.
 * - Paid commands preflight with `--dry-run` when supported, verify live balance, require
 *   one-click native user approval, and stream in the background through `ctx.jobs`.
 */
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
      '["models"], ["balance"], ["make", "--dry-run", "a wooden chair"], ["make", "concept.png", "--then", "convert:fbx"], ' +
      'or ["task", "watch", "<task-id>"]). Read-only and `--dry-run` commands spend 0 credits and return immediately. ' +
      'Paid commands verify the active account, show estimated credits + balance in a native approval prompt, and run ' +
      'as a background `ctx.jobs` task so you receive a completion notice without polling. Use `tripo_sign_in` if not signed in.',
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
        estimatedCredits: { type: 'number', description: 'Optional credit estimate from an earlier `--dry-run` or price list.' },
        title: { type: 'string', description: 'Short label for background job tracking when submitting a task.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{
        type: 'text',
        text: value?.status === 'started' && value?.jobId
          ? `${value.command} is running as background job ${value.jobId}. A completion notice arrives automatically when finished; do not poll or resubmit.`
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
      const profile = rawInput?.profile === '' || rawInput?.profile === null ? undefined : rawInput?.profile
      const title = rawInput?.title === '' || rawInput?.title === null ? undefined : rawInput?.title
      if (profile !== undefined && !isTaskProfile(profile)) throw new Error('Invalid Tripo CLI profile name.')
      const { argv, extractedProfile } = prepareTripoArgs(args)
      const activeProfile = profile ?? extractedProfile
      const kind = classifyTripoArgs(argv)
      const query = createTripoQuery(ctx, exec)
      const display = formatTripoDisplay(argv)

      // 1. Read-only and --dry-run commands: immediate safe execution, 0 credits spent.
      if (!kind.paid && !kind.long) {
        const { result, data } = await runTripo(ctx, query, argv, activeProfile, true)
        if (result.exitCode !== 0) {
          const msg = data?.error?.message || `The Tripo CLI exited ${result.exitCode} for "${display}".`
          throw new Error(msg)
        }
        if (argv[0] === 'task' && argv.includes('--download') && collectSubmittedTaskId(data)) {
          const whoami = await runTripo(ctx, query, ['whoami'], activeProfile, true).catch(() => null)
          if (whoami?.result?.exitCode === 0 && taskRegions.includes(whoami.data?.region)) {
            const receipts = await extractCompletedTaskReceipts(query.root, whoami.data.region, activeProfile, data)
            for (const r of receipts) {
              await recordSubmittedTask(query, r, { marker: whoami.data.key, base: whoami.data.api_base_url })
            }
          }
        }
        return normalizeCliData(data)
      }

      // 2. Paid commands: preflight dry-run (when supported) + live whoami + fail-closed approval.
      let resolvedEstimate = typeof estimatedCredits === 'number' && Number.isFinite(estimatedCredits) && estimatedCredits >= 0
        ? estimatedCredits
        : undefined
      let estimateFromCliDryRun = false
      let resolvedModel
      let extraChainSteps = []
      let accountInfo
      if (kind.paid) {
        if (!exec.agent || exec.agent.session?.header?.origin === 'subagent') {
          throw new Error('Paid Tripo commands require user approval in the main DSH conversation (0 credits spent).')
        }
        const whoami = await runTripo(ctx, query, ['whoami'], activeProfile, true)
        if (whoami.result.exitCode !== 0 || !taskRegions.includes(whoami.data?.region)) {
          throw new Error('No active Tripo credentials found. Call tripo_sign_in first to sign in via browser (0 credits spent).')
        }
        accountInfo = whoami.data

        const supportsDryRun = argv[0] === 'make'
          || (argv[0] === 'model' && argv[1] === 'texture')
          || (argv[0] === 'anim' && (argv[1] === 'rig' || argv[1] === 'retarget'))
        if (supportsDryRun) {
          const dryIdx = argv.indexOf('--')
          const dryArgs = dryIdx >= 0
            ? [...argv.slice(0, dryIdx), '--dry-run', '--yes', '--quiet', '--no-open', ...argv.slice(dryIdx)]
            : [...argv, '--dry-run', '--yes', '--quiet', '--no-open']
          const dry = await runTripo(ctx, query, dryArgs, activeProfile, true)
          if (dry.result.exitCode !== 0 || dry.data?.valid === false) {
            throw new Error(dry.data?.errors?.[0] || `Tripo CLI preflight rejected "${display}" (0 credits spent).`)
          }
          if (typeof dry.data?.generation_credits_estimate === 'number') {
            resolvedEstimate = dry.data.generation_credits_estimate
            estimateFromCliDryRun = true
          }
          resolvedModel = dry.data?.model ?? dry.data?.steps?.[0]?.payload?.model
          extraChainSteps = summarizeDryRunChainSteps(dry.data?.steps)
        }

        if (typeof resolvedEstimate === 'number' && Number.isFinite(accountInfo.balance) && accountInfo.balance < resolvedEstimate) {
          const topUpUrl = accountInfo.region === 'cn' ? 'https://developers.tripo3d.com' : 'https://developers.tripo3d.ai'
          throw new Error(`Insufficient Tripo credits: estimated ${resolvedEstimate}, balance ${accountInfo.balance} (0 credits spent). Top up at ${topUpUrl} and retry.`)
        }

        if (resolvedEstimate === 0 && extraChainSteps.length === 0) {
          kind.paid = false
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

      const execArgv = kind.paid ? ['--yes', '--no-open', ...argv] : argv
      const ensureAccountInfo = async () => {
        if (accountInfo && taskRegions.includes(accountInfo.region)) return accountInfo
        const whoami = await runTripo(ctx, query, ['whoami'], activeProfile, true).catch(() => null)
        if (whoami?.result?.exitCode === 0 && taskRegions.includes(whoami.data?.region)) {
          accountInfo = whoami.data
        }
        return accountInfo
      }
      const recordTaskState = async (taskId, status = 'queued', modelPath) => {
        if (!taskId) return
        const info = await ensureAccountInfo()
        if (info && taskRegions.includes(info.region)) {
          await recordSubmittedTask(query, {
            taskId,
            region: info.region,
            ...(activeProfile ? { profile: activeProfile } : {}),
            status,
            ...(modelPath ? { modelPath } : {}),
          }, { marker: info.key, base: info.api_base_url })
        }
      }
      const recordIfSubmitted = async (data) => {
        if (!data || typeof data !== 'object') return []
        if (!collectSubmittedTaskId(data) && !isTaskId(data.source_task_id) && !Array.isArray(data.results)) return []
        const info = await ensureAccountInfo()
        if (!info || !taskRegions.includes(info.region)) return []
        const receipts = await extractCompletedTaskReceipts(query.root, info.region, activeProfile, data)
        for (const r of receipts) {
          await recordTaskState(r.taskId, r.status, r.modelPath)
        }
        return receipts
      }

      // 3. Background execution via ctx.jobs when long-running and supported by the host.
      if (kind.long) {
        const jobId = await startTripoCliJob(ctx, query, {
          argv: execArgv,
          display,
          profile: activeProfile,
          label: title,
          callId: exec?.callId,
          rootCallId: exec?.rootCallId,
          streamPollMs: rawInput?.streamPollMs,
          onTaskObserved: (taskId) => recordTaskState(taskId, 'running'),
          onCompleted: recordIfSubmitted,
        })
        if (jobId) {
          return {
            status: 'started',
            command: display,
            jobId,
            ...(title ? { title } : {}),
            ...(kind.paid ? {
              paid: true,
              ...(resolvedEstimate !== undefined ? { estimatedCredits: resolvedEstimate } : {}),
              ...(extraChainSteps.length > 0 ? { chainedPaidSteps: extraChainSteps } : {}),
            } : {}),
          }
        }
      }

      // 4. Foreground fallback (when --no-wait is set or ctx.jobs is not composed).
      const runQuery = kind.long ? { ...query, timeoutMs: longCommandTimeoutMs } : query
      const { result, data } = await runTripo(ctx, runQuery, execArgv, activeProfile, true)
      if (result.exitCode !== 0) {
        throw new Error(data?.error?.message || `The Tripo CLI exited ${result.exitCode} for "${display}".`)
      }
      const receipts = await recordIfSubmitted(data)
      const normalized = normalizeCliData(data)
      if (receipts.length === 1) {
        const [primary] = receipts
        return { ...normalized, taskId: primary.taskId, region: primary.region, status: primary.status, ...(primary.modelPath ? { modelPath: primary.modelPath } : {}), ...(primary.profile ? { profile: primary.profile } : {}) }
      }
      return receipts.length > 1 ? { ...normalized, receipts } : normalized
}

/**
 * Expose the `ctx.tripo` public service contract to DSH Creator Mode via
 * `ctx.cordisInspect.register`, so `cordis_inspect_list` / `cordis_inspect_query`
 * discover `Tripo` natively without reading `node_modules` source files.
 */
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
          { name: 'balance', signature: 'balance({ exec, profile? }) => Promise<{ region, balance, frozen }>  (also accepts positional (exec, profile?))' },
          { name: 'task', signature: 'task(taskId, { exec, region?, profile?, download? }) => Promise<object>  (also accepts positional (exec, taskId, profile?))' },
          { name: 'plan', signature: 'plan(inputOrArgs, { exec, model?, forScenario?, then?, params?, profile? }) => Promise<object>  (also accepts positional (exec, input, options?, profile?))' },
          { name: 'signIn', signature: 'signIn({ region, profile? }) => Promise<{ status, region, verification_url, user_code, expires_in }>  (also accepts positional (region, profile?))' },
          { name: 'run', signature: 'run(exec, args, { profile?, estimatedCredits?, title? }?) => Promise<object>  (also accepts ({ exec, args, ... }))' },
        ],
      }
    },
  }), 'tripo-3d: cordisInspect provider')
}
