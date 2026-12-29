export const demoToolName = 'tripo_workspace_demo'
export const demoTaskIds = ['demo-mesh-a', 'demo-mesh-b']
export const passthroughToolName = 'tripo'
export const taskToolName = 'tripo_task'
export const estimateToolName = 'tripo_estimate'
export const submitToolName = 'tripo_submit'
export const batchToolName = 'tripo_batch'
export const batchSubmitToolName = 'tripo_batch_submit'
export const taskIdPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
export const profilePattern = '^[a-z0-9][a-z0-9_-]{0,31}$'
export const taskRegions = ['cn', 'ov']
export const taskStatuses = ['queued', 'running', 'success', 'failed', 'cancelled', 'banned', 'expired', 'unknown']
export const liveJobStages = Object.freeze(['starting', 'uploading', 'queued', 'running', 'downloading', 'completed', 'failed', 'cancelled'])
export const taskErrorCodes = ['accountMismatch', 'taskNotFound', 'statusUnavailable', 'downloadFailed', 'invalidOutput']
const terminalTaskStatuses = ['success', 'failed', 'cancelled', 'banned', 'expired']
const maxModelPreviewBytes = 128 * 1024 * 1024
const taskIdRegex = new RegExp(taskIdPattern)
const profileRegex = new RegExp(profilePattern)

export function isTaskId(value) {
  return typeof value === 'string' && value.length === 36 && taskIdRegex.test(value)
}

export function isTaskProfile(value) {
  return typeof value === 'string' && value.trim() === value && profileRegex.test(value)
}

export function isTaskModelPath(path, taskId) {
  if (typeof path !== 'string' || path.trim() !== path || path.includes('..') || !isTaskId(taskId)) return false
  const id8 = taskId.slice(0, 8).toLowerCase()
  if (path.startsWith(`tripo-task-${id8}-`) && /^tripo-task-[a-f0-9]{8}-[A-Za-z0-9]{6}\/[A-Za-z0-9_.-]+\.(?:glb|fbx|obj|stl)$/i.test(path)) {
    return true
  }
  return new RegExp(`^tripo-out\\/[A-Za-z0-9][A-Za-z0-9_.-]*-${id8}\\/[A-Za-z0-9_.-]+\\.(?:glb|fbx|obj|stl)$`, 'i').test(path)
}

export function isTaskPreviewImagePath(path, taskId) {
  if (typeof path !== 'string' || path.trim() !== path || path.includes('..') || !isTaskId(taskId)) return false
  const id8 = taskId.slice(0, 8).toLowerCase()
  if (path.startsWith(`tripo-task-${id8}-`) && /^tripo-task-[a-f0-9]{8}-[A-Za-z0-9]{6}\/[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp)$/i.test(path)) {
    return true
  }
  return new RegExp(`^tripo-out\\/[A-Za-z0-9][A-Za-z0-9_.-]*-${id8}\\/[A-Za-z0-9_.-]+\\.(?:png|jpe?g|webp)$`, 'i').test(path)
}

export function isSafeWorkspaceModelPath(path) {
  if (typeof path !== 'string' || !path || path.length > 320 || /[\u0000-\u001f:]/.test(path) || path.startsWith('/') || path.startsWith('\\')) {
    return false
  }
  const ext = path.split('.').at(-1)?.toLowerCase()
  if (!ext || !previewModelExtensions.includes(ext)) return false
  const parts = path.split('/')
  return parts.every(seg => seg.length > 0 && seg !== '.' && seg !== '..' && !seg.includes('\\'))
}

export function readTaskReceipt(content) {
  const text = content?.find((entry) => entry.type === 'text')?.text
  if (typeof text !== 'string') return null
  try {
    return parseTaskReceipt(JSON.parse(text))
  } catch {
    return null
  }
}

const isSafeOpaqueId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128 && !/[\u0000-\u001f]/.test(v)

