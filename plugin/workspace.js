export const demoToolName = 'tripo_workspace_demo'
export const demoTaskIds = ['demo-mesh-a', 'demo-mesh-b']
export const taskToolName = 'tripo_task'
export const estimateToolName = 'tripo_estimate'
export const submitToolName = 'tripo_submit'
export const batchToolName = 'tripo_batch'
export const batchSubmitToolName = 'tripo_batch_submit'
export const taskIdPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
export const profilePattern = '^[a-z0-9][a-z0-9_-]{0,31}$'
export const taskRegions = ['cn', 'ov']
export const taskStatuses = ['queued', 'running', 'success', 'failed', 'cancelled', 'banned', 'expired', 'unknown']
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

export const generationModels = Object.freeze(['tripo-v3.1', 'tripo-v3.5', 'tripo-p2'])
export const textureQualities = Object.freeze(['standard', 'detailed', 'extreme'])
export const rigSpecs = Object.freeze(['tripo', 'mixamo', 'actorcore', 'unity', 'unreal', 'vrm'])
export const convertFormats = Object.freeze(['GLTF', 'USDZ', 'FBX', 'OBJ', 'STL', '3MF'])
const assetTools = new Set([taskToolName, submitToolName, batchToolName, batchSubmitToolName])
const labelTools = new Set([estimateToolName, 'tripo_batch_estimate'])
const maxLabels = 64

export function isTaskModelPath(path, taskId) {
  return typeof path === 'string' && path.trim() === path && path.startsWith(`tripo-task-${taskId.slice(0, 8).toLowerCase()}-`)
    && /^tripo-task-[a-f0-9]{8}-[A-Za-z0-9]{6}\/[A-Za-z0-9_.-]+\.glb$/i.test(path)
}

export function isTaskPreviewPath(path, taskId) {
  return typeof path === 'string' && path.trim() === path && path.startsWith(`tripo-task-${taskId.slice(0, 8).toLowerCase()}-`)
    && /^tripo-task-[a-f0-9]{8}-[A-Za-z0-9]{6}\/preview(?:-[0-9]+)?\.(?:png|jpe?g|webp)$/i.test(path)
}

export function isTaskExportPath(path, taskId) {
  return typeof path === 'string' && path.trim() === path && path.startsWith(`tripo-task-${taskId.slice(0, 8).toLowerCase()}-`)
    && /^tripo-task-[a-f0-9]{8}-[A-Za-z0-9]{6}\/[A-Za-z0-9_.-]+\.(?:fbx|obj|stl|gltf|usdz|3mf)$/i.test(path)
}

