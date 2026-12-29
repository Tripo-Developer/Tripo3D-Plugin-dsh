// Native DSH background job producer (`ctx.jobs`) for long-running Tripo operations.
//
// Registers session-owned `tripo` jobs on `@deepseek-ai/dsh-jobs` so generation,
// processing chains, and `task watch` calls stream live progress (`updateProgress` +
// `append`) without blocking the conversation turn or forcing manual polling loops.
import { setTimeout as delay } from 'node:timers/promises'
import { extractCliError, inspectTask, longCommandTimeoutMs, redactInlineKeys, runTripo } from './task.js'
import { isTaskId, isTaskModelPath, isTaskPreviewImagePath, isTaskProfile, parseLiveJobSnapshot, taskRegions } from './workspace.js'

const JOB_OUTPUT_LIMIT = 16_384
const JOB_LABEL_MAX = 120
const MAX_SESSION_LIVE_JOBS = 16
const MAX_TRACKED_JOB_SESSIONS = 64
const activeJobsBySession = new Map()
const activeJobCancels = new Set()
const liveJobsBySession = new Map()

export function disposeAllTripoJobs() {
  for (const cancel of activeJobCancels) {
    try { cancel('tripo-dsh: plugin disposed') } catch {}
  }
  activeJobCancels.clear()
  activeJobsBySession.clear()
  liveJobsBySession.clear()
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

function putLiveJob(sessionId, record) {
  if (typeof sessionId !== 'string' || !sessionId || !record?.jobId) return
  let map = liveJobsBySession.get(sessionId)
  if (map) {
    // Refresh session LRU position
    liveJobsBySession.delete(sessionId)
    liveJobsBySession.set(sessionId, map)
  } else {
    map = new Map()
    liveJobsBySession.set(sessionId, map)
    while (liveJobsBySession.size > MAX_TRACKED_JOB_SESSIONS) {
      const oldestSession = liveJobsBySession.keys().next().value
      if (oldestSession === undefined || hasActiveTripoJobs(oldestSession)) break
      liveJobsBySession.delete(oldestSession)
    }
  }
  map.delete(record.jobId)
  map.set(record.jobId, record)
  while (map.size > MAX_SESSION_LIVE_JOBS) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    map.delete(oldestKey)
  }
}

export function setLiveJobFullAccessSpent(sessionId, jobId, fullAccessSpent) {
  if (typeof sessionId !== 'string' || !sessionId || typeof jobId !== 'string' || !jobId) return
  const record = liveJobsBySession.get(sessionId)?.get(jobId)
  if (!record || typeof fullAccessSpent !== 'number' || !Number.isFinite(fullAccessSpent)) return
  record.fullAccessSpent = fullAccessSpent
  record.updatedAt = Date.now()
  putLiveJob(sessionId, record)
}

function serializeLiveJob(record) {
  if (!record || typeof record !== 'object') return null
  const snap = {
    jobId: record.jobId,
    ...(typeof record.callId === 'string' && record.callId ? { callId: record.callId } : {}),
    ...(isTaskId(record.taskId) ? { taskId: record.taskId } : {}),
    ...(taskRegions.includes(record.region) ? { region: record.region } : {}),
    ...(isTaskProfile(record.profile) ? { profile: record.profile } : {}),
    status: record.status,
    stage: record.stage,
    ...(typeof record.progress === 'number' && Number.isFinite(record.progress)
      ? { progress: Math.max(0, Math.min(100, Math.round(record.progress))) }
      : {}),
    ...(typeof record.title === 'string' && record.title ? { title: shortLabel(record.title, 150) } : {}),
    ...(typeof record.command === 'string' && record.command ? { command: shortLabel(record.command, 300) } : {}),
    ...(typeof record.model === 'string' && record.model ? { model: shortLabel(record.model, 72) } : {}),
    ...(typeof record.inputImage === 'string' && record.inputImage ? { inputImage: record.inputImage } : {}),
    ...(record.status === 'success' && isTaskId(record.taskId) && isTaskModelPath(record.modelPath, record.taskId)
      ? { modelPath: record.modelPath }
      : {}),
    ...(record.status === 'success' && isTaskId(record.taskId) && isTaskPreviewImagePath(record.previewPath, record.taskId)
      ? { previewPath: record.previewPath }
      : {}),
    ...(typeof record.estimatedCredits === 'number' && Number.isFinite(record.estimatedCredits) && record.estimatedCredits >= 0
      ? { estimatedCredits: record.estimatedCredits }
      : {}),
    ...(typeof record.creditsConsumed === 'number' && Number.isFinite(record.creditsConsumed) && record.creditsConsumed >= 0
      ? { creditsConsumed: record.creditsConsumed }
      : {}),
    ...(record.fullAccess === true ? { fullAccess: true } : {}),
    ...(typeof record.fullAccessSpent === 'number' && Number.isFinite(record.fullAccessSpent) && record.fullAccessSpent >= 0
      ? { fullAccessSpent: record.fullAccessSpent }
      : {}),
    ...(typeof record.error === 'string' && record.error ? { error: shortLabel(redactInlineKeys(record.error), 320) } : {}),
    updatedAt: record.updatedAt ?? Date.now(),
  }
  return parseLiveJobSnapshot(snap)
}

