import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import en from '../plugin/locale/en.json'
import zh from '../plugin/locale/zh.json'
import {
  accountEndpoints, accountRemotePackage, batchSubmitToolName, batchToolName, demoToolName,
  isDemoTaskId, latestTaskReceipt, passthroughToolName, previewModelExtensions, readBatchReceipts,
  readDemoTaskIds, readPassthroughReceipts, readTaskReceipt, readWorkspaceModel, retargetPresets,
  submitToolName, taskRecoveryEndpoint, taskRecoveryKey, taskToolName, textureEndpoints,
  textureRemotePackage, workspaceApprovalId, workspaceModelPath,
} from '../plugin/workspace.js'
import cube from './meshopt-cube.glb'
import fox from './fox.glb'
import { registerAssetLibrary } from './assets.jsx'
import {
  notifyTripoAccountChanged,
  registerCreatorClient,
  resolveAccountBadgeInfo,
  setTripoAccountApi,
  TripoLangSwitch,
  useTripoAccount,
  useTripoTranslate,
} from './creator.jsx'
import { FullscreenApproval, ModelOperationForm, motionLabel, useTextureVersions } from './retexture.jsx'

let viewerModule
/** Load the self-contained three.js viewer chunk once, the first time a model is shown. */
function loadViewer() {
  return viewerModule ??= require.async('./client.viewer.js').catch((error) => {
    viewerModule = undefined
    throw error
  })
}

const tabId = '@vastai/tripo-dsh/workspace'
const tabKind = 'tripo-workspace'
const namespace = 'tripoWorkspace'
const documentId = '@vastai/tripo-dsh/model'
const empty = { ids: [], selected: undefined, tasks: new Map(), recoveryEpoch: 0 }
const sessions = new Map()
const listeners = new Set()
const autoOpenedTasks = new Set()

const ONBOARDING_SCENARIOS = [
  { id: 'character', titleKey: 'scenarioCharacterTitle', descKey: 'scenarioCharacterDesc', draftKey: 'scenarioCharacterDraft' },
  { id: 'prop', titleKey: 'scenarioPropTitle', descKey: 'scenarioPropDesc', draftKey: 'scenarioPropDraft' },
  { id: 'image', titleKey: 'scenarioImageTitle', descKey: 'scenarioImageDesc', draftKey: 'scenarioImageDraft' },
  { id: 'print', titleKey: 'scenarioPrintTitle', descKey: 'scenarioPrintDesc', draftKey: 'scenarioPrintDraft' },
]

function workspaceFor(sessionId) {
  if (sessions.has(sessionId)) return sessions.get(sessionId)
  let state = empty
  try {
    const saved = JSON.parse(localStorage.getItem(`${tabId}/${sessionId}`))
    const ids = Array.isArray(saved?.ids) ? saved.ids.filter(isDemoTaskId) : []
    state = { ...empty, ids, selected: ids.includes(saved?.selected) ? saved.selected : undefined }
  } catch {
    // The session can still use the in-memory selection if storage is unavailable.
  }
  sessions.set(sessionId, state)
  return state
}

function remember(sessionId, taskIds, taskId, receipt, recovered = false) {
  const current = workspaceFor(sessionId)
  const key = receipt && taskRecoveryKey(receipt)
  const ids = [...new Set([...current.ids, ...(key ? [key] : taskIds)])]
  const selection = taskId && (key ?? taskId)
  const selected = ids.includes(selection) ? selection : current.selected
  let tasks = current.tasks
  if (receipt) {
    const previous = tasks.get(key)
    const latest = latestTaskReceipt(previous, receipt, recovered)
    if (latest !== previous) tasks = new Map(tasks).set(key, latest)
  }
  if (ids.length === current.ids.length && selected === current.selected && tasks === current.tasks) return
  const state = { ids, selected, tasks, recoveryEpoch: current.recoveryEpoch ?? 0 }
  sessions.set(sessionId, state)
  try {
    const demoIds = ids.filter(isDemoTaskId)
    localStorage.setItem(`${tabId}/${sessionId}`, JSON.stringify({ ids: demoIds, selected: demoIds.includes(selected) ? selected : undefined }))
  } catch {
    // Navigation remains available without persistence.
  }
  for (const listener of listeners) listener()
}

function pokeRecovery(sessionId) {
  if (!sessionId) return
  const current = workspaceFor(sessionId)
  sessions.set(sessionId, { ...current, recoveryEpoch: (current.recoveryEpoch ?? 0) + 1 })
  for (const listener of listeners) listener()
}

function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function insertDraftPrompt(inputActions, hasDraft, text) {
  if (!inputActions || typeof inputActions.captureInsertion !== 'function') return false
  const span = inputActions.captureInsertion()
  return Boolean(inputActions.insertText(hasDraft ? `\n\n${text}\n\n` : text, { ...span, start: span.end }))
}

