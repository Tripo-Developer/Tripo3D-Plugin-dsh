import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hasActiveTripoJobs, listSessionTripoJobs } from './jobs.js'
import { atomicRenameWithRetry, inspectTask, tripoAccountFingerprint } from './task.js'
import {
  batchSubmitToolName, batchToolName, isSafeWorkspaceModelPath, isTaskId, isTaskModelPath, isTaskPreviewImagePath, latestTaskReceipt, parseTaskReceipt, passthroughToolName,
  readBatchReceipts, readPassthroughReceipts, readTaskReceipt, submitToolName, taskRecoveryEndpoint,
  taskRecoveryKey, taskRegions, taskToolName,
} from './workspace.js'

const maxTasks = 8
const historyLimit = 512
const trackedFileLimit = 64
const isPending = ({ status }) => status === 'queued' || status === 'running'
const isTerminal = ({ status }) => !['queued', 'running', 'unknown'].includes(status)
const isPermanentError = ({ errorCode }) => ['accountMismatch', 'taskNotFound', 'invalidOutput'].includes(errorCode)

function recoveryDirectory(dshEnv, sessionId) {
  const { DSH_HOME: home } = dshEnv
  if (typeof home !== 'string' || !isAbsolute(home)) return undefined
  const owner = createHash('sha256').update(sessionId).digest('hex')
  return join(home, 'tripo-task-recovery-v1', owner)
}

let storageEpoch = 0
let previewOpenSeq = 0
const receiptWriteQueues = new Map()
const openedPreviewBySession = new Map()
const maxTrackedPreviewSessions = 64

export function recordSessionPreviewOpen(sessionId, previewFile) {
  if (typeof sessionId !== 'string' || !sessionId || !isSafeWorkspaceModelPath(previewFile)) return null
  const entry = { previewFile, nonce: ++previewOpenSeq }
  openedPreviewBySession.delete(sessionId)
  openedPreviewBySession.set(sessionId, entry)
  while (openedPreviewBySession.size > maxTrackedPreviewSessions) {
    const oldest = openedPreviewBySession.keys().next().value
    if (oldest === undefined) break
    openedPreviewBySession.delete(oldest)
  }
  storageEpoch += 1
  return entry
}

function recoveryReceipt({ taskId, region, profile, jobId, callId, status, progress, modelPath, previewPath, errorCode, seq }) {
  return { taskId, region, ...(profile ? { profile } : {}),
    ...(typeof jobId === 'string' && jobId ? { jobId } : {}),
    ...(typeof callId === 'string' && callId ? { callId } : {}),
    status,
    ...(progress !== undefined ? { progress } : {}),
    ...(modelPath !== undefined && status === 'success' && isTaskModelPath(modelPath, taskId) ? { modelPath } : {}),
    ...(previewPath !== undefined && status === 'success' && isTaskPreviewImagePath(previewPath, taskId) ? { previewPath } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(seq !== undefined ? { seq } : {}) }
}

async function saveReceipt(path, receipt, accountFingerprint) {
  let merged = receipt
  try {
    const priorRaw = await readFile(path, 'utf8')
    const priorParsed = JSON.parse(priorRaw)
    if (priorParsed?.accountFingerprint === accountFingerprint && parseTaskReceipt(priorParsed.receipt)) {
      merged = latestTaskReceipt(priorParsed.receipt, receipt, true)
    }
  } catch {}
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify({ receipt: recoveryReceipt(merged), accountFingerprint }), { flag: 'wx', mode: 0o600 })
    await atomicRenameWithRetry(temporary, path)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export async function recordSubmittedTask(query, receipt, account) {
  const accountFingerprint = tripoAccountFingerprint(account?.marker, account?.base)
  if (!accountFingerprint || !parseTaskReceipt(receipt) || (!isPending(receipt) && !isTerminal(receipt))) return
  const directory = recoveryDirectory(query.dshEnv, query.session.id)
  if (!directory) return
  const suffix = `-${receipt.taskId.toLowerCase()}-${receipt.region}-${receipt.profile ?? 'env'}.json`
  const queueKey = `${directory}/${suffix}`
  const prevChain = receiptWriteQueues.get(queueKey) ?? Promise.resolve()
  const runWrite = prevChain.catch(() => {}).then(async () => {
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const existingFiles = await readdir(directory).catch(() => [])
      const matched = existingFiles.filter(name => name.endsWith(suffix)).sort().at(-1)
      const filename = matched ?? `${Date.now().toString(36)}${suffix}`
      await saveReceipt(join(directory, filename), receipt, accountFingerprint)
      storageEpoch += 1
    } catch {
      // Keep the confirmed remote task available in the normal DSH tool receipt.
    }
  }).finally(() => {
    if (receiptWriteQueues.get(queueKey) === runWrite) receiptWriteQueues.delete(queueKey)
  })
  receiptWriteQueues.set(queueKey, runWrite)
  await runWrite
}