export function listSessionTripoJobs(sessionId, limit = 8) {
  const map = typeof sessionId === 'string' ? liveJobsBySession.get(sessionId) : undefined
  if (!map || map.size === 0) return []
  return [...map.values()]
    .reverse()
    .map(serializeLiveJob)
    .filter(Boolean)
    .slice(0, limit)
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

export function extractProgressDetails(stderrText) {
  if (typeof stderrText !== 'string' || !stderrText.trim()) return undefined
  const lines = stderrText.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length === 0) return undefined
  let latestStage
  let latestPct
  for (const line of lines) {
    if (STDERR_ERROR_LINE_RE.test(line)) continue
    const pctMatch = /(\d{1,3})%/.exec(line)
    const statusMatch = /\b(queued|running|downloading|uploading|success|failed|cancelled)\b/i.exec(line)
    if (statusMatch) {
      const word = statusMatch[1].toLowerCase()
      latestStage = word === 'success' ? 'completed' : word
    }
    if (pctMatch) {
      const parsedPct = Math.max(0, Math.min(100, Number(pctMatch[1])))
      if (Number.isFinite(parsedPct)) {
        latestPct = parsedPct
        if (!latestStage) latestStage = 'running'
      }
    }
  }
  const last = lines.at(-1)
  const lastPct = /(\d{1,3})%/.exec(last)
  const lastStatus = /\b(queued|running|downloading|uploading|success|failed|cancelled)\b/i.exec(last)
  let summary
  if (lastStatus && lastPct) summary = `${lastStatus[1].toLowerCase()} ${lastPct[1]}%`
  else if (lastPct) summary = `running ${lastPct[1]}%`
  else if (lastStatus) summary = lastStatus[1].toLowerCase()
  else summary = shortLabel(last, 72)
  return {
    summary,
    ...(latestStage ? { stage: latestStage } : {}),
    ...(latestPct !== undefined ? { progress: latestPct } : {}),
  }
}

export function extractProgressSummary(stderrText) {
  return extractProgressDetails(stderrText)?.summary
}

/**
 * Run a long Tripo CLI command inside `ctx.jobs`. Returns the issued `jobId`, or
 * `null` when the host has no job registry so the caller can fall back inline.
 */