export function isImagePath(path) {
  return typeof path === 'string' && path.trim() === path && path.length <= 4096 && !path.startsWith('-') && !/[\u0000\r\n]/.test(path)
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

export function parseTaskReceipt(result) {
  if (!isTaskId(result?.taskId)
    || !taskRegions.includes(result.region) || !taskStatuses.includes(result.status)
    || (result.profile !== undefined && !isTaskProfile(result.profile))
    || (result.progress !== undefined && (!Number.isFinite(result.progress) || result.progress < 0 || result.progress > 100))
    || (result.modelPath !== undefined && (result.status !== 'success' || !isTaskModelPath(result.modelPath, result.taskId)))
    || (result.previewPath !== undefined && (result.status !== 'success' || !isTaskPreviewPath(result.previewPath, result.taskId)))
    || (result.exportPath !== undefined && (result.status !== 'success' || !isTaskExportPath(result.exportPath, result.taskId)))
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

export const taskRecoveryEndpoint = {
  id: '@vastai/tripo-dsh#tripoTasks/resume',
  service: 'tripoTasks', namespace: 'tripoTasks', method: 'resume', invocation: { kind: 'direct' },
  parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: sessionIdCodec }],
  cancellation: { parameter: 'signal' },
  result: recoveryCodec('TaskRecovery', value => {
    if (typeof value?.polling !== 'boolean' || !Array.isArray(value?.tasks) || value.tasks.length > 8
      || value.tasks.some(task => !parseTaskReceipt(task)
        || (task.seq !== undefined && (!Number.isSafeInteger(task.seq) || task.seq < 0)))) {
      throw new TypeError('Invalid Tripo recovery snapshot.')
    }
    return value
  }),
}

export const textureRemotePackage = '@vastai/tripo-dsh-retexture'
export const nextStepAction = 'tripo_next_step'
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

function validImagePaths(images) {
  return Array.isArray(images) && images.length >= 1 && images.length <= 4 && images.every(isImagePath)
}

function validPrompt(prompt) {
  return typeof prompt === 'string' && Boolean(prompt.trim()) && prompt.length <= 1000 && !prompt.includes('\0')
}

function validProcessingFields(value, quote = false) {
  const { operation, bodyType, prompt, preset, quality, spec, faceLimit, format } = value
  if (operation === 'rig') {
    return rigBodyTypes.includes(bodyType) && prompt === undefined && preset === undefined
      && (spec === undefined || (bodyType === 'biped' && rigSpecs.includes(spec)))
  }
  if (operation === 'retarget') return isRetargetPreset(preset) && bodyType === undefined && prompt === undefined && spec === undefined
  if (operation === 'decimate') {
    return prompt === undefined && bodyType === undefined && preset === undefined && spec === undefined
      && Number.isSafeInteger(faceLimit) && faceLimit >= 500 && faceLimit <= 20000
  }
  if (operation === 'segment') return prompt === undefined && bodyType === undefined && preset === undefined && spec === undefined && faceLimit === undefined && format === undefined
  if (operation === 'convert') return prompt === undefined && bodyType === undefined && preset === undefined && spec === undefined && convertFormats.includes(format)
  if (operation === 'generate') {
    const namedModel = value.model === undefined || (typeof value.model === 'string' && value.model.length > 0 && value.model.length <= 64)
    return quote && bodyType === undefined && preset === undefined && namedModel
      && (validPrompt(prompt) || validImagePaths(value.images))
      && (value.texture === undefined || typeof value.texture === 'boolean')
      && (value.images === undefined || validImagePaths(value.images))
      && (prompt === undefined || validPrompt(prompt))
  }
  return (operation === undefined || operation === 'texture') && bodyType === undefined && preset === undefined
    && (quality === undefined || textureQualities.includes(quality))
    && (!quote || validPrompt(prompt))
}

export function validateTextureSelection(value, { optional = false, quote = false, target = false } = {}) {
  if (value?.operation === 'generate') {
    const generateKeys = ['operation', 'prompt', 'model', 'texture', 'region', 'profile', 'images']
    if (!quote || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !generateKeys.includes(key))
      || !validProcessingFields(value, true)
      || (value.region !== undefined && !taskRegions.includes(value.region))
      || (value.profile !== undefined && !isTaskProfile(value.profile))) {
      throw new TypeError('Enter a prompt of at most 1000 characters to generate a model.')
    }
    return value
  }
  const allowed = ['sourceTaskId', 'region', 'profile', 'sourceSeq', ...(quote ? ['operation', 'prompt', 'bodyType', 'preset', 'quality', 'spec', 'faceLimit', 'format'] : []), ...(target ? ['targetTaskId'] : [])]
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
      || !validProcessingFields(receipt) || (['rig', 'retarget', 'decimate', 'segment', 'convert'].includes(receipt.operation) && !isTaskId(receipt.inputTaskId)))
    || (value.models !== undefined && (!Array.isArray(value.models) || value.models.length > 64 || value.models.some(item => !parseTaskReceipt(item))))) {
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
      const generate = value?.operation === 'generate'
      if (!isTaskId(value?.quoteId) || (generate ? value.sourceTaskId !== undefined : !isTaskId(value.sourceTaskId))
        || !taskRegions.includes(value.region)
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
    const generate = value?.operation === 'generate'
    if (!['queued', 'cancelled', 'expired', 'unavailable', 'alreadyUsed', 'unknown'].includes(value?.status)
      || (value.status === 'queued' && (!parseTaskReceipt(value)
        || (generate ? value.sourceTaskId !== undefined || !validProcessingFields({ ...value, operation: 'generate' }, true) : (!isTaskId(value.sourceTaskId) || !validProcessingFields(value)))))) {
      throw new TypeError('Invalid Tripo processing submission.')
    }
    return value
  })),
  textureEndpoint('versions', 'input', recoveryCodec('TextureVersionsInput', value => validateTextureSelection(value, { optional: true })), textureVersionsCodec),
  textureEndpoint('refresh', 'input', recoveryCodec('TextureRefreshInput', value => validateTextureSelection(value, { optional: true, target: true })), textureVersionsCodec),
]

function withKeptFiles(chosen, fallback) {
  if (!fallback) return chosen
  let next = chosen
  for (const key of ['previewPath', 'exportPath']) {
    if (!next[key] && fallback[key] && next.status === 'success') next = { ...next, [key]: fallback[key] }
  }
  return next
}