function containsUnredactedSecret(text) {
  if (typeof text !== 'string' || !text) return false
  if (/tsk_[A-Za-z0-9_-]{12,}/.test(text)) return true
  if (/\bsk-[A-Za-z0-9_-]{12,}\b/.test(text)) return true
  if (/[A-Za-z][A-Za-z0-9+.-]*:\/\/(?!\*{4}:\*{4}@(?![^/?#\s]*@))[^/?#\s]+@/i.test(text)) return true
  return false
}

export function parseTaskReceipt(result) {
  if (!isTaskId(result?.taskId)
    || !taskRegions.includes(result.region) || !taskStatuses.includes(result.status)
    || (result.profile !== undefined && !isTaskProfile(result.profile))
    || (result.jobId !== undefined && !isSafeOpaqueId(result.jobId))
    || (result.callId !== undefined && !isSafeOpaqueId(result.callId))
    || (result.progress !== undefined && (!Number.isFinite(result.progress) || result.progress < 0 || result.progress > 100))
    || (result.modelPath !== undefined && (result.status !== 'success' || !isTaskModelPath(result.modelPath, result.taskId)))
    || (result.previewPath !== undefined && (result.status !== 'success' || !isTaskPreviewImagePath(result.previewPath, result.taskId)))
    || (result.error !== undefined && typeof result.error !== 'string')
    || (result.errorCode !== undefined && !taskErrorCodes.includes(result.errorCode))) return null
  return result
}

export function taskRecoveryKey({ taskId, region, profile }) {
  return `${taskId.toLowerCase()}/${region}/${profile ?? ''}`
}

function recoveryCodec(name, parse) {
  return { mode: 'strict', typeSymbol: `@vastai/tripo-dsh#${name}`, create: () => ({ parse }) }
}

const sessionIdCodec = recoveryCodec('SessionId', value => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || /[\u0000-\u001f]/.test(value)) {
    throw new TypeError('A DSH session ID is required.')
  }
  return value
})

function isSafeRelativeInputImage(path) {
  if (typeof path !== 'string' || !path || path.length > 260 || /[\u0000-\u001f:]/.test(path) || path.startsWith('/') || path.startsWith('\\')) {
    return false
  }
  const parts = path.split('/')
  if (!parts.every(seg => seg.length > 0 && seg !== '.' && seg !== '..' && !seg.includes('\\'))) return false
  const leaf = parts.at(-1)
  return /\.(?:png|jpe?g|webp)$/i.test(leaf) || !leaf.includes('.')
}

export function parseLiveJobSnapshot(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return null
  if (typeof job.jobId !== 'string' || !job.jobId || job.jobId.length > 128 || /[\u0000-\u001f]/.test(job.jobId)) return null
  if (job.callId !== undefined && (typeof job.callId !== 'string' || !job.callId || job.callId.length > 128 || /[\u0000-\u001f]/.test(job.callId))) return null
  if (job.taskId !== undefined && !isTaskId(job.taskId)) return null
  if (job.region !== undefined && !taskRegions.includes(job.region)) return null
  if (job.profile !== undefined && !isTaskProfile(job.profile)) return null
  if (!taskStatuses.includes(job.status) || !liveJobStages.includes(job.stage)) return null
  if (job.progress !== undefined && (!Number.isFinite(job.progress) || job.progress < 0 || job.progress > 100)) return null
  if (job.title !== undefined && (typeof job.title !== 'string' || job.title.length > 160)) return null
  if (job.command !== undefined && (typeof job.command !== 'string' || job.command.length > 320)) return null
  if (job.model !== undefined && (typeof job.model !== 'string' || job.model.length > 80)) return null
  if (job.inputImage !== undefined && !isSafeRelativeInputImage(job.inputImage)) return null
  if (job.modelPath !== undefined && (job.status !== 'success' || !isTaskId(job.taskId) || !isTaskModelPath(job.modelPath, job.taskId))) return null
  if (job.previewPath !== undefined && (job.status !== 'success' || !isTaskId(job.taskId) || !isTaskPreviewImagePath(job.previewPath, job.taskId))) return null
  if (job.estimatedCredits !== undefined && (!Number.isFinite(job.estimatedCredits) || job.estimatedCredits < 0)) return null
  if (job.creditsConsumed !== undefined && (!Number.isFinite(job.creditsConsumed) || job.creditsConsumed < 0)) return null
  if (job.fullAccess !== undefined && typeof job.fullAccess !== 'boolean') return null
  if (job.fullAccessSpent !== undefined && (!Number.isFinite(job.fullAccessSpent) || job.fullAccessSpent < 0)) return null
  if (job.error !== undefined && (typeof job.error !== 'string' || job.error.length > 360 || containsUnredactedSecret(job.error))) return null
  if (job.updatedAt !== undefined && (!Number.isFinite(job.updatedAt) || job.updatedAt < 0)) return null
  return job
}

export const taskRecoveryEndpoint = {
  id: '@vastai/tripo-dsh#tripoTasks/resume',
  service: 'tripoTasks', namespace: 'tripoTasks', method: 'resume', invocation: { kind: 'direct' },
  parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: sessionIdCodec }],
  cancellation: { parameter: 'signal' },
  result: recoveryCodec('TaskRecovery', value => {
    if (typeof value?.polling !== 'boolean' || !Array.isArray(value?.tasks) || value.tasks.length > 8
      || value.tasks.some(task => !parseTaskReceipt(task)
        || (task.seq !== undefined && (!Number.isSafeInteger(task.seq) || task.seq < 0)))
      || (value.jobs !== undefined && (!Array.isArray(value.jobs) || value.jobs.length > 16
        || value.jobs.some(job => !parseLiveJobSnapshot(job))))
      || (value.openedPreview !== undefined && (
        !value.openedPreview || typeof value.openedPreview !== 'object' || Array.isArray(value.openedPreview)
        || !isSafeWorkspaceModelPath(value.openedPreview.previewFile)
        || !Number.isSafeInteger(value.openedPreview.nonce) || value.openedPreview.nonce <= 0
      ))) {
      throw new TypeError('Invalid Tripo recovery snapshot.')
    }
    return value
  }),
}