export async function startTripoCliJob(ctx, query, {
  argv,
  display,
  profile,
  recordedProfile,
  region,
  label,
  model,
  inputImage,
  estimatedCredits,
  fullAccess,
  fullAccessSpent,
  callId,
  rootCallId,
  streamPollMs,
  onTaskObserved,
  onCompleted,
  onSettled,
}) {
  const jobs = getJobsService(ctx)
  const sessionId = query.session?.id
  if (!jobs || typeof sessionId !== 'string' || !sessionId) return null

  const liveRecord = {
    jobId: typeof callId === 'string' && callId ? `pending-${callId}` : '',
    callId: typeof callId === 'string' && callId ? callId : undefined,
    command: display,
    title: label,
    region,
    profile: recordedProfile ?? profile,
    model,
    inputImage,
    estimatedCredits,
    fullAccess,
    fullAccessSpent,
    status: 'queued',
    stage: 'starting',
    progress: undefined,
    taskId: undefined,
    modelPath: undefined,
    previewPath: undefined,
    creditsConsumed: undefined,
    error: undefined,
    updatedAt: Date.now(),
  }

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
        if (typeof job?.id === 'string' && job.id) {
          liveRecord.jobId = job.id
          putLiveJob(sessionId, liveRecord)
        }
        try {
          job.updateProgress?.('starting')
          job.append?.(`$ ${display}\n`)
        } catch {}

        const handleStderrDelta = (delta) => {
          if (typeof delta !== 'string' || !delta) return
          const details = extractProgressDetails(delta)
          if (details?.summary && details.summary !== lastSummary) {
            lastSummary = details.summary
            try { job.updateProgress?.(details.summary) } catch {}
          }
          let mutated = false
          if (details?.stage && ['uploading', 'queued', 'running', 'downloading'].includes(details.stage)) {
            if (liveRecord.stage !== details.stage) {
              liveRecord.stage = details.stage
              mutated = true
            }
            const nextStatus = details.stage === 'queued' || details.stage === 'uploading' ? 'queued' : 'running'
            if (liveRecord.status !== nextStatus) {
              liveRecord.status = nextStatus
              mutated = true
            }
          }
          if (typeof details?.progress === 'number') {
            const nextPct = typeof liveRecord.progress === 'number'
              ? Math.max(liveRecord.progress, details.progress)
              : details.progress
            if (nextPct !== liveRecord.progress) {
              liveRecord.progress = nextPct
              if (liveRecord.status === 'queued') liveRecord.status = 'running'
              if (liveRecord.stage === 'starting' || liveRecord.stage === 'queued') liveRecord.stage = 'running'
              mutated = true
            }
          }
          try { job.append?.(delta.endsWith('\n') ? delta : `${delta}\n`) } catch {}
          const matches = extractObservedTaskIds(delta)
          for (const rawTid of matches) {
            const key = rawTid.toLowerCase()
            if (observedTaskIds.has(key)) continue
            observedTaskIds.add(key)
            // In chained `--then` pipelines, a newer step UUID resets step progress back to 0..100 for that step
            if (liveRecord.taskId && liveRecord.taskId.toLowerCase() !== key) {
              liveRecord.progress = typeof details?.progress === 'number' ? details.progress : undefined
            }
            liveRecord.taskId = rawTid
            if (liveRecord.status === 'queued' && liveRecord.stage === 'starting') {
              liveRecord.status = 'running'
              liveRecord.stage = 'running'
            }
            mutated = true
            if (typeof onTaskObserved === 'function') {
              pendingObservers.push(Promise.resolve().then(() => onTaskObserved(rawTid, liveRecord.progress, liveRecord.jobId)).catch(() => {}))
            }
          }
          if (mutated) {
            liveRecord.updatedAt = Date.now()
            if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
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
              liveRecord.status = 'failed'
              liveRecord.stage = 'failed'
              liveRecord.error = shortLabel(redactInlineKeys(errDetail), 240)
              liveRecord.updatedAt = Date.now()
              try { onSettled?.({ ok: false, error: liveRecord.error }) } catch {}
              if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
              return { status: 'failed', detail: liveRecord.error }
            }
            let receipts = []
            if (typeof onCompleted === 'function') {
              const completed = await onCompleted(data, liveRecord.jobId).catch(() => [])
              if (Array.isArray(completed)) receipts = completed
            }
            const primary = [...receipts].reverse().find(r => r?.modelPath) ?? receipts.at(-1)
            const creditsConsumed = typeof data?.credits_consumed === 'number' && Number.isFinite(data.credits_consumed) && data.credits_consumed >= 0
              ? data.credits_consumed
              : undefined
            if (primary?.taskId) liveRecord.taskId = primary.taskId
            if (primary?.region) liveRecord.region = primary.region
            if (primary?.profile) liveRecord.profile = primary.profile
            if (primary?.modelPath) liveRecord.modelPath = primary.modelPath
            if (primary?.previewPath) liveRecord.previewPath = primary.previewPath
            liveRecord.status = 'success'
            liveRecord.stage = 'completed'
            liveRecord.progress = 100
            if (creditsConsumed !== undefined) liveRecord.creditsConsumed = creditsConsumed
            try {
              const settledMeta = onSettled?.({ ok: true, creditsConsumed, receipts, data })
              if (typeof settledMeta?.fullAccessSpent === 'number' && Number.isFinite(settledMeta.fullAccessSpent)) {
                liveRecord.fullAccessSpent = settledMeta.fullAccessSpent
              }
            } catch {}
            liveRecord.updatedAt = Date.now()
            if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
            const rendered = JSON.stringify(data ?? { ok: true })
            try { job.append?.(`${rendered}\n`) } catch {}
            return { status: 'completed', result: rendered }
          } catch (err) {
            if (controller.signal.aborted) {
              liveRecord.status = 'cancelled'
              liveRecord.stage = 'cancelled'
              liveRecord.error = undefined
              liveRecord.updatedAt = Date.now()
              try { onSettled?.({ ok: false, aborted: true }) } catch {}
              if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
              return {
                status: 'killed',
                detail: 'Stopped local Tripo CLI watcher; any submitted remote task keeps running on Tripo.',
              }
            }
            const errText = shortLabel(redactInlineKeys(err?.message ?? err), 240)
            liveRecord.status = 'failed'
            liveRecord.stage = 'failed'
            liveRecord.error = errText
            liveRecord.updatedAt = Date.now()
            try { onSettled?.({ ok: false, error: errText }) } catch {}
            if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
            return { status: 'failed', detail: errText }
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
    if (liveRecord.jobId && liveRecord.jobId !== jobId) {
      liveJobsBySession.get(sessionId)?.delete(liveRecord.jobId)
    }
    liveRecord.jobId = jobId
    putLiveJob(sessionId, liveRecord)
    return jobId
  } catch {
    if (liveRecord.jobId) liveJobsBySession.get(sessionId)?.delete(liveRecord.jobId)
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
  const liveRecord = {
    jobId: '',
    callId,
    taskId: receipt.taskId,
    region: receipt.region,
    profile: receipt.profile,
    title: options.title,
    command: `tripo task watch ${receipt.taskId}`,
    status: receipt.status === 'running' ? 'running' : 'queued',
    stage: receipt.status === 'running' ? 'running' : 'queued',
    progress: receipt.progress,
    modelPath: undefined,
    previewPath: undefined,
    fullAccess: options.fullAccess ? true : undefined,
    fullAccessSpent: typeof options.fullAccessSpent === 'number' && Number.isFinite(options.fullAccessSpent)
      ? options.fullAccessSpent
      : undefined,
    updatedAt: Date.now(),
  }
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
        if (typeof job?.id === 'string' && job.id) {
          liveRecord.jobId = job.id
          putLiveJob(sessionId, liveRecord)
        }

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
              if (line !== lastSig || state.modelPath !== liveRecord.modelPath || state.previewPath !== liveRecord.previewPath) {
                lastSig = line
                liveRecord.status = state.status
                liveRecord.stage = state.status === 'success' ? 'completed' : state.status === 'queued' ? 'queued' : 'running'
                if (Number.isFinite(state.progress)) liveRecord.progress = state.progress
                if (state.modelPath) liveRecord.modelPath = state.modelPath
                if (state.previewPath) liveRecord.previewPath = state.previewPath
                liveRecord.updatedAt = Date.now()
                if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
                try { job.updateProgress?.(line) } catch {}
                try { job.append?.(`[${receipt.taskId.slice(0, 8)}] ${line}${state.modelPath ? ` -> ${state.modelPath}` : ''}\n`) } catch {}
                if (typeof options.onStateChange === 'function') {
                  await Promise.resolve(options.onStateChange(state)).catch(() => {})
                }
              }
              if (state.status === 'success') {
                return { status: 'completed', result: JSON.stringify(state) }
              }
              if (['failed', 'cancelled', 'banned', 'expired'].includes(state.status) || state.errorCode === 'accountMismatch' || state.errorCode === 'taskNotFound') {
                liveRecord.status = state.status === 'unknown' ? 'failed' : state.status
                liveRecord.stage = 'failed'
                liveRecord.error = shortLabel(redactInlineKeys(state.error || `Task ended with status ${state.status}.`), 240)
                liveRecord.updatedAt = Date.now()
                if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
                return { status: 'failed', detail: liveRecord.error }
              }
            }
            liveRecord.status = 'failed'
            liveRecord.stage = 'failed'
            liveRecord.error = `Timed out watching task ${receipt.taskId}; query it later with tripo_task.`
            liveRecord.updatedAt = Date.now()
            if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
            return { status: 'failed', detail: liveRecord.error }
          } catch (err) {
            if (controller.signal.aborted) {
              liveRecord.status = 'cancelled'
              liveRecord.stage = 'cancelled'
              liveRecord.error = undefined
              liveRecord.updatedAt = Date.now()
              if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
              return { status: 'killed', detail: `Stopped watching task ${receipt.taskId}; it continues running on Tripo.` }
            }
            liveRecord.status = 'failed'
            liveRecord.stage = 'failed'
            liveRecord.error = shortLabel(redactInlineKeys(err?.message ?? err), 240)
            liveRecord.updatedAt = Date.now()
            if (liveRecord.jobId) putLiveJob(sessionId, liveRecord)
            return { status: 'failed', detail: liveRecord.error }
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
    if (jobId) {
      liveRecord.jobId = jobId
      putLiveJob(sessionId, liveRecord)
    }
    return jobId
  } catch {
    if (liveRecord.jobId) liveJobsBySession.get(sessionId)?.delete(liveRecord.jobId)
    hooks?.cancel('tripo-dsh: background task watch unavailable')
    return null
  }
}
