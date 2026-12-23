// Native DSH background job producer (`ctx.jobs`) for long-running Tripo operations.
//
// Registers session-owned `tripo` jobs on `@deepseek-ai/dsh-jobs` so generation,
// processing chains, and `task watch` calls stream live progress (`updateProgress` +
// `append`) without blocking the conversation turn or forcing manual polling loops.
import { setTimeout as delay } from 'node:timers/promises'
import { extractCliError, inspectTask, longCommandTimeoutMs, runTripo } from './task.js'
import { isTaskId } from './workspace.js'

const JOB_OUTPUT_LIMIT = 16_384
const JOB_LABEL_MAX = 120
const activeJobsBySession = new Map()
const activeJobCancels = new Set()

export function disposeAllTripoJobs() {
  for (const cancel of activeJobCancels) {
    try { cancel('tripo-dsh: plugin disposed') } catch {}
  }
  activeJobCancels.clear()
  activeJobsBySession.clear()
}

function trackSessionJob(sessionId, delta) {
  if (typeof sessionId !== 'string' || !sessionId) return
  const next = (activeJobsBySession.get(sessionId) ?? 0) + delta
  if (next > 0) activeJobsBySession.set(sessionId, next)
  else activeJobsBySession.delete(sessionId)
}

export function hasActiveTripoJobs(sessionId) {
  return (activeJobsBySession.get(sessionId) ?? 0) > 0
}

export function getJobsService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined
  const found = typeof ctx.get === 'function' ? ctx.get('jobs') : ctx.jobs
  return found && typeof found.start === 'function' ? found : undefined
}

function shortLabel(text, max = JOB_LABEL_MAX) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return 'tripo'
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean
}

const STDERR_TASK_UUID_RE = /(?<![A-Za-z0-9_/\\.-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9_/\\.-])/gi
const STDERR_ERROR_LINE_RE = /\b(?:EPERM|EACCES|ENOENT|EROFS|Error:|TypeError:|SyntaxError:)\b|^\s*at\s+/

export function extractObservedTaskIds(stderrText) {
  if (typeof stderrText !== 'string' || !stderrText) return []
  const ids = []
  for (const line of stderrText.split(/\r?\n/)) {
    if (!line || STDERR_ERROR_LINE_RE.test(line)) continue
    const matches = line.match(STDERR_TASK_UUID_RE)
    if (matches) ids.push(...matches)
  }
  return ids
}

export function extractProgressSummary(stderrText) {
  if (typeof stderrText !== 'string' || !stderrText.trim()) return undefined
  const lines = stderrText.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const last = lines.at(-1)
  if (!last) return undefined
  const pct = /(\d{1,3})%/.exec(last)
  const status = /\b(queued|running|downloading|uploading|success|failed|cancelled)\b/i.exec(last)
  if (status && pct) return `${status[1].toLowerCase()} ${pct[1]}%`
  if (pct) return `running ${pct[1]}%`
  if (status) return status[1].toLowerCase()
  return shortLabel(last, 72)
}

/**
 * Run a long Tripo CLI command inside `ctx.jobs`. Returns the issued `jobId`, or
 * `null` when the host has no job registry so the caller can fall back inline.
 */
export async function startTripoCliJob(ctx, query, { argv, display, profile, label, callId, rootCallId, streamPollMs, onTaskObserved, onCompleted }) {
  const jobs = getJobsService(ctx)
  const sessionId = query.session?.id
  if (!jobs || typeof sessionId !== 'string' || !sessionId) return null

  let hooks = null
  try {
    const id = await jobs.start({
      kind: 'tripo',
      label: shortLabel(label ? `${label} - ${display}` : display),
      owner: sessionId,
      ...(typeof callId === 'string' && callId
        ? { toolCall: { callId, rootCallId: typeof rootCallId === 'string' && rootCallId ? rootCallId : callId } }
        : {}),
      outputLimitBytes: JOB_OUTPUT_LIMIT,
      run(job) {
        const controller = new AbortController()
        const jobQuery = { ...query, signal: controller.signal, timeoutMs: query.timeoutMs ?? longCommandTimeoutMs }
        const observedTaskIds = new Set()
        const pendingObservers = []
        let lastSummary = 'starting'
        try {
          job.updateProgress?.('starting')
          job.append?.(`$ ${display}\n`)
        } catch {}

        const handleStderrDelta = (delta) => {
          if (typeof delta !== 'string' || !delta) return
          const summary = extractProgressSummary(delta)
          if (summary && summary !== lastSummary) {
            lastSummary = summary
            try { job.updateProgress?.(summary) } catch {}
          }
          try { job.append?.(delta.endsWith('\n') ? delta : `${delta}\n`) } catch {}
          if (typeof onTaskObserved === 'function') {
            const matches = extractObservedTaskIds(delta)
            for (const rawTid of matches) {
              const key = rawTid.toLowerCase()
              if (observedTaskIds.has(key)) continue
              observedTaskIds.add(key)
              pendingObservers.push(Promise.resolve().then(() => onTaskObserved(rawTid)).catch(() => {}))
            }
          }
        }

        const cancelJob = (reason) => controller.abort(reason ?? 'killed')
        activeJobCancels.add(cancelJob)
        trackSessionJob(sessionId, 1)
        const done = (async () => {
          try {
            const { result, data } = await runTripo(ctx, jobQuery, argv, profile, true, {
              onStderr: handleStderrDelta,
              streamPollMs,
            })
            if (pendingObservers.length) await Promise.allSettled(pendingObservers)
            if (result.exitCode !== 0) {
              const errDetail = extractCliError(data, result?.stdout?.text?.trim() || `Tripo CLI exited ${result.exitCode}`, result?.stderr?.text)
              return { status: 'failed', detail: shortLabel(errDetail, 240) }
            }
            if (typeof onCompleted === 'function') {
              await onCompleted(data).catch(() => {})
            }
            const rendered = JSON.stringify(data ?? { ok: true })
            try { job.append?.(`${rendered}\n`) } catch {}
            return { status: 'completed', result: rendered }
          } catch (err) {
            if (controller.signal.aborted) {
              return {
                status: 'killed',
                detail: 'Stopped local Tripo CLI watcher; any submitted remote task keeps running on Tripo.',
              }
            }
            return { status: 'failed', detail: shortLabel(err?.message ?? err, 240) }
          } finally {
            activeJobCancels.delete(cancelJob)
            trackSessionJob(sessionId, -1)
          }
        })()

        hooks = { cancel: cancelJob, done }
        return hooks
      },
    })
    const jobId = typeof id === 'string' && id ? id : typeof id === 'number' ? String(id) : null
    if (!jobId) throw new Error('Job registry returned no jobId.')
    return jobId
  } catch {
    hooks?.cancel('tripo-dsh: fallback to foreground tool execution')
    return null
  }
}