export const textureRemotePackage = '@vastai/tripo-dsh-retexture'
export const accountRemotePackage = '@vastai/tripo-dsh-account'
export const previewModelExtensions = Object.freeze(['glb', 'fbx', 'obj', 'stl'])

export function isRegionalVerificationUrl(url, region) {
  if (typeof url !== 'string' || !taskRegions.includes(region)) return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const expectedHost = region === 'cn' ? 'developers.tripo3d.com' : 'developers.tripo3d.ai'
    return parsed.hostname === expectedHost
  } catch {
    return false
  }
}

function validatePendingLogin(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid pending Tripo sign-in.')
  const isLogged = value.status === 'logged_in'
  const isWaiting = value.status === 'waiting_for_approval'
  if ((!isWaiting && !isLogged) || !taskRegions.includes(value.region)
    || (value.profile !== undefined && !isTaskProfile(value.profile))
    || !isRegionalVerificationUrl(value.verification_url, value.region)
    || typeof value.user_code !== 'string'
    || !Number.isFinite(value.expires_in) || (isWaiting ? value.expires_in <= 0 : value.expires_in < 0)) {
    throw new TypeError('Invalid pending Tripo sign-in payload.')
  }
  return value
}

export const accountErrorCodes = Object.freeze([
  'authInvalid',
  'networkUnreachable',
  'verificationFailed',
  'envOverrideNotice',
])
export const accountProxySources = Object.freeze(['direct', 'system', 'env', 'manual'])

function isRedactedDisplayProxyUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false
  // Never allow unredacted user:pass@ credentials (including @ inside passwords) across the client RPC boundary.
  if (/^https?:\/\/(?!\*{4}:\*{4}@(?![^/?#\s]*@))[^/?#\s]+@/i.test(url)) return false
  try {
    const candidate = url.replace(/^(https?:\/\/)\*{4}:\*{4}@/i, '$1')
    const parsed = new URL(candidate)
    return Boolean(parsed.hostname) && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

const accountStatusCodec = recoveryCodec('AccountStatus', value => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.connected !== 'boolean'
    || (value.region !== undefined && !taskRegions.includes(value.region))
    || (value.source !== undefined && !['env', 'profile'].includes(value.source))
    || (value.hasStoredProfile !== undefined && typeof value.hasStoredProfile !== 'boolean')
    || (value.profile !== undefined && !isTaskProfile(value.profile))
    || (value.maskedKey !== undefined && (typeof value.maskedKey !== 'string' || /^tsk_[A-Za-z0-9_-]{12,}$/.test(value.maskedKey)))
    || (value.balance !== undefined && !Number.isFinite(value.balance))
    || (value.frozen !== undefined && !Number.isFinite(value.frozen))
    || typeof value.topUpUrl !== 'string' || !value.topUpUrl.startsWith('https://')
    || (value.error !== undefined && typeof value.error !== 'string')
    || (value.errorCode !== undefined && !accountErrorCodes.includes(value.errorCode))
    || (value.proxySource !== undefined && !accountProxySources.includes(value.proxySource))
    || (value.proxyUrl !== undefined && !isRedactedDisplayProxyUrl(value.proxyUrl))
    || (value.manualProxyUrl !== undefined && !isRedactedDisplayProxyUrl(value.manualProxyUrl))
    || (value.proxyReachable !== undefined && typeof value.proxyReachable !== 'boolean')
    || (value.pendingLogin !== undefined && !validatePendingLogin(value.pendingLogin))) {
    throw new TypeError('Invalid Tripo account status.')
  }
  return value
})

function accountEndpoint(method, inputCodec, resultCodec) {
  const namespace = 'tripoAccount'
  return {
    id: `${accountRemotePackage}#${namespace}/${method}`,
    service: namespace,
    namespace,
    method,
    invocation: { kind: 'direct' },
    parameters: [{ name: 'input', wire: 'input', source: 'json', codec: inputCodec }],
    cancellation: { parameter: 'signal' },
    result: resultCodec,
  }
}

export const accountEndpoints = [
  accountEndpoint('status', recoveryCodec('AccountStatusInput', value => {
    const obj = value ?? {}
    if (typeof obj !== 'object' || Array.isArray(obj)) throw new TypeError('Invalid account query.')
    if (obj.region !== undefined && !taskRegions.includes(obj.region)) throw new TypeError('Invalid Tripo region.')
    if (obj.profile !== undefined && !isTaskProfile(obj.profile)) throw new TypeError('Invalid Tripo profile.')
    return obj
  }), accountStatusCodec),
  accountEndpoint('signIn', recoveryCodec('AccountSignInInput', value => {
    const obj = value ?? {}
    if (typeof obj !== 'object' || Array.isArray(obj)) throw new TypeError('Invalid sign-in input.')
    if (obj.region !== undefined && !taskRegions.includes(obj.region)) throw new TypeError('Invalid Tripo region.')
    if (obj.profile !== undefined && !isTaskProfile(obj.profile)) throw new TypeError('Invalid Tripo profile.')
    return obj
  }), recoveryCodec('AccountSignInResult', validatePendingLogin)),
  accountEndpoint('saveKey', recoveryCodec('AccountSaveKeyInput', value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || !taskRegions.includes(value.region)
      || typeof value.apiKey !== 'string' || !value.apiKey.trim()
      || (value.profile !== undefined && !isTaskProfile(value.profile))) {
      throw new TypeError('Choose a Tripo site region and enter a valid tsk_ API key.')
    }
    return value
  }), accountStatusCodec),
  accountEndpoint('setProxy', recoveryCodec('AccountSetProxyInput', value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof value.proxyUrl !== 'string' || value.proxyUrl.length > 512
      || (value.region !== undefined && !taskRegions.includes(value.region))
      || (value.profile !== undefined && !isTaskProfile(value.profile))) {
      throw new TypeError('Enter an HTTP(S) proxy URL (e.g. http://127.0.0.1:7897) or leave empty to auto-detect.')
    }
    return value
  }), accountStatusCodec),
  accountEndpoint('signOut', recoveryCodec('AccountSignOutInput', value => {
    const obj = value ?? {}
    if (typeof obj !== 'object' || Array.isArray(obj)) throw new TypeError('Invalid sign-out input.')
    if (obj.profile !== undefined && !isTaskProfile(obj.profile)) throw new TypeError('Invalid Tripo profile.')
    return obj
  }), accountStatusCodec),
]
export const rigBodyTypes = Object.freeze(['biped', 'quadruped', 'hexapod', 'octopod', 'avian', 'serpentine', 'aquatic', 'others'])
export const retargetPresets = Object.freeze({
  biped: Object.freeze(['idle', 'walk', 'run', 'dive', 'climb', 'jump', 'slash', 'shoot', 'hurt', 'fall', 'turn'].map(name => `preset:${name}`)),
  quadruped: Object.freeze(['preset:quadruped:walk']),
  hexapod: Object.freeze(['preset:hexapod:walk']),
  octopod: Object.freeze(['preset:octopod:walk']),
  avian: Object.freeze([]),
  serpentine: Object.freeze(['preset:serpentine:march']),
  aquatic: Object.freeze(['preset:aquatic:march']),
  others: Object.freeze([]),
})