async function storedReceipts(directory, signal) {
  if (!directory) return new Map()
  const files = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const recent = files.filter(file => file.isFile() && /^[a-z0-9]+-[a-f0-9-]{36}-(cn|ov)-[a-z0-9_-]{1,32}\.json$/.test(file.name))
    .map(file => file.name).sort().slice(-trackedFileLimit)
  const entries = new Map()
  for (const file of recent) {
    signal.throwIfAborted()
    const path = join(directory, file)
    try {
      const { receipt, accountFingerprint } = JSON.parse(await readFile(path, { encoding: 'utf8', signal }))
      if (!parseTaskReceipt(receipt) || (!isPending(receipt) && !isTerminal(receipt))
        || typeof accountFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(accountFingerprint)) continue
      entries.set(taskRecoveryKey(receipt), {
        receipt: recoveryReceipt(receipt), accountFingerprint, path, time: Number.parseInt(file.split('-', 1)[0], 36),
      })
    } catch {
      signal.throwIfAborted()
    }
  }
  return entries
}

export async function readTaskRecoveryEntry(query, task) {
  const directory = recoveryDirectory(query.dshEnv, query.session.id)
  const { receipt, accountFingerprint } = (await storedReceipts(directory, query.signal)).get(taskRecoveryKey(task)) ?? {}
  return receipt ? { receipt, accountFingerprint } : undefined
}

function readRecoveryHistory(session, entries) {
  const calls = new Map()
  for (const event of session.snapshotEvents(Math.max(0, session.seq - historyLimit))) {
    // A fork replays its parent's tool cards, which the new session does not own.
    if (!session.isOwnSeq(event.seq)) continue
    if (event.type === 'tool/call') {
      calls.set(event.data.callId, event.data.name)
      continue
    }
    if (event.type !== 'tool/result' || event.data.message.isError) continue
    const { message } = event.data
    const name = calls.get(message.toolCallId)
    const receipts = name === batchToolName || name === batchSubmitToolName ? readBatchReceipts(message.content)
      : name === passthroughToolName ? readPassthroughReceipts(message.content)
      : name === submitToolName || name === taskToolName ? [readTaskReceipt(message.content)] : []
    for (const result of receipts) {
      if (!result || (!isPending(result) && !isTerminal(result))) continue
      const key = taskRecoveryKey(result)
      const existing = entries.get(key)
      // Even a named profile in an older card can be rebound to a different account.
      if (!existing) continue
      const latest = isTerminal(existing.receipt) && !isTerminal(result) ? existing.receipt : result
      entries.set(key, {
        ...existing, receipt: recoveryReceipt({ ...latest, seq: event.seq }),
      })
    }
  }
  return [...entries.values()].sort((a, b) => b.time - a.time).slice(0, maxTasks)
}

function mergeLiveJobsIntoRecovery(sessionId, baseTasks, basePolling) {
  const liveJobs = listSessionTripoJobs(sessionId)
  const openedPreview = typeof sessionId === 'string' ? openedPreviewBySession.get(sessionId) : undefined
  if (liveJobs.length === 0) {
    return {
      tasks: baseTasks,
      polling: basePolling,
      ...(openedPreview ? { openedPreview } : {}),
    }
  }
  // `baseTasks` is sorted newest-first (`index 0` is newest). Preserve newest-first ordering
  // and prepend brand-new live tasks so `.slice(0, maxTasks)` never drops the newest items.
  const existingMap = new Map()
  for (const receipt of baseTasks) {
    existingMap.set(taskRecoveryKey(receipt), receipt)
  }
  const prependedKeys = []
  // `liveJobs` is already newest-first (`listSessionTripoJobs`).
  for (const job of liveJobs) {
    if (!isTaskId(job.taskId) || !taskRegions.includes(job.region)) continue
    const liveReceipt = parseTaskReceipt({
      taskId: job.taskId,
      region: job.region,
      ...(job.profile ? { profile: job.profile } : {}),
      ...(job.jobId ? { jobId: job.jobId } : {}),
      ...(job.callId ? { callId: job.callId } : {}),
      status: job.status,
      ...(typeof job.progress === 'number' ? { progress: job.progress } : {}),
      ...(job.status === 'success' && job.modelPath ? { modelPath: job.modelPath } : {}),
      ...(job.status === 'success' && job.previewPath ? { previewPath: job.previewPath } : {}),
    })
    if (!liveReceipt) continue
    const key = taskRecoveryKey(liveReceipt)
    const prev = existingMap.get(key)
    if (prev) {
      existingMap.set(key, latestTaskReceipt(prev, { ...liveReceipt, ...(prev.seq !== undefined ? { seq: prev.seq } : {}) }, true))
    } else {
      existingMap.set(key, liveReceipt)
      prependedKeys.push(key)
    }
  }
  const ordered = [
    ...prependedKeys.map(k => existingMap.get(k)),
    ...baseTasks.map(r => existingMap.get(taskRecoveryKey(r))),
  ].filter(Boolean)
  return {
    tasks: ordered.slice(0, maxTasks),
    jobs: liveJobs,
    polling: basePolling,
    ...(openedPreview ? { openedPreview } : {}),
  }
}