function SessionTaskRecovery({ sessionId, resume, openTask }) {
  const { tasks, recoveryEpoch } = useSyncExternalStore(subscribe, () => workspaceFor(sessionId))
  const pending = [...tasks.values()].filter(task => ['queued', 'running'].includes(task.status)).map(taskRecoveryKey).join(',')
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer
    let failures = 0
    let warmupLeft = recoveryEpoch > 0 ? 5 : 0
    async function refresh() {
      let delay = 5000
      try {
        const reply = await resume(sessionId, signal)
        if (signal.aborted) return
        if (!reply.ok) throw new Error('Task recovery unavailable')
        let sawTerminal = false
        for (const receipt of reply.value.tasks) {
          const autoKey = `${sessionId}/${taskRecoveryKey(receipt)}`
          const prevStatus = workspaceFor(sessionId).tasks.get(taskRecoveryKey(receipt))?.status
          const hadModel = Boolean(workspaceFor(sessionId).tasks.get(taskRecoveryKey(receipt))?.modelPath)
          remember(sessionId, [receipt.taskId], undefined, receipt, true)
          if (receipt.status !== prevStatus && ['success', 'failed', 'cancelled'].includes(receipt.status)) {
            sawTerminal = true
          }
          if (receipt.status === 'success' && receipt.modelPath && !hadModel && !autoOpenedTasks.has(autoKey)) {
            autoOpenedTasks.add(autoKey)
            openTask?.(receipt)
          }
        }
        if (sawTerminal) notifyTripoAccountChanged()
        failures = 0
        if (!reply.value.polling) {
          if (warmupLeft <= 0) return
          warmupLeft -= 1
          delay = 2500
        } else {
          warmupLeft = 0
        }
      } catch {
        if (signal.aborted || ++failures > 2) return
      }
      timer = setTimeout(refresh, delay)
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [sessionId, resume, openTask, pending, recoveryEpoch])
  return null
}