/**
 * Watch a newly submitted `--no-wait` Tripo task in the background through `ctx.jobs`,
 * streaming live status/percentage updates and downloading the GLB when finished.
 */
export async function startSubmittedTaskJob(ctx, query, receipt, exec, options = {}) {
  const jobs = getJobsService(ctx)
  const sessionId = query.session?.id
  if (!jobs || !isTaskId(receipt?.taskId) || typeof sessionId !== 'string' || !sessionId) return null

  const intervalMs = options.intervalMs ?? 2_500
  const maxAttempts = options.maxAttempts ?? 240
  const callId = typeof exec?.callId === 'string' ? exec.callId : undefined
  const rootCallId = typeof exec?.rootCallId === 'string' && exec.rootCallId ? exec.rootCallId : callId
  let hooks = null

  try {
    const id = await jobs.start({
      kind: 'tripo',
      label: shortLabel(`tripo task ${receipt.taskId.slice(0, 8)} (${receipt.region})`),
      owner: sessionId,
      ...(callId ? { toolCall: { callId, rootCallId } } : {}),
      outputLimitBytes: JOB_OUTPUT_LIMIT,
      run(job) {
        const controller = new AbortController()
        const jobExec = { agent: exec?.agent, signal: controller.signal }
        let lastSig = ''

        const cancelJob = (reason) => controller.abort(reason ?? 'killed')
        activeJobCancels.add(cancelJob)
        trackSessionJob(sessionId, 1)
        const done = (async () => {
          try {
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
              controller.signal.throwIfAborted()
              if (attempt > 0) await delay(intervalMs, undefined, { signal: controller.signal })
              const state = await inspectTask(ctx, {
                taskId: receipt.taskId,
                region: receipt.region,
                profile: receipt.profile,
                download: true,
              }, jobExec)
              const pct = Number.isFinite(state.progress) ? ` ${Math.round(state.progress)}%` : ''
              const line = `${state.status}${pct}`
              if (line !== lastSig) {
                lastSig = line
                try { job.updateProgress?.(line) } catch {}
                try { job.append?.(`[${receipt.taskId.slice(0, 8)}] ${line}${state.modelPath ? ` -> ${state.modelPath}` : ''}\n`) } catch {}
              }
              if (state.status === 'success') {
                return { status: 'completed', result: JSON.stringify(state) }
              }
              if (['failed', 'cancelled', 'banned', 'expired'].includes(state.status) || state.errorCode === 'accountMismatch' || state.errorCode === 'taskNotFound') {
                return { status: 'failed', detail: state.error || `Task ended with status ${state.status}.` }
              }
            }
            return { status: 'failed', detail: `Timed out watching task ${receipt.taskId}; query it later with tripo_task.` }
          } catch (err) {
            if (controller.signal.aborted) {
              return { status: 'killed', detail: `Stopped watching task ${receipt.taskId}; it continues running on Tripo.` }
            }
            return { status: 'failed', detail: shortLabel(err?.message ?? err, 240) }
          } finally {
            activeJobCancels.delete(cancelJob)
            trackSessionJob(sessionId, -1)
          }
        })()

        hooks = { cancel: cancelJob, done }
        return hooks
      },
    })
    return typeof id === 'string' && id ? id : typeof id === 'number' ? String(id) : null
  } catch {
    hooks?.cancel('tripo-dsh: background task watch unavailable')
    return null
  }
}