export function isRetargetPreset(preset) {
  return Object.values(retargetPresets).some(presets => presets.includes(preset))
}

export function rigModelForBody(bodyType) {
  return bodyType === 'biped' || bodyType === 'others' ? 'v3.0' : 'v2.5'
}

export function isRetargetRigModel(model, bodyType) {
  return typeof model === 'string' && /^v(?:2\.5|3\.0)(?:-\d{8})?$/.test(model)
    && model.split('-')[0] === rigModelForBody(bodyType)
}

export function workspaceApprovalId(quoteId) {
  return `tripo-workspace-${quoteId}`
}

function validProcessingFields({ operation, bodyType, prompt, preset }, quote = false) {
  if (operation === 'rig') return rigBodyTypes.includes(bodyType) && prompt === undefined && preset === undefined
  if (operation === 'retarget') return isRetargetPreset(preset) && bodyType === undefined && prompt === undefined
  return (operation === undefined || operation === 'texture') && bodyType === undefined && preset === undefined
    && (!quote || (typeof prompt === 'string' && prompt.trim() && prompt.length <= 1000 && !prompt.includes('\0')))
}

export function validateTextureSelection(value, { optional = false, quote = false, target = false } = {}) {
  const allowed = ['sourceTaskId', 'region', 'profile', 'sourceSeq', ...(quote ? ['operation', 'prompt', 'bodyType', 'preset'] : []), ...(target ? ['targetTaskId'] : [])]
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new TypeError('Invalid Tripo texture selection.')
  }
  if (optional && Object.keys(value).length === 0) return value
  if (!isTaskId(value.sourceTaskId) || !taskRegions.includes(value.region)
    || (value.profile !== undefined && !isTaskProfile(value.profile))
    || (value.sourceSeq !== undefined && (!Number.isSafeInteger(value.sourceSeq) || value.sourceSeq < 0))
    || (value.targetTaskId !== undefined && !isTaskId(value.targetTaskId))
    || (quote && !validProcessingFields(value, true))) {
    throw new TypeError('Use an existing Tripo task, its original region and profile, and valid processing parameters.')
  }
  return value
}

const textureVersionsCodec = recoveryCodec('TextureVersions', value => {
  if (!Array.isArray(value?.versions) || (value.source !== undefined && !parseTaskReceipt(value.source))
    || value.versions.some(receipt => !value.source || !parseTaskReceipt(receipt)
      || receipt.sourceTaskId !== value.source.taskId || receipt.region !== value.source.region || receipt.profile !== value.source.profile
      || !validProcessingFields(receipt) || (['rig', 'retarget'].includes(receipt.operation) && !isTaskId(receipt.inputTaskId)))) {
    throw new TypeError('Invalid Tripo model versions.')
  }
  return value
})