function ModelPreview({ bytes, format, t, comparisonView }) {
  const container = useRef(null)
  const viewer = useRef(null)
  const playToggle = useRef(null)
  const [result, setResult] = useState(null)
  const [clay, setClay] = useState(false)
  const [wireframe, setWireframe] = useState(false)
  const [skeletonVisible, setSkeletonVisible] = useState(false)
  const [clipIndex, setClipIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [loop, setLoop] = useState(true)
  const [playMode, setPlayMode] = useState(false)
  const prefsRef = useRef({ clay: false, wireframe: false, loop: true })
  prefsRef.current = { clay, wireframe, loop }

  useEffect(() => {
    let disposed = false
    setResult(null)
    setSkeletonVisible(false)
    setClipIndex(0)
    setPlaying(false)
    setPlayMode(false)
    loadViewer().then(({ createGlbViewer }) => {
      if (disposed) return
      viewer.current = createGlbViewer(container.current, {
        onPlaybackChange(playing) {
          if (!disposed) setPlaying(playing)
        },
        onPlayModeChange(enabled, { restoreFocus } = {}) {
          if (disposed) return
          setPlayMode(enabled)
          if (!enabled && restoreFocus) playToggle.current?.focus({ preventScroll: true })
        },
      })
      const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer
      return viewer.current.load(buffer, { view: comparisonView?.current, format }).then((stats) => {
        if (disposed) return
        if (prefsRef.current.clay) viewer.current?.setClay?.(true)
        if (prefsRef.current.wireframe) viewer.current?.setWireframe(true)
        viewer.current?.setLoop(prefsRef.current.loop)
        setResult(stats)
      })
    }).catch(() => {
      if (!disposed) setResult('error')
    })
    return () => {
      disposed = true
      const view = comparisonView && viewer.current?.captureView()
      if (view) comparisonView.current = view
      viewer.current?.dispose()
      viewer.current = null
    }
  }, [bytes, format, comparisonView])

  const ready = result !== null && result !== 'error'
  return <>
    <div ref={container} className="tripo-dsh-canvas" data-play-mode={playMode} aria-label={t('preview')} />
    <p role="status">
      {ready
        ? t(result.format && result.format !== 'GLB' ? 'modelStatsFormat' : 'modelStats', result)
        : t(result === 'error' ? 'previewFailed' : 'loading')}
    </p>
    {ready && result.boneCount > 0 && <p>{t('skeletonStats', { count: result.boneCount })}
      {!result.clips.length && ` · ${t('noAnimationClips')}`}</p>}
    <div className="tripo-dsh-controls">
      {!playMode && <>
        <button type="button" aria-pressed={clay} disabled={!ready} onClick={() => {
          viewer.current?.setClay?.(!clay)
          setClay(!clay)
        }}>{t('clayMode')}</button>
        <button type="button" aria-pressed={wireframe} disabled={!ready} onClick={() => {
          viewer.current?.setWireframe(!wireframe)
          setWireframe(!wireframe)
        }}>{t('wireframe')}</button>
        {ready && result.boneCount > 0 && <button type="button" aria-pressed={skeletonVisible} onClick={() => {
          viewer.current?.setSkeletonVisible(!skeletonVisible)
          setSkeletonVisible(!skeletonVisible)
        }}>{t('showSkeleton')}</button>}
        <button type="button" disabled={!ready} onClick={() => viewer.current?.reset()}>{t('reset')}</button>
      </>}
      {ready && result.canPlay && <button ref={playToggle} type="button" onPointerDown={(event) => {
        if (playMode) event.preventDefault()
      }} onClick={() => {
        viewer.current?.setPlayMode(!playMode)
      }}>{t(playMode ? 'exitPlayMode' : 'playMode')}</button>}
    </div>
    {playMode && <p>{t('playKeys')}</p>}
    {!playMode && ready && result.clips.length > 0 && <div className="tripo-dsh-controls tripo-dsh-animation">
      <label>
        {t('animationClip')}
        <select value={clipIndex} onChange={(event) => {
          const index = Number(event.target.value)
          viewer.current?.selectClip(index)
          setClipIndex(index)
        }}>
          {result.clips.map((clip, index) => <option key={index} value={index}>
            {clip.name || t('unnamedClip', { number: index + 1 })}
          </option>)}
        </select>
      </label>
      <button type="button" onClick={() => viewer.current?.setPlaying(!playing)}>{t(playing ? 'pause' : 'play')}</button>
      <label>
        <input type="checkbox" checked={loop} onChange={(event) => {
          const enabled = event.target.checked
          viewer.current?.setLoop(enabled)
          setLoop(enabled)
        }} />
        {t('loop')}
      </label>
    </div>}
  </>
}

function FilePreview({ path, readFile, t, documentLoad, comparisonView, modelCache }) {
  const [result, setResult] = useState(() => modelCache?.get(path) ?? null)
  const format = path?.split('.').at(-1)?.toLowerCase()
  useEffect(() => {
    if (modelCache?.get(path)?.bytes.byteLength) return
    const controller = new AbortController()
    async function load() {
      try {
        const reply = await readWorkspaceModel(readFile, path, controller.signal)
        if (controller.signal.aborted) return
        if (reply.ok && reply.value.data instanceof Uint8Array) {
          const model = { bytes: reply.value.data }
          if (modelCache) {
            if (modelCache.size >= 2) modelCache.delete(modelCache.keys().next().value)
            modelCache.set(path, model)
          }
          setResult(model)
          documentLoad?.loaded(reply.value.version)
        } else {
          setResult({ error: reply.error?.code === 'workspace-file/too-large' ? 'previewTooLarge' : 'fileUnavailable' })
          documentLoad?.failed()
        }
      } catch {
        if (!controller.signal.aborted) {
          setResult({ error: 'fileUnavailable' })
          documentLoad?.failed()
        }
      }
    }
    void load()
    return () => controller.abort()
  }, [path, readFile, modelCache])
  return result?.bytes ? <ModelPreview bytes={result.bytes} format={format} t={t} comparisonView={comparisonView} />
    : <p role="status">{t(result?.error ?? 'loading')}</p>
}

function DocumentModel({ content, resourceAddress, sessionId, readFile, scrollportRef, t: dshT }) {
  const { t } = useTripoTranslate(dshT)
  const path = workspaceModelPath(resourceAddress, sessionId)
  useEffect(() => {
    if (!path && content.kind === 'renderer') content.failed()
  }, [content, path])
  if (!path || content.kind !== 'renderer') return <p role="status">{t('fileUnavailable')}</p>
  return <section ref={scrollportRef} className="tripo-dsh-panel">
    <FilePreview key={`${resourceAddress}/${content.revision}`} path={path} readFile={readFile} t={t} documentLoad={content} />
  </section>
}

function TaskActions({ task, inputActions, useInput, t, canContinue, inlineOperations }) {
  const [notice, setNotice] = useState(null)
  const hasDraft = useInput ? useInput((input) => Boolean(input.draft)) : false
  const insert = (operation) => {
    const details = { id: task.taskId, region: task.region, profile: task.profile ?? t('defaultProfile') }
    const draft = t(operation, details)
    const added = insertDraftPrompt(inputActions, hasDraft, draft)
    setNotice(added ? 'draftReady' : 'draftBusy')
  }
  return <>
    <div className="tripo-dsh-controls">
      <button type="button" onClick={() => insert('queryDraft')}>{t('checkTask')}</button>
      {canContinue && <>
        <button type="button" onClick={() => insert('continueDraft')}>{t('continueWithAsset')}</button>
        {!inlineOperations && <>
          <button type="button" onClick={() => insert('rigDraft')}>{t('continueRigging')}</button>
          <button type="button" onClick={() => insert('retextureDraft')}>{t('retexture')}</button>
        </>}
      </>}
    </div>
    {notice && <p role="status">{t(notice)}</p>}
  </>
}

function taskStatus(task, t) {
  const label = t(`status_${task.status}`)
  return typeof task.progress === 'number' && task.status === 'running' ? `${label} · ${task.progress}%` : label
}

function WorkspaceAccountCapsule({ accountApi: explicitAccountApi, t, lang, setLang }) {
  const { loading, status, accountApi, refresh } = useTripoAccount(explicitAccountApi)
  if (!accountApi) return <TripoLangSwitch lang={lang} setLang={setLang} label={t('uiLangSwitchLabel')} />
  const topUpUrl = status?.topUpUrl ?? 'https://developers.tripo3d.ai'
  const badge = resolveAccountBadgeInfo({ loading, status, t, variant: 'capsule' })
  return <div className="tripo-dsh-capsule-bar">
    <span className="tripo-dsh-badge" data-connected={badge.connected} data-state={badge.tone}>
      {badge.label}
    </span>
    <a className="tripo-dsh-link-btn" href={topUpUrl} target="_blank" rel="noopener noreferrer">
      {t('capsuleTopUp')}
    </a>
    <button type="button" disabled={loading} onClick={refresh} title={t('accountRefresh')}>
      {t('assetRefresh')}
    </button>
    <TripoLangSwitch lang={lang} setLang={setLang} label={t('uiLangSwitchLabel')} />
  </div>
}

function WorkspaceOnboarding({ sessionId, tab, inputActions, useInput, t }) {
  const [notice, setNotice] = useState(null)
  const hasDraft = useInput ? useInput((input) => Boolean(input.draft)) : false
  const handleScenario = (draftKey) => {
    const added = insertDraftPrompt(inputActions, hasDraft, t(draftKey))
    setNotice(added ? 'draftReady' : 'draftBusy')
  }
  const openBundledSample = () => {
    remember(sessionId, ['demo-mesh-b', 'demo-mesh-a'], 'demo-mesh-b')
    tab.actions.openTab(tabKind, { params: { taskId: 'demo-mesh-b', taskKey: 'demo-mesh-b' } })
  }
  return <div className="tripo-dsh-onboarding">
    <div className="tripo-dsh-result">
      <h3>{t('onboardingTitle')}</h3>
      <p>{t('onboardingSubtitle')}</p>
      <div className="tripo-dsh-controls">
        <button type="button" onClick={openBundledSample}>{t('previewBundledSample')}</button>
      </div>
    </div>
    <div className="tripo-dsh-scenario-grid">
      {ONBOARDING_SCENARIOS.map((item) => (
        <article key={item.id} className="tripo-dsh-result tripo-dsh-scenario-card">
          <h3>{t(item.titleKey)}</h3>
          <p>{t(item.descKey)}</p>
          <button type="button" onClick={() => handleScenario(item.draftKey)}>{t('tryScenario')}</button>
        </article>
      ))}
    </div>
    {notice && <p role="status">{t(notice)}</p>}
  </div>
}

function AssetWorkspace({ task, sessionId, tab, textureApi, submitQuote, readFile, inputActions, useInput, t }) {
  const [revision, setRevision] = useState(0)
  const [versionId, setVersionId] = useState('')
  const [preview, setPreview] = useState(null)
  const [fileError, setFileError] = useState(false)
  const view = useRef(null)
  const [modelCache] = useState(() => new Map())
  const group = useTextureVersions(textureApi, sessionId, task, revision, versionId)
  const source = group.source ?? task
  const child = group.versions.find(v => v.taskId === (versionId || task.taskId)) ?? (versionId ? undefined : group.versions.at(-1))
  const downloadedVersion = id => group.versions.find(v => v.taskId === id && v.modelPath)
  const active = downloadedVersion(preview?.id) ?? downloadedVersion(preview?.previousId) ?? source
  const hasRig = group.versions.some(v => v.operation === 'rig')
  const versionLabel = v => v.operation === 'retarget' ? t('motionResult', { motion: motionLabel(v.preset, t) })
    : t(v.operation === 'rig' ? 'rigResult' : 'textureResult')
  const openedChild = group.versions.some(v => v.taskId === task.taskId)
  useEffect(() => {
    if (openedChild) {
      setVersionId(task.taskId)
      setPreview({ id: task.taskId })
    }
  }, [openedChild, task.taskId, tab.navigation?.revision])

  function showVersion(id) {
    setPreview({ id, previousId: active.taskId })
  }

  function onSubmitted(id, showResult) {
    setVersionId(id)
    if (showResult) showVersion(id)
    else setPreview(null)
    setRevision(current => current + 1)
  }
  const openFile = () => {
    const path = active.modelPath.split('/').map(encodeURIComponent).join('/')
    try {
      tab.actions.openResource(`dsh-resource://file/session/${encodeURIComponent(sessionId)}/${path}`)
      setFileError(false)
    } catch { setFileError(true) }
  }
  return <>
    <strong>{active.taskId}</strong>
    <p>{taskStatus(active, t)}</p>
    {active.errorCode && <p>{t(`error_${active.errorCode}`)}</p>}
    {child && <section aria-label={t('textureCompare')}>
      <h3>{t('textureCompare')}</h3>
      {group.versions.length > 1 && <label>{t(hasRig ? 'modelVersion' : 'textureVersion')} <select value={child.taskId} onChange={e => {
        setVersionId(e.target.value); showVersion(e.target.value)
      }}>{group.versions.map(v => <option key={v.taskId} value={v.taskId}>{hasRig ? `${versionLabel(v)} · ${v.taskId}` : v.taskId}</option>)}</select></label>}
      <div className="tripo-dsh-controls">
        <button type="button" aria-pressed={active === source} onClick={() => setPreview(null)}>{t('textureOriginal')}</button>
        <button type="button" aria-pressed={active === child} disabled={!child.modelPath}
          onClick={() => showVersion(child.taskId)}>{versionLabel(child)}</button>
      </div>
      {!child.modelPath && <p role="status">{t(child.operation === 'retarget' ? 'motionChildStatus' : child.operation === 'rig' ? 'rigChildStatus' : 'textureChildStatus',
        { id: child.taskId, status: taskStatus(child, t) })}</p>}
      {child.errorCode && <p>{t(`error_${child.errorCode}`)}</p>}
    </section>}
    {(group.readFailed || child && (!child.modelPath || (child.operation !== 'retarget' && !source.modelPath))) && <button type="button"
      onClick={() => setRevision(r => r + 1)}>{t('textureRefresh')}</button>}
    {tab.visible && active.modelPath && <FilePreview key={active.modelPath} path={active.modelPath}
      readFile={readFile} t={t} comparisonView={active.operation === 'rig' || active.operation === 'retarget' ? undefined : view} modelCache={modelCache} />}
    {textureApi && active.status === 'success' && active.operation === 'rig' && <details className="tripo-dsh-rigging">
      <summary>{t('addMotion')}</summary>
      {retargetPresets[active.bodyType]?.length
        ? <ModelOperationForm key={taskRecoveryKey(active)} api={textureApi} submitQuote={submitQuote} sessionId={sessionId} source={active}
          operation="retarget" t={t} onSubmitted={id => onSubmitted(id, true)} />
        : <p>{t('motionUnavailable', { bodyType: t(`rigBody_${active.bodyType}`) })}</p>}
    </details>}
    {textureApi && active.status === 'success' && <details className="tripo-dsh-rigging">
      <summary>{t('continueRigging')}</summary>
      <ModelOperationForm key={taskRecoveryKey(active)} api={textureApi} submitQuote={submitQuote} sessionId={sessionId} source={active}
        operation="rig" t={t} onSubmitted={id => onSubmitted(id, true)} />
    </details>}
    {textureApi && source.status === 'success' && <ModelOperationForm key={taskRecoveryKey(source)} api={textureApi} submitQuote={submitQuote}
      sessionId={sessionId} source={source} t={t} onSubmitted={id => onSubmitted(id, false)} />}
    <TaskActions task={active} inputActions={inputActions} useInput={useInput} t={t}
      canContinue={Boolean(active.modelPath)} inlineOperations={Boolean(textureApi)} />
    {active.modelPath && <>
      <p>{active.modelPath}</p>
      <button type="button" onClick={openFile}>{t('openFile')}</button>
      {fileError && <p role="status">{t('fileUnavailable')}</p>}
    </>}
  </>
}

function Workspace({ sessionId, useTabInfo, useSessionStatus, renderFactorySlot, inputActions, useInput, readFile, textureApi, accountApi, t: dshT }) {
  const { t, lang, setLang } = useTripoTranslate(dshT)
  const { tab, sidebar } = useTabInfo()
  const [questionIds, setQuestionIds] = useState([])
  async function submitQuote(quoteId, signal) {
    const questionId = workspaceApprovalId(quoteId)
    setQuestionIds(ids => [...ids, questionId])
    try {
      return await textureApi.submit(sessionId, quoteId, signal)
    } finally {
      setQuestionIds(ids => ids.filter(id => id !== questionId))
    }
  }
  const { ids, selected, tasks } = useSyncExternalStore(subscribe, () => workspaceFor(sessionId))
  const params = tab.navigation?.params
  const requested = params?.taskKey ?? ids.find(id => (tasks.get(id)?.taskId ?? id) === params?.taskId)
  const selectedKey = ids.includes(requested) ? requested : selected ?? ids[0]
  const task = tasks.get(selectedKey)
  const taskId = task?.taskId ?? selectedKey
  const animated = taskId === 'demo-mesh-b'
  useEffect(() => {
    if (!textureApi) return
    const controller = new AbortController()
    textureApi.versions(sessionId, {}, controller.signal).then(reply => {
      if (!controller.signal.aborted && reply.ok && reply.value.source) {
        const source = reply.value.source
        const state = workspaceFor(sessionId)
        remember(sessionId, [source.taskId], state.selected || params?.taskId ? undefined : source.taskId, source)
      }
    }).catch(() => {})
    return () => controller.abort()
  }, [textureApi, sessionId, params?.taskId])
  const panel = <section className="tripo-dsh-panel" aria-label="Tripo 3D">
    <div className="tripo-dsh-topbar">
      <h2>Tripo 3D</h2>
      <WorkspaceAccountCapsule accountApi={accountApi} t={t} lang={lang} setLang={setLang} />
    </div>
    {ids.length === 0 ? <WorkspaceOnboarding sessionId={sessionId} tab={tab} inputActions={inputActions} useInput={useInput} t={t} /> : <>
      <div className="tripo-dsh-controls" aria-label={t('taskList')}>
        {ids.map(key => {
          const entry = tasks.get(key)
          const id = entry?.taskId ?? key
          const repeated = entry && ids.some(other => other !== key && tasks.get(other)?.taskId === id)
          return <button type="button" key={key} aria-pressed={key === selectedKey} onClick={() => {
            remember(sessionId, [], key)
            tab.actions.openTab(tabKind, { params: { taskId: id, taskKey: key } })
          }}>{isDemoTaskId(id) ? t(id) : id}{repeated && ` · ${entry.region} · ${entry.profile ?? t('defaultProfile')}`}</button>
        })}
      </div>
      {task ? <AssetWorkspace key={`${sessionId}/${selectedKey}`} task={task} sessionId={sessionId} tab={tab} textureApi={textureApi} submitQuote={submitQuote}
        readFile={readFile} t={t} inputActions={inputActions} useInput={useInput} /> : <>
        <strong>{t(taskId)}</strong>
        <p>{taskId} · {t(animated ? 'animatedDemoStatus' : 'demoStatus')}</p>
        {tab.visible && <ModelPreview key={taskId} bytes={animated ? fox : cube} format="glb" t={t} />}
      </>}
    </>}
  </section>
  return <>
    {panel}
    {tab.visible && sidebar?.fullscreen && questionIds.length > 0 && useSessionStatus && renderFactorySlot &&
      <FullscreenApproval sessionId={sessionId} questionIds={questionIds} useSessionStatus={useSessionStatus}
        renderFactorySlot={renderFactorySlot} t={t} />}
  </>
}

function ResultCard({ phase, block, sessionId, openTask, t: dshT }) {
  const { t } = useTripoTranslate(dshT)
  const content = phase === 'result' && !block.isError ? block.content : undefined
  const ids = readDemoTaskIds(content)
  useEffect(() => {
    if (content) remember(sessionId, readDemoTaskIds(content))
  }, [content, sessionId])

  if (!ids.length) return <p>{t(phase === 'result' ? 'taskFailed' : 'loading')}</p>
  return <section className="tripo-dsh-result" aria-label={t('taskList')}>
    <strong>{t('demoResults')}</strong>
    {ids.map((id) => <div className="tripo-dsh-task" key={id}>
      <span>{t(id)} <small>{id}</small></span>
      <button type="button" aria-label={`${t('view')} · ${t(id)}`} onClick={() => openTask(ids, id)}>{t('view')}</button>
    </div>)}
  </section>
}

function submitStatusMessage(content) {
  const text = content?.find((entry) => entry.type === 'text')?.text
  if (typeof text === 'string') {
    try {
      const { status } = JSON.parse(text)
      if (['cancelled', 'alreadyUsed', 'unknown', 'unavailable', 'expired'].includes(status)) return `submit_${status}`
    } catch {
      // Fall back to the generic message when there is no structured submission outcome.
    }
  }
  return 'submitNoTaskId'
}

function TaskCard({ phase, block, sessionId, openTask, inputActions, useInput, isSubmit, t: dshT }) {
  const { t } = useTripoTranslate(dshT)
  const content = phase === 'result' && !block.isError ? block.content : undefined
  const seq = content ? block.seq : undefined
  const card = readTaskReceipt(content)
  const { tasks } = useSyncExternalStore(subscribe, () => workspaceFor(sessionId))
  const task = card && latestTaskReceipt(tasks.get(taskRecoveryKey(card)), { ...card, seq })
  useEffect(() => {
    const receipt = readTaskReceipt(content)
    if (receipt) remember(sessionId, [receipt.taskId], undefined, { ...receipt, seq })
  }, [content, seq, sessionId])
  if (!task) {
    const message = phase !== 'result' ? 'loading' : isSubmit ? submitStatusMessage(block.content) : 'taskFailed'
    return <p>{t(message)}</p>
  }
  return <section className="tripo-dsh-result" aria-label={t('taskList')}>
    <div className="tripo-dsh-task">
      <span><strong>{task.taskId}</strong> <small>{taskStatus(task, t)}</small></span>
      <button type="button" onClick={() => openTask({ ...task, seq: task.seq ?? seq })}>{t('view')}</button>
    </div>
    {task.errorCode && <p>{t(`error_${task.errorCode}`)}</p>}
    <TaskActions task={task} inputActions={inputActions} useInput={useInput} t={t} />
  </section>
}

function BatchTaskCard({ block, phase, t: dshT, ...props }) {
  const { t } = useTripoTranslate(dshT)
  const receipts = phase === 'result' && !block.isError ? readBatchReceipts(block.content) : []
  if (!receipts.length) return <p>{t(phase === 'result' ? 'taskFailed' : 'loading')}</p>
  return receipts.map(task => <TaskCard key={task.taskId} phase={phase}
    block={{ ...block, content: [{ type: 'text', text: JSON.stringify(task) }] }} t={dshT} {...props} />)
}

function BatchSubmitCard({ block, phase, t: dshT, ...props }) {
  const { t } = useTripoTranslate(dshT)
  if (phase !== 'result') return <p>{t('loading')}</p>
  let result
  try {
    result = JSON.parse(block.content?.find(part => part.type === 'text')?.text)
  } catch {
    return <p>{t('submitNoTaskId')}</p>
  }
  const states = ['submitted', 'partial', 'incomplete', 'cancelled', 'expired', 'unknown', 'unavailable']
  if (block.isError || !states.includes(result?.status)) return <p>{t('submitNoTaskId')}</p>
  const batchStatus = ['submitted', 'partial', 'incomplete'].includes(result.status)
    ? `batch_${result.status}` : `submit_${result.status}`
  return <section aria-label={t('batchGeneration')}>
    <p role="status">{t(batchStatus)}</p>
    {Array.isArray(result.tasks) && result.tasks.length > 0 && <ol>
      {result.tasks.map((item, i) => {
        const content = [{ type: 'text', text: JSON.stringify(item) }]
        return <li key={i}>{readTaskReceipt(content)
          ? <TaskCard phase={phase} block={{ ...block, content }} t={dshT} {...props} />
          : <p>{t(item?.status === 'notSubmitted' ? 'batch_notSubmitted' : 'submit_unknown')}</p>}</li>
      })}
    </ol>}
  </section>
}

function PassthroughCard({ block, phase, sessionId, openTask, t: dshT, ...props }) {
  const { t } = useTripoTranslate(dshT)
  const content = phase === 'result' && !block.isError ? block.content : undefined
  const seq = content ? block.seq : undefined
  const text = block?.content?.find(part => part.type === 'text')?.text
  const receipts = content ? readPassthroughReceipts(content) : []
  let parsed = null
  if (typeof text === 'string') {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  const jobStarted = parsed?.status === 'started'

  useEffect(() => {
    if (phase !== 'result' || jobStarted) {
      pokeRecovery(sessionId)
      if (phase === 'result') notifyTripoAccountChanged()
      return
    }
    notifyTripoAccountChanged()
    for (const receipt of readPassthroughReceipts(content)) {
      const autoKey = `${sessionId}/${taskRecoveryKey(receipt)}`
      const hadModel = Boolean(workspaceFor(sessionId).tasks.get(taskRecoveryKey(receipt))?.modelPath)
      remember(sessionId, [receipt.taskId], undefined, { ...receipt, seq })
      if (receipt.status === 'success' && receipt.modelPath && !hadModel && !autoOpenedTasks.has(autoKey)) {
        autoOpenedTasks.add(autoKey)
        openTask?.({ ...receipt, seq })
      }
    }
  }, [phase, jobStarted, content, seq, sessionId, openTask])

  if (phase !== 'result') return <p>{t('loading')}</p>
  if (receipts.length > 0) {
    return receipts.map(task => <TaskCard key={task.taskId} phase={phase}
      block={{ ...block, content: [{ type: 'text', text: JSON.stringify(task) }] }}
      sessionId={sessionId} openTask={openTask} t={dshT} {...props} />)
  }
  if (jobStarted) {
    const jobId = parsed.jobId ?? parsed.job_id
    return <p role="status">{t('status_running')}{jobId ? ` · ${jobId}` : ''}</p>
  }
  if (typeof text === 'string' && text.trim()) {
    return <pre className="tripo-dsh-raw">{text}</pre>
  }
  return <p>{t(block.isError ? 'taskFailed' : 'loading')}</p>
}

function mountRemote(scope, options) {
  if (typeof scope.remote?.$mount !== 'function') return
  let active = true
  let cleanup
  Promise.resolve(scope.remote.$mount(options)).then(dispose => {
    if (typeof dispose !== 'function') return
    if (active) cleanup = dispose
    else dispose()
  }).catch(() => {})
  scope.effect(() => () => {
    active = false
    cleanup?.()
  })
}

export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs', 'locale', 'remote', 'remote.workspaceFiles']

export async function apply(ctx) {
  ctx.effect(() => () => {
    sessions.clear()
    listeners.clear()
    autoOpenedTasks.clear()
    setTripoAccountApi(undefined)
  })
  ctx.effect(() => ctx.locale.register(namespace, { en: en.workspace, zh: zh.workspace }))

  if (typeof ctx.remote.$mount === 'function') {
    ctx.inject(['remote'], scope => mountRemote(scope, { package: accountRemotePackage, descriptors: accountEndpoints }))
    ctx.inject(['remote.tripoAccount'], scope => {
      setTripoAccountApi(scope.remote.tripoAccount)
      scope.effect(() => () => {
        setTripoAccountApi(undefined)
      })
    })
  }
  registerCreatorClient(ctx, namespace)

  ctx.effect(() => ctx.sidebarRightTabs.register({ id: tabId, kind: tabKind, title: () => 'Tripo 3D' }))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = `
      .tripo-dsh-panel { box-sizing: border-box; height: 100%; overflow: auto; padding: 16px; }
      .tripo-dsh-topbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
      .tripo-dsh-topbar h2, .tripo-dsh-panel h2 { margin: 0; font-size: 16px; }
      .tripo-dsh-capsule-bar { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; }
      .tripo-dsh-badge { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px; font-size: 12px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-badge[data-connected="true"] { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2ea043) 45%, transparent); color: var(--dsw-alias-label-primary); }
      .tripo-dsh-badge[data-state="warning"] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 55%, transparent); color: var(--dsw-alias-label-primary); }
      .tripo-dsh-badge[data-state="error"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 55%, transparent); color: var(--dsw-alias-label-primary); }
      .tripo-dsh-lang-switch { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); border-radius: 999px; }
      .tripo-dsh-lang-switch .tripo-dsh-lang-btn { padding: 2px 7px; border: 0; border-radius: 999px; font-size: 11.5px; line-height: 1.35; opacity: 0.72; }
      .tripo-dsh-lang-switch .tripo-dsh-lang-btn[aria-pressed="true"] { opacity: 1; font-weight: 600; background: color-mix(in srgb, var(--dsw-alias-link, #5472ff) 16%, transparent); }
      .tripo-dsh-guide-box { margin: 8px 0; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-guide-box[data-tone="success"] { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2ea043) 45%, transparent); color: var(--dsw-alias-label-primary); }
      .tripo-dsh-guide-box[data-tone="warning"] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 55%, transparent); color: var(--dsw-alias-label-primary); }
      .tripo-dsh-guide-box[data-tone="error"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 55%, transparent); color: var(--dsw-alias-label-primary); }
      .tripo-dsh-link-btn { display: inline-flex; align-items: center; padding: 5px 9px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); border-radius: 6px; color: inherit; text-decoration: none; font-size: 12.5px; }
      .tripo-dsh-link-btn:hover { border-color: var(--dsw-alias-link, #5472ff); }
      .tripo-dsh-settings-stack, .tripo-dsh-onboarding { display: flex; flex-direction: column; gap: 12px; }
      .tripo-dsh-scenario-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
      .tripo-dsh-scenario-card { display: flex; flex-direction: column; justify-content: space-between; gap: 6px; }
      .tripo-dsh-scenario-card p { margin: 0 0 6px; font-size: 12.5px; line-height: 1.45; }
      .tripo-dsh-account-card h3 { margin: 0; font-size: 14px; }
      .tripo-dsh-account-summary { margin: 8px 0 10px; }
      .tripo-dsh-account-summary p { margin: 0 0 2px; color: var(--dsw-alias-label-primary); }
      .tripo-dsh-device-box { margin: 8px 0; padding: 8px 10px; border-radius: 6px; border: 1px dashed var(--dsw-alias-link, #5472ff); }
      .tripo-dsh-key-form { display: flex; flex-direction: column; gap: 8px; margin: 8px 0; }
      .tripo-dsh-key-form label { display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; }
      .tripo-dsh-key-form input { padding: 6px 8px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); border-radius: 6px; background: transparent; color: inherit; font: inherit; }
      .tripo-dsh-muted { display: block; margin-top: 6px; color: var(--dsw-alias-label-tertiary, #888); font-size: 12px; }
      .tripo-dsh-panel p { margin: 8px 0 12px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-canvas { width: 100%; height: clamp(160px, 42vh, 480px); background: #202632; border-radius: 8px; overflow: hidden; }
      .tripo-dsh-canvas[data-play-mode="true"]:focus-within { outline: 2px solid var(--dsw-alias-link, #5472ff); outline-offset: 2px; }
      .tripo-dsh-controls, .tripo-dsh-task { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
      .tripo-dsh-controls { margin-bottom: 12px; }
      .tripo-dsh-task { justify-content: space-between; margin-top: 8px; }
      .tripo-dsh-animation label { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
      .tripo-dsh-animation select { min-width: 0; max-width: 100%; font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-1); }
      .tripo-dsh-task small { margin-inline-start: 4px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-result { padding: 10px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); border-radius: 8px; }
      .tripo-dsh-texture { margin: 14px 0; padding-block: 10px; border-block: 1px solid var(--dsw-alias-label-quaternary, #8886); }
      .tripo-dsh-texture h3, .tripo-dsh-panel section h3, .tripo-dsh-scenario-card h3 { font-size: 14px; margin: 0 0 6px; }
      .tripo-dsh-texture textarea { display: block; width: 100%; box-sizing: border-box; resize: vertical; margin: 6px 0 8px; padding: 7px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); border-radius: 6px; background: transparent; color: inherit; font: inherit; }
      .tripo-dsh-rigging { margin-block: 12px; }
      .tripo-dsh-rigging summary { width: fit-content; cursor: pointer; }
      .tripo-dsh-rigging select { margin-inline: 8px; font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-1); }
      .tripo-dsh-price small { display: block; margin-top: 4px; }
      .tripo-dsh-approval { box-sizing: border-box; width: min(680px, 96vw); max-height: 90dvh; padding: 0; border: 0; border-radius: 12px; background: var(--dsw-specific-input-major, Canvas); color: var(--dsw-alias-label-primary, CanvasText); }
      .tripo-dsh-approval::backdrop { background: rgb(0 0 0 / 40%); }
      .tripo-dsh-assets { width: min(100%, 850px); margin-inline: auto; }
      .tripo-dsh-asset-list { list-style: none; padding: 0; }
      .tripo-dsh-raw { margin: 0; padding: 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); white-space: pre-wrap; word-break: break-word; font-size: 12px; max-height: 240px; overflow: auto; }
      :is(.tripo-dsh-panel, .tripo-dsh-result, .tripo-dsh-header) button { padding: 5px 9px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); border-radius: 6px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
      :is(.tripo-dsh-panel, .tripo-dsh-result, .tripo-dsh-header) button:focus-visible { outline: 2px solid var(--dsw-alias-link, #5472ff); outline-offset: 2px; }
      .tripo-dsh-panel button[aria-pressed="true"] { border-color: var(--dsw-alias-link, #5472ff); }
      .tripo-dsh-panel button:disabled { opacity: .55; cursor: default; }
    `
    document.head.append(style)
    return () => style.remove()
  })

  const open = (sessionId, taskIds, taskId, receipt) => {
    if (ctx.sidebarRight.mounted.getSnapshot() !== sessionId) return
    remember(sessionId, taskIds, taskId, receipt)
    const state = workspaceFor(sessionId)
    const key = receipt ? taskRecoveryKey(receipt) : taskId ?? state.selected
    ctx.sidebarRight.openTab(tabKind, { params: { taskId: state.tasks.get(key)?.taskId ?? key, taskKey: key } })
  }
  let currentTaskResume
  ctx.inject(['sessions', 'uiWorkspace', 'remote.session'], scope => registerAssetLibrary(scope, namespace, asset => {
    open(asset.sessionId, [asset.taskId], asset.taskId, asset)
  }, () => currentTaskResume))
  ctx.inject(['documentPreviews'], scope => {
    scope.effect(() => scope.documentPreviews.register({
      id: documentId,
      extensions: [...previewModelExtensions],
      binaryExtensions: [...previewModelExtensions],
      title: () => 'Tripo 3D',
      loading: 'renderer',
    }))
    const documentSlot = 'sidebar.right.tab.document'
    scope.slots.inject(documentSlot, () => scope.slots.register({
      name: documentSlot, key: documentId, locale: namespace, inject: sessionId => ({
        sessionId,
        readFile: (path, options, signal) => scope.remote.workspaceFiles.readBytes(sessionId, path, options, signal),
      }),
    }, DocumentModel))
  })

  const tabSlot = 'sidebar.right.pane.tab'
  const registerWorkspace = (scope, textureApi) => scope.slots.inject(tabSlot, () => scope.slots.register({
    name: tabSlot, key: tabId, locale: namespace, inject: (sessionId) => ({
      sessionId,
      textureApi,
      readFile: (path, options, signal) => scope.remote.workspaceFiles.readBytes(sessionId, path, options, signal),
    }),
  }, Workspace))
  if (typeof ctx.remote.$mount === 'function') {
    ctx.inject(['remote'], scope => mountRemote(scope, { package: textureRemotePackage, descriptors: textureEndpoints }))
    ctx.inject(['remote.tripoTexture'], scope => registerWorkspace(scope, scope.remote.tripoTexture))
  } else {
    registerWorkspace(ctx)
  }

  const header = 'conversation.session.header.actions'
  ctx.inject(['remote'], scope => mountRemote(scope, { package: '@vastai/tripo-dsh', descriptors: [taskRecoveryEndpoint] }))
  ctx.inject(['remote.tripoTasks'], scope => {
    const resume = (sessionId, signal) => scope.remote.tripoTasks.resume(sessionId, signal)
    currentTaskResume = resume
    scope.effect(() => () => {
      if (currentTaskResume === resume) currentTaskResume = undefined
    })
    scope.slots.inject(header, () => scope.slots.register({
      name: header,
      id: 'tripo-task-recovery',
      locale: namespace,
      inject: sessionId => ({
        sessionId,
        resume,
        openTask: receipt => open(sessionId, [receipt.taskId], receipt.taskId, receipt),
      }),
    }, SessionTaskRecovery))
  })
  ctx.slots.inject(header, () => ctx.slots.register({
    name: header, id: tabId, locale: namespace,
    inject: (sessionId) => ({ openWorkspace: () => open(sessionId, []) }),
  }, ({ openWorkspace, t: dshT }) => {
    const { t } = useTripoTranslate(dshT)
    return <span className="tripo-dsh-header">
      <button type="button" title={t('openWorkspace')} onClick={openWorkspace}>Tripo 3D</button>
    </span>
  }))

  const toolSlot = 'tool.call.toolview'
  ctx.slots.inject(toolSlot, () => ctx.slots.register({
    name: toolSlot, key: demoToolName, locale: namespace,
    inject: (sessionId) => ({ sessionId, openTask: (ids, id) => open(sessionId, ids, id) }),
  }, ResultCard))
  for (const [key, Card] of [[passthroughToolName, PassthroughCard], [taskToolName, TaskCard],
    [submitToolName, TaskCard], [batchToolName, BatchTaskCard], [batchSubmitToolName, BatchSubmitCard]]) {
    ctx.slots.inject(toolSlot, () => ctx.slots.register({
      name: toolSlot, key, locale: namespace,
      inject: (sessionId) => ({
        sessionId,
        openTask: (task) => open(sessionId, [task.taskId], task.taskId, task),
        isSubmit: key === submitToolName,
      }),
    }, Card))
  }
}