export function registerTaskRecovery(ctx, { intervalMs = 8_000, maxAttempts = 8, maxDurationMs = 120_000 } = {}) {
  const states = new WeakMap()
  const running = new Set()

  function start(agent) {
    const session = agent.session
    if (session.header.origin === 'subagent') return { tasks: [], polling: false }
    let state = states.get(session)
    if (!state) {
      state = { tasks: new Map(), tried: new Set(), cursor: -1, storageEpoch: -1 }
      states.set(session, state)
    }
    if (!state.controller && (state.cursor !== session.seq || state.storageEpoch !== storageEpoch)) {
      state.cursor = session.seq
      state.storageEpoch = storageEpoch
      const controller = new AbortController()
      state.controller = controller
      running.add(controller)
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(maxDurationMs)])
      void recover(agent, state, signal).catch(() => {}).finally(() => {
        state.controller = undefined
        running.delete(controller)
      })
    }
    const basePolling = Boolean(state.controller) || hasActiveTripoJobs(session.id)
    return mergeLiveJobsIntoRecovery(session.id, [...state.tasks.values()], basePolling)
  }

  async function recover(agent, state, signal) {
    const session = agent.session
    const exec = { agent, signal }
    const directory = recoveryDirectory(ctx.shellEnv.collect(exec), session.id)
    const recent = readRecoveryHistory(session, await storedReceipts(directory, signal))
    const candidates = recent.map(entry => ({ ...entry, key: taskRecoveryKey(entry.receipt) }))
    const previous = state.tasks
    state.tasks = new Map(candidates.map(({ key, receipt }) => {
      const observed = previous.get(key)
      return [key, observed ? latestTaskReceipt(observed, receipt, true) : receipt]
    }))
    if (hasActiveTripoJobs(session.id)) return
    let pending = candidates.filter(({ key, receipt }) => isPending(receipt) && !state.tried.has(key))
    for (let attempt = 0; attempt < maxAttempts && pending.length; attempt++) {
      if (attempt > 0) await delay(intervalMs, undefined, { signal, ref: false })
      const next = []
      for (const entry of pending) {
        signal.throwIfAborted()
        const { key, path, receipt, accountFingerprint } = entry
        const outcome = await inspectTask(ctx, receipt, exec, accountFingerprint)
        const latest = recoveryReceipt({ ...outcome, seq: receipt.seq })
        state.tasks.set(key, latest)
        if (isTerminal(latest)) {
          if (path) await saveReceipt(path, latest, accountFingerprint).catch(() => {})
        } else if (!isPermanentError(latest) && attempt + 1 < maxAttempts) {
          next.push(entry)
          continue
        }
        state.tried.add(key)
      }
      pending = next
    }
  }

  ctx.on('agent/created', ({ agent, source }) => {
    if (source === 'resume') start(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => states.get(agent.session)?.controller?.abort())
  ctx.effect(() => () => {
    for (const controller of running) controller.abort()
    openedPreviewBySession.clear()
  })
  return { start }
}

export function registerTaskRecoveryRemote(ctx, recovery) {
  const { service, namespace } = taskRecoveryEndpoint
  const handler = {
    async resume(sessionId, signal) {
      signal.throwIfAborted()
      const activeJob = hasActiveTripoJobs(sessionId)
      const directory = recoveryDirectory(ctx.shellEnv.collect({ signal }), sessionId)
      if (!directory || !(await stat(directory).catch(() => undefined))?.isDirectory()) {
        return mergeLiveJobsIntoRecovery(sessionId, [], activeJob)
      }
      signal.throwIfAborted()
      const { agent } = await ctx.sessionController.resolveAgent(sessionId)
      signal.throwIfAborted()
      return agent ? recovery.start(agent) : mergeLiveJobsIntoRecovery(sessionId, [], activeJob)
    },
  }
  handler.typertRemote = { service: handler, serviceKey: service, namespace }
  ctx.provide(service, handler)
  ctx.typert.register({ package: '@vastai/tripo-dsh', face: 'host', schemas: [], invocations: [taskRecoveryEndpoint] })
}