function textureEndpoint(method, inputName, inputCodec, result) {
  const namespace = 'tripoTexture'
  return {
    id: `${textureRemotePackage}#${namespace}/${method}`, service: namespace, namespace, method, invocation: { kind: 'direct' },
    parameters: [
      { name: 'sessionId', wire: 'sessionId', source: 'json', codec: sessionIdCodec },
      { name: inputName, wire: inputName, source: 'json', codec: inputCodec },
    ],
    cancellation: { parameter: 'signal' }, result,
  }
}

export const textureEndpoints = [
  textureEndpoint('quote', 'input', recoveryCodec('TextureQuoteInput', value => validateTextureSelection(value, { quote: true })),
    recoveryCodec('TextureQuote', value => {
      if (!isTaskId(value?.quoteId) || !isTaskId(value.sourceTaskId) || !taskRegions.includes(value.region)
        || (value.profile !== undefined && !isTaskProfile(value.profile))
        || !validProcessingFields(value, true) || typeof value.model !== 'string' || typeof value.pricing !== 'string'
        || !Number.isSafeInteger(value.estimatedCredits) || value.estimatedCredits <= 0 || !Number.isSafeInteger(value.expiresAt)) {
        throw new TypeError('Invalid Tripo processing quote.')
      }
      return value
    })),
  textureEndpoint('submit', 'quoteId', recoveryCodec('TextureQuoteId', value => {
    if (!isTaskId(value)) throw new TypeError('An exact Tripo processing quote is required.')
    return value
  }), recoveryCodec('TextureSubmission', value => {
    if (!['queued', 'cancelled', 'expired', 'unavailable', 'alreadyUsed', 'unknown'].includes(value?.status)
      || (value.status === 'queued' && (!parseTaskReceipt(value) || !isTaskId(value.sourceTaskId) || !validProcessingFields(value)))) {
      throw new TypeError('Invalid Tripo processing submission.')
    }
    return value
  })),
  textureEndpoint('versions', 'input', recoveryCodec('TextureVersionsInput', value => validateTextureSelection(value, { optional: true })), textureVersionsCodec),
  textureEndpoint('refresh', 'input', recoveryCodec('TextureRefreshInput', value => validateTextureSelection(value, { optional: true, target: true })), textureVersionsCodec),
]

export function latestTaskReceipt(previous, receipt, recovered = false) {
  if (!previous) return receipt
  const sameIdentity = receipt.taskId === previous.taskId && receipt.region === previous.region && receipt.profile === previous.profile
  const seq = receipt.seq ?? -1
  const previousSeq = previous.seq ?? -1
  if (!sameIdentity) return !recovered && seq > previousSeq ? receipt : previous
  const wasTerminal = terminalTaskStatuses.includes(previous.status)
  const isTerminal = terminalTaskStatuses.includes(receipt.status)
  const hasNewFile = receipt.status === 'success' && !previous.modelPath && isTaskModelPath(receipt.modelPath, receipt.taskId)
  const hasNewPreview = receipt.status === 'success' && !previous.previewPath && isTaskPreviewImagePath(receipt.previewPath, receipt.taskId)
  // Tool cards can mount out of order. Keep the completed state and its file across a pending replay.
  if (seq < previousSeq) {
    if (isTerminal && !wasTerminal && (hasNewFile || (!recovered && !receipt.modelPath))) {
      return { ...receipt, ...(previous.errorCode ? { errorCode: previous.errorCode } : {}), seq: previous.seq }
    }
    if (previous.status === 'success' && (hasNewFile || hasNewPreview)) {
      return {
        ...previous,
        ...(hasNewFile ? { modelPath: receipt.modelPath } : {}),
        ...(hasNewPreview ? { previewPath: receipt.previewPath } : {}),
      }
    }
    return previous
  }
  if (seq === previousSeq && !recovered && !hasNewFile && !hasNewPreview) return previous
  if (wasTerminal && (['queued', 'running'].includes(receipt.status) || (recovered && receipt.status === 'unknown'))) {
    return seq > previousSeq ? { ...previous, seq } : previous
  }
  const baseNext = previous.modelPath && !receipt.modelPath && (receipt.status === 'success'
    || (receipt.status === 'unknown' && receipt.errorCode))
    ? { ...receipt, status: 'success', modelPath: previous.modelPath } : receipt
  const next = (previous.jobId !== undefined && baseNext.jobId === undefined)
    || (previous.callId !== undefined && baseNext.callId === undefined)
    || (previous.previewPath !== undefined && baseNext.previewPath === undefined && baseNext.status === 'success')
    ? {
        ...baseNext,
        ...(previous.jobId !== undefined && baseNext.jobId === undefined ? { jobId: previous.jobId } : {}),
        ...(previous.callId !== undefined && baseNext.callId === undefined ? { callId: previous.callId } : {}),
        ...(previous.previewPath !== undefined && baseNext.previewPath === undefined && baseNext.status === 'success'
          ? { previewPath: previous.previewPath }
          : {}),
      }
    : baseNext
  const keys = Object.keys(next)
  return keys.length === Object.keys(previous).length && keys.every(key => Object.is(next[key], previous[key])) ? previous : next
}