export function latestTaskReceipt(previous, receipt, recovered = false) {
  if (!previous) return receipt
  const sameIdentity = receipt.taskId === previous.taskId && receipt.region === previous.region && receipt.profile === previous.profile
  const seq = receipt.seq ?? -1
  const previousSeq = previous.seq ?? -1
  if (!sameIdentity) return !recovered && seq > previousSeq ? receipt : previous
  const wasTerminal = terminalTaskStatuses.includes(previous.status)
  const isTerminal = terminalTaskStatuses.includes(receipt.status)
  const hasNewFile = receipt.status === 'success' && !previous.modelPath && isTaskModelPath(receipt.modelPath, receipt.taskId)
  // Tool cards can mount out of order. Keep the completed state and its file across a pending replay.
  if (seq < previousSeq) {
    if (isTerminal && !wasTerminal && (hasNewFile || (!recovered && !receipt.modelPath))) {
      return withKeptFiles({ ...receipt, ...(previous.errorCode ? { errorCode: previous.errorCode } : {}), seq: previous.seq }, previous)
    }
    return previous.status === 'success' && hasNewFile ? withKeptFiles({ ...previous, modelPath: receipt.modelPath }, receipt) : previous
  }
  if (seq === previousSeq && !recovered && !hasNewFile) return previous
  if (wasTerminal && (['queued', 'running'].includes(receipt.status) || (recovered && receipt.status === 'unknown'))) {
    return seq > previousSeq ? { ...previous, seq } : previous
  }
  const next = previous.modelPath && !receipt.modelPath && (receipt.status === 'success'
    || (receipt.status === 'unknown' && receipt.errorCode))
    ? withKeptFiles({ ...receipt, status: 'success', modelPath: previous.modelPath }, previous) : withKeptFiles(receipt, previous)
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

export function emptyTripoAssets() {
  const assets = []
  return { calls: {}, commands: {}, labels: {}, assets, view: { assets } }
}

function readJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function assetLabel(value) {
  const label = {}
  if (typeof value?.operation === 'string') label.operation = value.operation
  if (typeof value?.prompt === 'string' && value.prompt.trim()) label.prompt = value.prompt.trim()
  return Object.keys(label).length ? label : undefined
}

function withoutLabel(labels, key) {
  return Object.fromEntries(Object.entries(labels).filter(([name]) => name !== key))
}

// Labels wait under a quote or batch item, then under the submit call, until the task's download arrives.
function addLabels(state, entries) {
  const added = entries.filter(([, label]) => label)
  if (!added.length) return state
  return { ...state, labels: Object.fromEntries(Object.entries({ ...state.labels, ...Object.fromEntries(added) }).slice(-maxLabels)) }
}

function moveLabel(state, from, to) {
  const label = typeof from === 'string' && Object.hasOwn(state.labels, from) ? state.labels[from] : undefined
  return label ? addLabels({ ...state, labels: withoutLabel(state.labels, from) }, [[to, label]]) : state
}

function estimateLabels(result) {
  if (isTaskId(result?.quoteId)) return [[result.quoteId, assetLabel(result)]]
  if (!isTaskId(result?.batchId) || !Array.isArray(result.items)) return []
  return result.items.map((item, index) => [`${result.batchId}/${index + 1}`, assetLabel({ operation: 'generate', prompt: item?.prompt })])
}

function addAsset(state, asset) {
  const key = taskRecoveryKey(asset)
  const index = state.assets.findIndex(item => taskRecoveryKey(item) === key)
  const previous = index === -1 ? undefined : state.assets[index]
  const merged = previous ? latestTaskReceipt(previous, asset) : asset
  const nextAsset = { ...state.labels[key], ...assetLabel(previous), ...merged, time: asset.time ?? previous?.time, seq: asset.seq ?? merged.seq }
  const next = state.labels[key] ? { ...state, labels: withoutLabel(state.labels, key) } : state
  if (previous && JSON.stringify(previous) === JSON.stringify(nextAsset)) return next
  const assets = previous ? next.assets.map((item, itemIndex) => itemIndex === index ? nextAsset : item) : [...next.assets, nextAsset]
  return { ...next, assets, view: { assets } }
}

export function readTripoAssetLine(text) {
  if (typeof text !== 'string') return null
  const line = text.split('\n').find(item => item.startsWith('tripo-asset '))
  if (!line) return null
  try {
    const value = JSON.parse(line.slice('tripo-asset '.length))
    const receipt = parseTaskReceipt(value)
    if (!receipt?.modelPath && !receipt?.exportPath) return null
    return { ...receipt, ...(typeof value.prompt === 'string' ? { prompt: value.prompt } : {}), ...(typeof value.operation === 'string' ? { operation: value.operation } : {}) }
  } catch {
    return null
  }
}

export function foldTripoAssetEvent(state, event) {
  if (!event || typeof event.type !== 'string') return state
  if (event.type === 'tool/call') {
    const id = event.data?.callId
    if (id === undefined) return state
    const next = state.calls[id] === event.data.name ? state : { ...state, calls: { ...state.calls, [id]: event.data.name } }
    return event.data.name === submitToolName ? moveLabel(next, readJson(event.data.arguments)?.quoteId, id) : next
  }
  if (event.type === 'tool/result') {
    const message = event.data?.message
    if (!message || message.isError) return state
    const callId = message.source?.callId ?? message.toolCallId
    const name = state.calls[callId]
    if (labelTools.has(name)) return addLabels(state, estimateLabels(readJson(message.content?.find(entry => entry.type === 'text')?.text)))
    if (!assetTools.has(name)) return state
    const receipts = name === batchToolName || name === batchSubmitToolName ? readBatchReceipts(message.content) : [readTaskReceipt(message.content)]
    let labeled = state
    if (name === submitToolName && receipts[0]) labeled = moveLabel(labeled, callId, taskRecoveryKey(receipts[0]))
    if (name === batchSubmitToolName) {
      const result = readJson(message.content?.find(entry => entry.type === 'text')?.text)
      for (const task of Array.isArray(result?.tasks) ? result.tasks : []) {
        if (parseTaskReceipt(task)) labeled = moveLabel(labeled, `${result.batchId}/${task.index}`, taskRecoveryKey(task))
      }
    }
    return receipts.reduce((next, receipt) => receipt?.modelPath || receipt?.exportPath
      ? addAsset(next, { ...receipt, seq: event.seq, time: event.time }) : next, labeled)
  }
  if (event.type === 'command/run' && event.data?.name === 'tripo' && event.data.commandId !== undefined) {
    if (state.commands[event.data.commandId]) return state
    return { ...state, commands: { ...state.commands, [event.data.commandId]: true } }
  }
  if (event.type === 'command/done' && state.commands[event.data?.commandId]) {
    const asset = readTripoAssetLine(event.data.text)
    return asset ? addAsset(state, { ...asset, seq: event.seq, time: event.time }) : state
  }
  return state
}

export function parseTripoAssetState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.assets) || value.assets.length > 256) {
    throw new TypeError('Invalid Tripo asset projection.')
  }
  const assets = value.assets.map(item => {
    const receipt = parseTaskReceipt(item)
    if (!receipt?.modelPath && !receipt?.exportPath) throw new TypeError('Invalid Tripo asset projection.')
    return { ...receipt, ...(Number.isFinite(item.time) ? { time: item.time } : {}), ...(Number.isSafeInteger(item.seq) ? { seq: item.seq } : {}),
      ...(typeof item.prompt === 'string' ? { prompt: item.prompt } : {}), ...(typeof item.operation === 'string' ? { operation: item.operation } : {}) }
  })
  const calls = {}
  if (value.calls && typeof value.calls === 'object' && !Array.isArray(value.calls)) {
    for (const [key, name] of Object.entries(value.calls)) if (typeof name === 'string' && (assetTools.has(name) || labelTools.has(name))) calls[key] = name
  }
  const commands = {}
  if (value.commands && typeof value.commands === 'object' && !Array.isArray(value.commands)) {
    for (const [key, seen] of Object.entries(value.commands)) if (seen === true) commands[key] = true
  }
  const labels = {}
  if (value.labels && typeof value.labels === 'object' && !Array.isArray(value.labels)) {
    for (const [key, item] of Object.entries(value.labels).slice(-maxLabels)) {
      const label = assetLabel(item)
      if (label) labels[key] = label
    }
  }
  return { calls, commands, labels, assets, view: { assets } }
}