export function readBatchReceipts(content) {
  try {
    const result = JSON.parse(content?.find((entry) => entry.type === 'text')?.text)
    return Array.isArray(result?.tasks) ? result.tasks.map(parseTaskReceipt).filter(Boolean) : []
  } catch {
    return []
  }
}

export function readPassthroughReceipts(content) {
  const text = content?.find((entry) => entry.type === 'text')?.text
  if (typeof text !== 'string') return []
  try {
    const parsed = JSON.parse(text)
    const direct = parseTaskReceipt(parsed)
    if (direct) return [direct]
    const list = Array.isArray(parsed?.receipts) ? parsed.receipts : []
    return list.map(parseTaskReceipt).filter(Boolean)
  } catch {
    return []
  }
}

export function readTripoAssetLine(text) {
  if (typeof text !== 'string') return null
  const line = text.split('\n').find((item) => item.startsWith('tripo-asset '))
  if (!line) return null
  try {
    const value = JSON.parse(line.slice('tripo-asset '.length))
    const receipt = parseTaskReceipt(value)
    if (!receipt?.modelPath) return null
    return {
      ...receipt,
      ...(typeof value.prompt === 'string' && value.prompt.trim() ? { prompt: value.prompt.trim() } : {}),
      ...(typeof value.operation === 'string' ? { operation: value.operation } : {}),
    }
  } catch {
    return null
  }
}

export function readAssetHistory(records) {
  const calls = new Map()
  const commands = new Set()
  const assets = new Map()
  const recordAsset = (receipt, event) => {
    if (!receipt?.modelPath) return
    const key = taskRecoveryKey(receipt)
    const previous = assets.get(key)
    const merged = previous ? latestTaskReceipt(previous, receipt) : receipt
    assets.set(key, {
      ...(typeof previous?.prompt === 'string' ? { prompt: previous.prompt } : {}),
      ...(typeof previous?.operation === 'string' ? { operation: previous.operation } : {}),
      ...merged,
      ...(typeof receipt.prompt === 'string' ? { prompt: receipt.prompt } : {}),
      ...(typeof receipt.operation === 'string' ? { operation: receipt.operation } : {}),
      seq: event.seq,
      time: event.time ?? previous?.time,
    })
  }
  for (const { event } of records) {
    if (event?.type === 'tool/call') {
      if (event.data?.callId !== undefined) calls.set(String(event.data.callId), event.data.name)
    } else if (event?.type === 'tool/result') {
      const message = event.data?.message
      if (!message || message.isError) continue
      const callId = message.source?.callId ?? message.toolCallId
      const name = callId === undefined ? undefined : calls.get(String(callId))
      const receipts = name === batchToolName || name === batchSubmitToolName ? readBatchReceipts(message.content)
        : name === passthroughToolName ? readPassthroughReceipts(message.content)
        : name === taskToolName || name === submitToolName ? [readTaskReceipt(message.content)] : []
      for (const receipt of receipts) recordAsset(receipt, event)
    } else if (event?.type === 'command/run' && event.data?.name === 'tripo' && event.data.commandId !== undefined) {
      commands.add(String(event.data.commandId))
    } else if (event?.type === 'command/done' && event.data?.commandId !== undefined && commands.has(String(event.data.commandId))) {
      const asset = readTripoAssetLine(event.data.text)
      if (asset) recordAsset(asset, event)
    }
  }
  return [...assets.values()]
}

export function workspaceModelPath(address, sessionId, extensions = previewModelExtensions) {
  if (typeof address !== 'string') return null
  const match = /^dsh-resource:\/\/file\/session\/([^/?#]+)\/([^?#]+)(?:[?#].*)?$/.exec(address)
  if (!match) return null
  try {
    if (decodeURIComponent(match[1]) !== sessionId) return null
    const path = match[2].split('/').map(decodeURIComponent).join('/')
    const ext = path.split('.').at(-1)?.toLowerCase()
    return ext && extensions.includes(ext) ? path : null
  } catch {
    return null
  }
}

export function workspaceGlbPath(address, sessionId) {
  return workspaceModelPath(address, sessionId, ['glb'])
}

export async function readWorkspaceModel(readBytes, path, signal, onProgress) {
  const full = await readBytes(path, {}, signal)
  signal.throwIfAborted()
  if (full.ok || full.error?.code !== 'workspace-file/too-large') {
    if (full.ok && full.value?.data instanceof Uint8Array && typeof onProgress === 'function') {
      try { onProgress(full.value.data.byteLength, full.value.data.byteLength) } catch {}
    }
    return full
  }

  // DSH applies separate caps to a complete read and to each native byte window.
  let bytes
  let version
  for (let offset = 0; ; ) {
    const reply = await readBytes(path, { range: { offset } }, signal)
    signal.throwIfAborted()
    if (!reply.ok) return reply
    const chunk = reply.value
    if (!bytes) {
      if (!Number.isSafeInteger(chunk.bytes) || chunk.bytes <= 0) throw new Error('Model size is unavailable')
      if (chunk.bytes > maxModelPreviewBytes) return full
      bytes = new Uint8Array(chunk.bytes)
      version = chunk.version
      if (typeof onProgress === 'function') {
        try { onProgress(0, bytes.byteLength) } catch {}
      }
    }
    const data = chunk.data
    if (!(data instanceof Uint8Array) || data.byteLength === 0 || chunk.offset !== offset
      || chunk.version !== version || chunk.bytes !== bytes.byteLength || offset + data.byteLength > bytes.byteLength) {
      throw new Error('Model changed while being read')
    }
    bytes.set(data, offset)
    offset += data.byteLength
    if (typeof onProgress === 'function') {
      try { onProgress(offset, bytes.byteLength) } catch {}
    }
    if (chunk.eof && offset === bytes.byteLength) return { ok: true, value: { data: bytes, version } }
    if (chunk.eof || offset === bytes.byteLength) throw new Error('Incomplete model read')
  }
}

export function isDemoTaskId(id) {
  return demoTaskIds.includes(id)
}

export function readDemoTaskIds(content) {
  const text = content?.find((entry) => entry.type === 'text')?.text
  if (typeof text !== 'string') return []
  try {
    const ids = JSON.parse(text)
    return Array.isArray(ids) ? [...new Set(ids.filter(isDemoTaskId))] : []
  } catch {
    return []
  }
}

export function registerWorkspaceDemo(ctx) {
  ctx.tools.register({
    name: demoToolName,
    description: 'Show two simulated Tripo 3D tasks in this conversation. Only call when the user asks for the Tripo workspace demo. This uses a bundled sample and makes no generation or billing requests.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'array', items: { type: 'string' } },
      render: (_args, ids) => [{ type: 'text', text: JSON.stringify(ids) }],
    },
    async execute() {
      return [...demoTaskIds]
    },
  })
}