export function registerAssetProjection(ctx) {
  ctx.effect(() => ctx.sessionProjections.register({
    key: 'tripoAssets',
    stateVersion: 1,
    stateSchema: { parse: parseTripoAssetState },
    init: emptyTripoAssets,
    apply: foldTripoAssetEvent,
    wire: {
      viewSchema: { parse: value => (value && Array.isArray(value.assets) ? value : { assets: [] }) },
      view: state => state.view,
    },
  }))
}

export function readAssetHistory(records) {
  return records.reduce((state, record) => foldTripoAssetEvent(state, record?.event), emptyTripoAssets()).assets
}

export function workspaceGlbPath(address, sessionId) {
  if (typeof address !== 'string') return null
  const match = /^dsh-resource:\/\/file\/session\/([^/?#]+)\/([^?#]+)(?:[?#].*)?$/.exec(address)
  if (!match) return null
  try {
    if (decodeURIComponent(match[1]) !== sessionId) return null
    const path = match[2].split('/').map(decodeURIComponent).join('/')
    return /\.glb$/i.test(path) ? path : null
  } catch {
    return null
  }
}

export async function readWorkspaceModel(readBytes, path, signal) {
  const full = await readBytes(path, {}, signal)
  signal.throwIfAborted()
  if (full.ok || full.error?.code !== 'workspace-file/too-large') return full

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
    }
    const data = chunk.data
    if (!(data instanceof Uint8Array) || data.byteLength === 0 || chunk.offset !== offset
      || chunk.version !== version || chunk.bytes !== bytes.byteLength || offset + data.byteLength > bytes.byteLength) {
      throw new Error('Model changed while being read')
    }
    bytes.set(data, offset)
    offset += data.byteLength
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
