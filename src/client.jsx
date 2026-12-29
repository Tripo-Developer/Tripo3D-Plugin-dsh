import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Checkbox, PathLabel, Pill, SegmentedControl, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import en from '../plugin/locale/en.json'
import zh from '../plugin/locale/zh.json'
import { batchSubmitToolName, batchToolName, demoToolName, parseTaskReceipt, readBatchReceipts, readDemoTaskIds, isDemoTaskId, taskRecoveryEndpoint, taskRecoveryKey, taskToolName, submitToolName, readTaskReceipt, latestTaskReceipt, readWorkspaceModel, workspaceGlbPath, workspaceApprovalId, textureEndpoints, textureRemotePackage, retargetPresets, nextStepAction } from '../plugin/workspace.js'
import cube from './meshopt-cube.glb'
import fox from './fox.glb'
import { createGlbViewer } from './viewer.js'
import { registerAssetLibrary } from './assets.jsx'
import { registerCreatorClient } from './creator.jsx'
import { encodeImage, FullscreenApproval, ModelOperationForm, motionLabel, useTextureVersions } from './retexture.jsx'
import { MenuSelect } from './select.jsx'

const tabId = '@vastai/tripo-dsh/workspace'
const tabKind = 'tripo-workspace'
const namespace = 'tripoWorkspace'
const documentId = '@vastai/tripo-dsh/glb'
const empty = { ids: [], selected: undefined, tasks: new Map() }
const sessions = new Map()
const listeners = new Set()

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
  const state = { ids, selected, tasks }
  sessions.set(sessionId, state)
  try {
    const demoIds = ids.filter(isDemoTaskId)
    localStorage.setItem(`${tabId}/${sessionId}`, JSON.stringify({ ids: demoIds, selected: demoIds.includes(selected) ? selected : undefined }))
  } catch {
    // Navigation remains available without persistence.
  }
  for (const listener of listeners) listener()
}

function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const viewers = new Map()
const viewerListeners = new Set()
const sharedViews = new Map()
const sharedCaches = new Map()

function setViewer(sessionId, viewer) {
  if (viewer) viewers.set(sessionId, viewer)
  else viewers.delete(sessionId)
  for (const listener of viewerListeners) listener()
}

function subscribeViewers(listener) {
  viewerListeners.add(listener)
  return () => viewerListeners.delete(listener)
}

const imageRequests = new Map()

function requestImages(sessionId, files) {
  if (files) imageRequests.set(sessionId, { id: `${Date.now()}-${Math.random()}`, files })
  else imageRequests.delete(sessionId)
  for (const listener of viewerListeners) listener()
}

function sessionShared(map, sessionId, create) {
  if (!map.has(sessionId)) map.set(sessionId, create())
  return map.get(sessionId)
}

function fileAddress(sessionId, path) {
  return `dsh-resource://file/session/${encodeURIComponent(sessionId)}/${path.split('/').map(encodeURIComponent).join('/')}`
}

function stateDot(status) {
  if (status === 'success') return 'done'
  if (status === 'queued' || status === 'running') return 'ongoing'
  return ['failed', 'cancelled', 'banned', 'expired'].includes(status) ? 'error' : 'idle'
}

function SessionTaskRecovery({ sessionId, resume }) {
  const { tasks } = useSyncExternalStore(subscribe, () => workspaceFor(sessionId))
  const pending = [...tasks.values()].filter(task => ['queued', 'running'].includes(task.status)).map(taskRecoveryKey).join(',')
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer
    let failures = 0
    async function refresh() {
      try {
        const reply = await resume(sessionId, signal)
        if (signal.aborted) return
        if (!reply.ok) throw new Error('Task recovery unavailable')
        for (const receipt of reply.value.tasks) {
          remember(sessionId, [receipt.taskId], undefined, receipt, true)
        }
        failures = 0
        if (!reply.value.polling) return
      } catch {
        if (signal.aborted || ++failures > 2) return
      }
      timer = setTimeout(refresh, 5000)
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [sessionId, resume, pending])
  return null
}

const backgrounds = { dark: '#202632', light: '#e9ebef' }

async function saveSnapshot(commands, sessionId, modelPath, blob) {
  const attachment = await encodeImage(new File([blob], 'snapshot.png', { type: 'image/png' }))
  const reply = await commands.execute(sessionId, `/tripo snapshot ${JSON.stringify({ modelPath })}`, [attachment])
  const line = reply?.ok && reply.value?.result?.text?.split('\n').find(item => item.startsWith('tripo-snapshot '))
  if (!line) throw new Error('Snapshot unavailable')
  return JSON.parse(line.slice('tripo-snapshot '.length)).path
}

function runningTasks(sessionId) {
  return [...workspaceFor(sessionId).tasks.values()].filter(task => task.status === 'queued' || task.status === 'running')
}

function TaskDock({ sessionId, openTask, t }) {
  useSyncExternalStore(subscribe, () => workspaceFor(sessionId))
  const running = runningTasks(sessionId)
  if (!running.length) return null
  const progress = running.map(task => task.progress).filter(Number.isFinite)
  const average = progress.length ? Math.round(progress.reduce((sum, value) => sum + value, 0) / progress.length) : undefined
  return <div className="tripo-dsh-dock">
    <button type="button" className="tripo-dsh-dock-bar" title={t('openWorkspace')} onClick={() => openTask(running[0])}>
      <StateDot state="ongoing" />
      <strong>Tripo 3D</strong>
      <span>{t('dockRunning', { count: running.length })}{average !== undefined && ` · ${average}%`}</span>
    </button>
  </div>
}

function SessionBadge({ sessionId, resume, activeSession, t }) {
  useSyncExternalStore(subscribe, () => workspaceFor(sessionId))
  const active = useSyncExternalStore(activeSession.subscribe, activeSession.getSnapshot) === sessionId
  if (!runningTasks(sessionId).length) return null
  return <span className="tripo-dsh-badge" role="img" aria-label={t('badgeRunning')} title={t('badgeRunning')}>
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" d="M8 1.8 13.5 5v6L8 14.2 2.5 11V5zM2.5 5 8 8.2 13.5 5M8 8.2v6" /></svg>
    {!active && <SessionTaskRecovery sessionId={sessionId} resume={resume} />}
  </span>
}

function ModelPreview({ bytes, t, comparisonView, onSnapshot }) {
  const container = useRef(null)
  const viewer = useRef(null)
  const playToggle = useRef(null)
  const [result, setResult] = useState(null)
  const [wireframe, setWireframe] = useState(false)
  const [displayMode, setDisplayMode] = useState('textured')
  const [lighting, setLighting] = useState('studio')
  const [rotating, setRotating] = useState(false)
  const [background, setBackground] = useState('dark')
  const [snapshot, setSnapshot] = useState(null)
  const [skeletonVisible, setSkeletonVisible] = useState(false)
  const [clipIndex, setClipIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [loop, setLoop] = useState(true)
  const [playMode, setPlayMode] = useState(false)
  const settings = useRef(null)
  settings.current = { wireframe, displayMode, lighting, rotating }

  async function takeSnapshot() {
    setSnapshot({ key: 'snapshotSaving' })
    try {
      const blob = await viewer.current?.snapshot(backgrounds[background])
      if (!blob) throw new Error('Snapshot unavailable')
      setSnapshot({ key: 'snapshotSaved', path: await onSnapshot(blob) })
    } catch {
      setSnapshot({ key: 'snapshotFailed' })
    }
  }

  useEffect(() => {
    let disposed = false
    try {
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
      const current = settings.current
      viewer.current.setWireframe(current.wireframe)
      viewer.current.setDisplayMode(current.displayMode)
      viewer.current.setLighting(current.lighting)
      viewer.current.setAutoRotate(current.rotating)
      const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer
      viewer.current.load(buffer, { view: comparisonView?.current }).then((stats) => {
        if (!disposed) setResult(stats)
      }, () => {
        if (!disposed) setResult('error')
      })
    } catch {
      setResult('error')
    }
    return () => {
      disposed = true
      const view = comparisonView && viewer.current?.captureView()
      if (view) comparisonView.current = view
      viewer.current?.dispose()
      viewer.current = null
    }
  }, [bytes, comparisonView])

  const ready = result !== null && result !== 'error'
  return <div className="tripo-dsh-stagebox" data-background={background}>
    <div ref={container} className="tripo-dsh-canvas" data-play-mode={playMode} aria-label={t('preview')} />
    <p role="status" className="tripo-dsh-stats">{ready ? t('modelStats', result) : t(result === 'error' ? 'previewFailed' : 'loading')}
      {ready && result.boneCount > 0 && <> · {t('skeletonStats', { count: result.boneCount })}
        {!result.clips.length && ` · ${t('noAnimationClips')}`}</>}</p>
    <div className="tripo-dsh-overlay">
      {playMode && <p>{t('playKeys')}</p>}
      {!playMode && ready && result.clips.length > 0 && <div className="tripo-dsh-controls tripo-dsh-animation">
        <label>
          {t('animationClip')}
          <MenuSelect label={t('animationClip')} value={String(clipIndex)} onChange={(id) => {
            const index = Number(id)
            viewer.current?.selectClip(index)
            setClipIndex(index)
          }} options={result.clips.map((clip, index) => ({ id: String(index), label: clip.name || t('unnamedClip', { number: index + 1 }) }))} />
        </label>
        <Button variant="ghost" size="sm" onClick={() => viewer.current?.setPlaying(!playing)}>{t(playing ? 'pause' : 'play')}</Button>
        <Checkbox checked={loop} label={t('loop')} onChange={(enabled) => {
          viewer.current?.setLoop(enabled)
          setLoop(enabled)
        }} />
      </div>}
      {snapshot && <p role="status">{t(snapshot.key, { path: snapshot.path })}</p>}
      <div className="tripo-dsh-controls tripo-dsh-toolbar">
        {!playMode && <>
          <MenuSelect label={t('displayMode')} value={displayMode} disabled={!ready} onChange={(mode) => {
            viewer.current?.setDisplayMode(mode)
            setDisplayMode(mode)
          }} options={['textured', 'clay', 'normal'].map(mode => ({ id: mode, label: t(`display_${mode}`) }))} />
          <MenuSelect label={t('lighting')} value={lighting} disabled={!ready} onChange={(mode) => {
            viewer.current?.setLighting(mode)
            setLighting(mode)
          }} options={['studio', 'flat'].map(mode => ({ id: mode, label: t(`lighting_${mode}`) }))} />
          <Button variant="ghost" size="sm" aria-pressed={wireframe} disabled={!ready} onClick={() => {
            viewer.current?.setWireframe(!wireframe)
            setWireframe(!wireframe)
          }}>{t('wireframe')}</Button>
          {ready && result.boneCount > 0 && <Button variant="ghost" size="sm" aria-pressed={skeletonVisible} onClick={() => {
            viewer.current?.setSkeletonVisible(!skeletonVisible)
            setSkeletonVisible(!skeletonVisible)
          }}>{t('showSkeleton')}</Button>}
          <Button variant="ghost" size="sm" aria-pressed={rotating} disabled={!ready} onClick={() => {
            viewer.current?.setAutoRotate(!rotating)
            setRotating(!rotating)
          }}>{t('autoRotate')}</Button>
          <Button variant="ghost" size="sm" aria-pressed={background === 'light'} onClick={() => {
            setBackground(background === 'light' ? 'dark' : 'light')
          }}>{t('lightBackground')}</Button>
          {onSnapshot && <Button variant="ghost" size="sm" disabled={!ready || snapshot?.key === 'snapshotSaving'}
            onClick={() => void takeSnapshot()}>{t('snapshot')}</Button>}
          <Button variant="ghost" size="sm" disabled={!ready} onClick={() => viewer.current?.reset()}>{t('reset')}</Button>
        </>}
        {ready && result.canPlay && <Button ref={playToggle} variant="ghost" size="sm" onPointerDown={(event) => {
          if (playMode) event.preventDefault()
        }} onClick={() => {
          viewer.current?.setPlayMode(!playMode)
        }}>{t(playMode ? 'exitPlayMode' : 'playMode')}</Button>}
      </div>
    </div>
  </div>
}

function FilePreview({ path, readFile, t, documentLoad, comparisonView, modelCache, onSnapshot }) {
  const [result, setResult] = useState(() => modelCache?.get(path) ?? null)
  useEffect(() => {
    const cached = modelCache?.get(path)
    if (cached?.bytes.byteLength) {
      documentLoad?.loaded(cached.version)
      return
    }
    const controller = new AbortController()
    async function load() {
      try {
        const reply = await readWorkspaceModel(readFile, path, controller.signal)
        if (controller.signal.aborted) return
        if (reply.ok && reply.value.data instanceof Uint8Array) {
          const model = { bytes: reply.value.data, version: reply.value.version }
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
  return result?.bytes ? <ModelPreview bytes={result.bytes} t={t} comparisonView={comparisonView}
    onSnapshot={onSnapshot && (blob => onSnapshot(path, blob))} />
    : <p role="status">{t(result?.error ?? 'loading')}</p>
}

function DocumentGlb({ content, resourceAddress, sessionId, readFile, commands, scrollportRef, useTabInfo, t }) {
  const path = workspaceGlbPath(resourceAddress, sessionId)
  const info = useTabInfo?.()
  const tabId = info?.tab.id
  const paneId = info?.panel?.id
  useEffect(() => {
    if (!path && content.kind === 'renderer') content.failed()
  }, [content, path])
  useEffect(() => {
    if (!path || !tabId || !paneId) return undefined
    const entry = { tabId, paneId, path }
    setViewer(sessionId, entry)
    // A replacement mounts after this tab leaves; the delay keeps the studio from flashing its inline preview.
    return () => setTimeout(() => {
      if (viewers.get(sessionId) === entry) setViewer(sessionId)
    }, 500)
  }, [sessionId, tabId, paneId, path])
  if (!path || content.kind !== 'renderer') return <p role="status">{t('fileUnavailable')}</p>
  const compare = info?.tab.navigation?.params?.compare !== false
  return <section ref={scrollportRef} className="tripo-dsh-document">
    <FilePreview key={`${resourceAddress}/${content.revision}`} path={path} readFile={readFile} t={t} documentLoad={content}
      comparisonView={compare ? sessionShared(sharedViews, sessionId, () => ({ current: null })) : undefined}
      modelCache={sessionShared(sharedCaches, sessionId, () => new Map())}
      onSnapshot={commands && ((modelPath, blob) => saveSnapshot(commands, sessionId, modelPath, blob))} />
  </section>
}

function TaskActions({ task, inputActions, useInput, t, canContinue, inlineOperations }) {
  const [notice, setNotice] = useState(null)
  const hasDraft = useInput((input) => Boolean(input.draft))
  const insert = (operation) => {
    const span = inputActions.captureInsertion()
    const details = { id: task.taskId, region: task.region, profile: task.profile ?? t('defaultProfile') }
    const draft = t(operation, details)
    const added = inputActions.insertText(hasDraft ? `\n\n${draft}\n\n` : draft, { ...span, start: span.end })
    setNotice(added ? 'draftReady' : 'draftBusy')
  }
  return <>
    <div className="tripo-dsh-controls">
      <Button variant="outline" size="sm" onClick={() => insert('queryDraft')}>{t('checkTask')}</Button>
      {canContinue && <>
        <Button variant="outline" size="sm" onClick={() => insert('continueDraft')}>{t('continueWithAsset')}</Button>
        {!inlineOperations && <>
          <Button variant="outline" size="sm" onClick={() => insert('rigDraft')}>{t('continueRigging')}</Button>
          <Button variant="outline" size="sm" onClick={() => insert('retextureDraft')}>{t('retexture')}</Button>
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

function TaskProgress({ task, t }) {
  const label = taskStatus(task, t)
  if (task.status !== 'queued' && task.status !== 'running') return label
  const valued = typeof task.progress === 'number'
  return <span className="tripo-dsh-progress"><progress aria-label={label} max={100} {...(valued ? { value: task.progress } : {})} /></span>
}

function taskLabel(task, t) {
  if (typeof task?.prompt === 'string' && task.prompt.trim()) return task.prompt.trim().slice(0, 48)
  if (task?.operation) return t(`stage_${task.operation}`)
  return task?.taskId?.slice(0, 8) ?? ''
}

function TaskThumb({ path, readFile, label }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!path || !readFile) return undefined
    const controller = new AbortController()
    let objectUrl = ''
    readWorkspaceModel(readFile, path, controller.signal).then(reply => {
      if (controller.signal.aborted || !reply?.ok) return
      const data = reply.value?.data instanceof Uint8Array ? reply.value.data : reply.value instanceof Uint8Array ? reply.value : null
      if (!data) return
      objectUrl = URL.createObjectURL(new Blob([data], { type: 'image/png' }))
      setUrl(objectUrl)
    }).catch(() => {})
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [path, readFile])
  return url ? <img className="tripo-dsh-thumb" src={url} alt={label} /> : null
}

function AssetWorkspace({ task, sessionId, tab, paneId, sidebarRight, textureApi, submitQuote, commands, readFile, inputActions, useInput, onReady, incoming, t }) {
  const [revision, setRevision] = useState(0)
  const [versionId, setVersionId] = useState('')
  const [preview, setPreview] = useState(null)
  const [stage, setStage] = useState('texture')
  const [fileError, setFileError] = useState(false)
  const [wide, setWide] = useState(false)
  const root = useRef(null)
  const autoSplit = useRef(true)
  const stageId = useId()
  const view = sessionShared(sharedViews, sessionId, () => ({ current: null }))
  const modelCache = sessionShared(sharedCaches, sessionId, () => new Map())
  const viewer = useSyncExternalStore(subscribeViewers, () => viewers.get(sessionId))
  const split = Boolean(viewer && paneId && viewer.paneId !== paneId)
  const group = useTextureVersions(textureApi, sessionId, task, revision, versionId)
  const source = group.source ?? task
  const child = group.versions.find(v => v.taskId === (versionId || task.taskId)) ?? (versionId ? undefined : group.versions.at(-1))
  const downloadedVersion = id => group.versions.find(v => v.taskId === id && v.modelPath)
  const active = downloadedVersion(preview?.id) ?? downloadedVersion(preview?.previousId) ?? source
  const versionLabel = v => v.operation === 'retarget' ? t('motionResult', { motion: motionLabel(v.preset, t) })
    : v.operation === 'rig' ? t('rigResult')
      : v.operation && v.operation !== 'texture' ? t(`stage_${v.operation}`) : t('textureResult')
  const openedChild = group.versions.some(v => v.taskId === task.taskId)
  useEffect(() => {
    if (openedChild) {
      setVersionId(task.taskId)
      setPreview({ id: task.taskId })
    }
  }, [openedChild, task.taskId, tab.navigation?.revision])
  useEffect(() => {
    if (incoming) setStage('generate')
  }, [incoming?.id])

  function showVersion(id) {
    setPreview({ id, previousId: active.taskId })
  }

  function onSubmitted(id, result) {
    if (result?.taskId) remember(sessionId, [result.taskId], result.operation === 'generate' ? result.taskId : undefined, result)
    setVersionId(id)
    if (result?.operation && result.operation !== 'texture' && result.operation !== 'generate') showVersion(id)
    else setPreview(null)
    setRevision(current => current + 1)
  }
  const stages = [
    { id: 'generate', enabled: true },
    { id: 'texture', enabled: source.status === 'success' && Boolean(source.modelPath) },
    { id: 'rig', enabled: active.status === 'success' && Boolean(active.modelPath) },
    { id: 'retarget', enabled: active.status === 'success' && active.operation === 'rig' && Boolean(retargetPresets[active.bodyType]?.length) },
    { id: 'decimate', enabled: active.status === 'success' && Boolean(active.modelPath) },
    { id: 'segment', enabled: active.status === 'success' && Boolean(active.modelPath) },
    { id: 'convert', enabled: active.status === 'success' && Boolean(active.modelPath) },
  ]
  const currentStage = stages.find(item => item.id === stage && item.enabled) ?? stages.find(item => item.enabled)
  // Only host-checked versions are recorded; the task store may still hold a stale download path.
  useEffect(() => {
    if (group.source && (active.modelPath || active.exportPath)) onReady?.(active)
  }, [group.source, active.modelPath, active.exportPath, active.taskId, active.previewPath, onReady])
  const compare = active.operation !== 'rig' && active.operation !== 'retarget'
  const openFile = (path, options) => {
    try {
      tab.actions.openResource(fileAddress(sessionId, path), options)
      setFileError(false)
    } catch { setFileError(true) }
  }
  useEffect(() => {
    const node = root.current
    if (!node) return undefined
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 760))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!tab.visible || !active.modelPath) return
    if (split) {
      if (viewer.path === active.modelPath || sidebarRight?.mounted.getSnapshot() !== sessionId) return
      try {
        sidebarRight.openResource(fileAddress(sessionId, active.modelPath), { replaceTab: viewer.tabId, params: { compare } })
      } catch { setFileError(true) }
    } else if (wide && autoSplit.current && !viewer) {
      autoSplit.current = false
      openFile(active.modelPath, { preferNewPane: true, params: { compare } })
    }
  }, [tab.visible, active.modelPath, split, wide, viewer?.path, viewer?.tabId])
  const formSource = currentStage?.id === 'texture' || currentStage?.id === 'generate' ? source : active
  const inlinePreview = tab.visible && !split && Boolean(active.modelPath)
  return <div ref={root} className="tripo-dsh-studio" data-preview={inlinePreview || undefined}>
    {inlinePreview && <div className="tripo-dsh-viewport">
      <FilePreview key={active.modelPath} path={active.modelPath}
        readFile={readFile} t={t} comparisonView={compare ? view : undefined} modelCache={modelCache}
        onSnapshot={commands && ((modelPath, blob) => saveSnapshot(commands, sessionId, modelPath, blob))} />
    </div>}
    <div className="tripo-dsh-stage">
      <header className="tripo-dsh-head">
        <strong title={active.taskId}>{active === source ? taskLabel(active, t) : versionLabel(active)}</strong>
        <span className="tripo-dsh-status"><StateDot state={stateDot(active.status)} />{taskStatus(active, t)}</span>
        <TaskActions task={active} inputActions={inputActions} useInput={useInput} t={t}
          canContinue={Boolean(active.modelPath)} inlineOperations={Boolean(textureApi)} />
        {(active.status === 'queued' || active.status === 'running') && <TaskProgress task={active} t={t} />}
        {active.errorCode && <p className="tripo-dsh-error">{t(`error_${active.errorCode}`)}</p>}
      </header>
      {currentStage && <div className="tripo-dsh-stages">
        <SegmentedControl id={stageId} value={currentStage.id} label={t('stages')} onChange={setStage}
          options={stages.map(item => ({ value: item.id, label: t(`stage_${item.id}`), title: t(`stage_${item.id}`), disabled: !item.enabled }))} />
      </div>}
      {textureApi && currentStage && <div role="tabpanel" id={`${stageId}-${currentStage.id}-panel`} aria-labelledby={`${stageId}-${currentStage.id}`}>
        <ModelOperationForm key={`${currentStage.id}/${taskRecoveryKey(formSource)}`} api={textureApi} submitQuote={submitQuote}
          commands={commands} sessionId={sessionId} source={currentStage.id === 'generate' ? undefined : formSource} operation={currentStage.id} t={t} onSubmitted={onSubmitted}
          {...(currentStage.id === 'generate' ? { incoming, onIncoming: () => requestImages(sessionId) } : {})} />
      </div>}
      {(active.modelPath || active.exportPath) && <div className="tripo-dsh-files">
        {active.modelPath && <PathLabel path={active.modelPath} />}
        <div className="tripo-dsh-controls">
          {active.modelPath && <Button variant="outline" size="sm" onClick={() => openFile(active.modelPath, { preferNewPane: true, params: { compare } })}>{t('openFile')}</Button>}
          {active.exportPath && <Button variant="outline" size="sm" onClick={() => openFile(active.exportPath)}>{t('openExport')}</Button>}
        </div>
      </div>}
      {fileError && <p role="status">{t('fileUnavailable')}</p>}
    </div>
    {(group.versions.length > 0 || group.readFailed) && <div className="tripo-dsh-versions">
      <header>
        {t('modelVersion')}
        {(group.readFailed || child && (!child.modelPath && !child.exportPath || (child.operation !== 'retarget' && !source.modelPath))) &&
          <Button variant="ghost" size="sm" aria-label={t('textureRefresh')} onClick={() => setRevision(r => r + 1)}>{t('assetRefresh')}</Button>}
      </header>
      <ol className="tripo-dsh-timeline" aria-label={t('textureCompare')}>
        {[source, ...group.versions].map(item => <li key={item.taskId}>
          <button type="button" title={item.taskId} aria-pressed={active === item} onClick={() => {
            if (item === source) setPreview(null)
            else { setVersionId(item.taskId); showVersion(item.taskId) }
          }}>
            <TaskThumb path={item.previewPath || source.previewPath} readFile={readFile} label="" />
            <span>{item === source ? t('textureOriginal') : versionLabel(item)}
              <small>{taskStatus(item, t)} · {item.taskId.slice(0, 8)}</small>
            </span>
          </button>
        </li>)}
      </ol>
    </div>}
  </div>
}

function commandRecord(text, prefix) {
  const line = text?.split('\n').find(item => item.startsWith(prefix))
  try {
    return line ? JSON.parse(line.slice(prefix.length)) : null
  } catch {
    return null
  }
}

function CommandCard({ node, readFile, openTask, openFile, t }) {
  if (/^\s*ready\s/.test(node.args ?? '')) return <span hidden data-tripo-dsh-ready="" />
  const text = node.outcome?.text
  const asset = parseTaskReceipt(commandRecord(text, 'tripo-asset '))
  const snapshot = commandRecord(text, 'tripo-snapshot ')
  const state = node.outcome === null ? 'ongoing' : node.outcome.kind === 'error' ? 'error' : asset ? stateDot(asset.status) : 'done'
  const summary = node.outcome === null ? t('loading') : snapshot ? t('snapshotSaved', { path: snapshot.path })
    : asset ? taskStatus(asset, t) : text?.split('\n')[0] || t(node.outcome.kind === 'error' ? 'taskFailed' : 'commandDone')
  return <section className="tripo-dsh-command">
    <span className="tripo-dsh-status"><StateDot state={state} />Tripo 3D · {summary}</span>
    {asset && <div className="tripo-dsh-task">
      <span><TaskThumb path={asset.previewPath} readFile={readFile} label={taskLabel(asset, t)} />{taskLabel(asset, t)}</span>
      <Button variant="outline" size="sm" onClick={() => openTask(asset)}>{t('view')}</Button>
    </div>}
    {snapshot && <div className="tripo-dsh-task">
      <span><TaskThumb path={snapshot.path} readFile={readFile} label={t('snapshot')} /><PathLabel path={snapshot.path} /></span>
      <Button variant="outline" size="sm" onClick={() => openFile(snapshot.path)}>{t('openFile')}</Button>
    </div>}
  </section>
}

const nextStepPhases = ['submitted', 'declined', 'failed', 'dismissed']
const nextStepOperations = ['generate', 'texture', 'rig', 'retarget', 'decimate', 'segment', 'convert']

function nextStepReceipt(data) {
  return { taskId: data.taskId, region: data.region, ...(data.profile ? { profile: data.profile } : {}), status: 'queued' }
}

function NextStepCard({ proposal, decision, summary, fallback, act, openTask, onSubmitted, t }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const step = proposal.details
  if (!nextStepOperations.includes(step?.operation)) return fallback
  const phase = nextStepPhases.includes(decision?.phase) ? decision.phase : undefined
  const offer = !decision || phase === 'declined' || phase === 'failed'
  const run = async verb => {
    setPending(true)
    setError(false)
    try {
      const result = await act(verb)
      if (!result || result.status === 'refused' || result.status === 'unconfirmed') setError(true)
      else if (result.decision?.phase === 'submitted') onSubmitted(nextStepReceipt(result.decision.data))
    } catch {
      setError(true)
    } finally {
      setPending(false)
    }
  }
  return <>
    <header className="tripo-dsh-card-header">
      <span>Tripo 3D · {t(`stage_${step.operation}`)}</span>
      {phase && <span role="status">{t(`card_${phase}`)}</span>}
    </header>
    <div className="tripo-dsh-card-body">
      {summary}
      {error && <p role="alert">{t('cardFailed')}</p>}
      {offer && <footer>
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => run('dismiss')}>{t('cardDismiss')}</Button>
        <Button variant="primary" size="sm" disabled={pending} onClick={() => run('run')}>{t(pending ? 'cardPricing' : 'cardRun')}</Button>
      </footer>}
      {phase === 'submitted' && decision.data?.taskId && <footer>
        <Button variant="outline" size="sm" onClick={() => openTask(nextStepReceipt(decision.data))}>{t('view')}</Button>
      </footer>}
    </div>
  </>
}

function commandValue(reply) {
  const text = reply?.value?.result?.text ?? ''
  const line = text.split('\n').find(item => item.startsWith('tripo-asset '))
  if (!line) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(line.slice('tripo-asset '.length)) }
  } catch {
    return { ok: false }
  }
}

const publishedAssets = new Set()

function Workspace({ sessionId, useTabInfo, useSessionStatus, renderFactorySlot, inputActions, useInput, readFile, textureApi, commands, sidebarRight, recordedAssets, t }) {
  const { tab, sidebar, panel: pane } = useTabInfo()
  const [questionIds, setQuestionIds] = useState([])
  async function submitQuote(quoteId, signal) {
    const questionId = workspaceApprovalId(quoteId)
    setQuestionIds(ids => [...ids, questionId])
    try {
      if (!commands) return await textureApi.submit(sessionId, quoteId, signal)
      const reply = await commands.execute(sessionId, `/tripo submit ${quoteId}`, [])
      signal.throwIfAborted()
      return reply?.ok ? commandValue(reply) : { ok: false }
    } finally {
      setQuestionIds(ids => ids.filter(id => id !== questionId))
    }
  }
  function onReady(receipt) {
    if (!commands || (!receipt.modelPath && !receipt.exportPath)) return
    const fields = ['modelPath', 'previewPath', 'exportPath', 'operation', 'prompt'].filter(field => receipt[field])
    const recorded = recordedAssets?.(sessionId)?.find(asset => taskRecoveryKey(asset) === taskRecoveryKey(receipt))
    if (recorded && fields.every(field => recorded[field] === receipt[field])) return
    const entries = fields.map(field => [field, receipt[field]])
    const key = JSON.stringify([sessionId, taskRecoveryKey(receipt), entries])
    if (publishedAssets.has(key)) return
    publishedAssets.add(key)
    const payload = { taskId: receipt.taskId, region: receipt.region, ...(receipt.profile ? { profile: receipt.profile } : {}), ...Object.fromEntries(entries) }
    commands.execute(sessionId, `/tripo ready ${JSON.stringify(payload)}`, []).catch(() => publishedAssets.delete(key))
  }
  const { ids, selected, tasks } = useSyncExternalStore(subscribe, () => workspaceFor(sessionId))
  const incoming = useSyncExternalStore(subscribeViewers, () => imageRequests.get(sessionId))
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
      if (controller.signal.aborted || !reply.ok) return
      const models = reply.value.models ?? (reply.value.source ? [reply.value.source] : [])
      models.forEach((source, index) => {
        const state = workspaceFor(sessionId)
        remember(sessionId, [source.taskId], index === 0 && !state.selected && !params?.taskId ? source.taskId : undefined, source)
      })
    }).catch(() => {})
    return () => controller.abort()
  }, [textureApi, sessionId, params?.taskId])
  const panel = <section className="tripo-dsh-panel" aria-label="Tripo 3D">
    {ids.length === 0 ? (textureApi ? <ModelOperationForm api={textureApi} submitQuote={submitQuote} commands={commands} sessionId={sessionId}
      operation="generate" t={t} onSubmitted={(id, result) => remember(sessionId, [id], id, result)}
      incoming={incoming} onIncoming={() => requestImages(sessionId)} /> : <p>{t('noResults')}</p>) : <>
      <div className="tripo-dsh-controls tripo-dsh-tasks" role="group" aria-label={t('taskList')}>
        {ids.map(key => {
          const entry = tasks.get(key)
          const id = entry?.taskId ?? key
          const repeated = entry && ids.some(other => other !== key && tasks.get(other)?.taskId === id)
          return <Pill key={key} active={key === selectedKey} aria-pressed={key === selectedKey} title={id} onClick={() => {
            remember(sessionId, [], key)
            tab.actions.openTab(tabKind, { params: { taskId: id, taskKey: key } })
          }}>
            {entry && <TaskThumb path={entry.previewPath} readFile={readFile} label="" />}
            <span>{entry ? taskLabel(entry, t) : isDemoTaskId(id) ? t(id) : id}{repeated && ` · ${entry.region} · ${entry.profile ?? t('defaultProfile')}`}</span>
          </Pill>
        })}
      </div>
      {task ? <AssetWorkspace key={`${sessionId}/${selectedKey}`} task={task} sessionId={sessionId} tab={tab} paneId={pane?.id} sidebarRight={sidebarRight}
        textureApi={textureApi} submitQuote={submitQuote}
        commands={commands} readFile={readFile} t={t} inputActions={inputActions} useInput={useInput} onReady={onReady} incoming={incoming} /> : <>
        <strong>{t(taskId)}</strong>
        <p>{taskId} · {t(animated ? 'animatedDemoStatus' : 'demoStatus')}</p>
        {tab.visible && <ModelPreview key={taskId} bytes={animated ? fox : cube} t={t} />}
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

function ResultCard({ phase, block, sessionId, openTask, t }) {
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
      <Button variant="outline" size="sm" aria-label={`${t('view')} · ${t(id)}`} onClick={() => openTask(ids, id)}>{t('view')}</Button>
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

function TaskCard({ phase, block, sessionId, openTask, inputActions, useInput, isSubmit, t }) {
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
      <span><strong>{taskLabel(task, t)}</strong> <small><TaskProgress task={task} t={t} /></small></span>
      <Button variant="outline" size="sm" onClick={() => openTask({ ...task, seq: task.seq ?? seq })}>{t('view')}</Button>
    </div>
    {task.errorCode && <p>{t(`error_${task.errorCode}`)}</p>}
    <TaskActions task={task} inputActions={inputActions} useInput={useInput} t={t} />
  </section>
}

function BatchTaskCard({ block, phase, ...props }) {
  const receipts = phase === 'result' && !block.isError ? readBatchReceipts(block.content) : []
  if (!receipts.length) return <p>{props.t(phase === 'result' ? 'taskFailed' : 'loading')}</p>
  return receipts.map(task => <TaskCard key={task.taskId} phase={phase}
    block={{ ...block, content: [{ type: 'text', text: JSON.stringify(task) }] }} {...props} />)
}

function BatchSubmitCard({ block, phase, t, ...props }) {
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
          ? <TaskCard phase={phase} block={{ ...block, content }} t={t} {...props} />
          : <p>{t(item?.status === 'notSubmitted' ? 'batch_notSubmitted' : 'submit_unknown')}</p>}</li>
      })}
    </ol>}
  </section>
}

export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs', 'locale', 'remote', 'remote.workspaceFiles', 'remote.commands']

export async function apply(ctx) {
  ctx.effect(() => ctx.locale.register(namespace, { en: en.workspace, zh: zh.workspace }))
  registerCreatorClient(ctx, namespace)
  const guideText = () => ((document.documentElement.lang || '').toLowerCase().startsWith('zh') ? zh : en).workspace
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: tabId, kind: tabKind, title: () => 'Tripo 3D',
    guide: [{ id: 'studio', order: 40, title: () => guideText().guideTitle, description: () => guideText().guideDescription }],
  }))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = `
      .tripo-dsh-panel { box-sizing: border-box; height: 100%; overflow: auto; padding: 12px 16px 16px; container-type: inline-size; }
      .tripo-dsh-panel:has(> .tripo-dsh-studio) { display: flex; flex-direction: column; gap: 16px; }
      .tripo-dsh-panel:has(> .tripo-dsh-studio:not([data-preview])) { width: min(100%, 960px); margin-inline: auto; }
      .tripo-dsh-panel:has(.tripo-dsh-stage:only-child), .tripo-dsh-panel:has(> .tripo-dsh-texture) { width: min(100%, 672px); margin-inline: auto; }
      .tripo-dsh-panel h2 { margin: 0 0 12px; font-size: 16px; font-weight: 500; }
      .tripo-dsh-panel p { margin: 8px 0 12px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-panel button:not([class]) { padding: 5px 10px; border: 1px solid var(--dsw-alias-border-l3, #8886); border-radius: 8px; background: transparent; color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
      @media (hover: hover) { .tripo-dsh-panel button:not([class]):hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, #8882); } }
      .tripo-dsh-panel button:not([class]):focus-visible { outline: 2px solid var(--dsw-alias-link, #5472ff); outline-offset: 2px; }
      .tripo-dsh-panel button:not([class])[aria-pressed="true"] { border-color: var(--dsw-alias-link, #5472ff); background: var(--dsw-alias-interactive-bg-active, #8882); }
      .tripo-dsh-panel button:not([class]):disabled { opacity: .4; cursor: not-allowed; }
      .tripo-dsh-thumb { width: 36px; height: 36px; object-fit: cover; border-radius: 4px; background: #202632; }
      .tripo-dsh-panel > .tripo-dsh-controls[aria-label] { margin: 0; }
      .tripo-dsh-panel > .tripo-dsh-controls[aria-label] > button { gap: 6px; max-width: 220px; overflow: hidden; white-space: nowrap; }
      .tripo-dsh-panel > .tripo-dsh-controls[aria-label] .tripo-dsh-thumb { flex: none; width: 16px; height: 16px; border-radius: 3px; }
      .tripo-dsh-panel > .tripo-dsh-tasks { flex: none; max-height: 88px; overflow: auto; padding: 4px 0 12px; border-bottom: .5px solid var(--dsw-alias-border-l2); }
      .tripo-dsh-tasks > button > span { overflow: hidden; text-overflow: ellipsis; }
      .tripo-dsh-studio { display: flex; flex: none; flex-direction: column; gap: 16px; }
      .tripo-dsh-stage { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
      .tripo-dsh-panel .tripo-dsh-stage > * { flex: none; margin: 0; }
      .tripo-dsh-panel .tripo-dsh-stage .tripo-dsh-controls { margin: 0; }
      .tripo-dsh-stages { overflow-x: auto; }
      .tripo-dsh-stages [role="tablist"] { box-sizing: border-box; display: grid; width: max-content; min-width: 100%; }
      .tripo-dsh-stages [role="tab"] { padding-inline: 4px; }
      .tripo-dsh-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; }
      .tripo-dsh-head strong { font-size: 15px; font-weight: 500; line-height: 22px; overflow-wrap: anywhere; }
      .tripo-dsh-head .tripo-dsh-status { margin-inline-end: auto; }
      .tripo-dsh-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-head .tripo-dsh-progress, .tripo-dsh-panel .tripo-dsh-head p { flex-basis: 100%; margin: 0; font-size: 12px; }
      .tripo-dsh-head .tripo-dsh-error { color: var(--dsw-alias-state-error-primary, #e5484d); }
      .tripo-dsh-files { display: flex; flex-direction: column; gap: 8px; padding-top: 16px; border-top: 0.5px solid var(--dsw-alias-border-l2, #8884); font-size: 12px; }
      .tripo-dsh-viewport { display: flex; flex-direction: column; min-width: 0; }
      .tripo-dsh-stagebox { position: relative; display: flex; flex-direction: column; min-height: 0; }
      .tripo-dsh-canvas { width: 100%; height: clamp(200px, 42vh, 480px); background: #202632; border-radius: 8px; overflow: hidden; }
      .tripo-dsh-canvas[data-play-mode="true"]:focus-within { outline: 2px solid var(--dsw-alias-link, #5472ff); outline-offset: 2px; }
      .tripo-dsh-stagebox .tripo-dsh-stats { position: absolute; top: 8px; inset-inline: 12px; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: rgb(255 255 255 / 60%); pointer-events: none; }
      .tripo-dsh-overlay { display: flex; flex: none; flex-direction: column; }
      .tripo-dsh-stagebox .tripo-dsh-overlay > * { max-width: 100%; box-sizing: border-box; margin: 0; padding: 4px; border-radius: var(--dsw-radius-md, 12px); color: var(--dsw-alias-label-primary, CanvasText); }
      .tripo-dsh-stagebox .tripo-dsh-overlay > p { padding: 4px 10px; font-size: 12px; overflow-wrap: anywhere; }
      .tripo-dsh-panel .tripo-dsh-overlay { margin-top: 8px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform); }
      .tripo-dsh-panel .tripo-dsh-overlay > * { justify-content: center; }
      .tripo-dsh-stagebox[data-background="light"] .tripo-dsh-canvas { background: #e9ebef; }
      .tripo-dsh-stagebox[data-background="light"] .tripo-dsh-stats { color: rgb(0 0 0 / 55%); }
      .tripo-dsh-overlay .tripo-dsh-toolbar { justify-content: center; gap: 2px; }
      .tripo-dsh-toolbar button[aria-pressed="true"] { background: var(--dsw-alias-button-ghost-active-fill, #ebeef2); }
      button.tripo-dsh-select { min-width: 0; max-width: 100%; justify-content: space-between; }
      .tripo-dsh-select > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tripo-dsh-select > svg { flex: none; color: var(--dsw-alias-label-tertiary); }
      span.tripo-dsh-wide { display: flex; min-width: 0; }
      .tripo-dsh-wide > .tripo-dsh-select { flex: 1; }
      .tripo-dsh-overlay .tripo-dsh-animation { gap: 8px; padding-inline: 10px; font-size: 12px; }
      .tripo-dsh-document { box-sizing: border-box; display: flex; flex-direction: column; height: 100%; }
      .tripo-dsh-document .tripo-dsh-stagebox { flex: 1; }
      .tripo-dsh-document .tripo-dsh-canvas { flex: 1; height: auto; min-height: 200px; border-radius: 0; }
      .tripo-dsh-document .tripo-dsh-overlay { position: absolute; inset-inline: 8px; bottom: 10px; align-items: center; gap: 6px; pointer-events: none; }
      .tripo-dsh-document .tripo-dsh-overlay > * { background: var(--dsw-alias-bg-layer-1, Canvas); box-shadow: var(--dsw-elevation-panel); pointer-events: auto; }
      .tripo-dsh-document > p { margin: 16px; }
      .tripo-dsh-versions { display: flex; flex-direction: column; min-width: 0; gap: 8px; }
      .tripo-dsh-versions header { display: flex; align-items: center; justify-content: space-between; min-height: 28px; font-size: 13px; font-weight: 500; }
      .tripo-dsh-timeline { list-style: none; display: flex; gap: 6px; overflow: auto; margin: 0; padding: 0; }
      .tripo-dsh-timeline li { flex: none; }
      .tripo-dsh-panel .tripo-dsh-timeline button { box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%; min-width: 132px; padding: 8px 10px; border: 0; border-radius: var(--dsw-radius-md, 12px); text-align: start; line-height: 20px; }
      .tripo-dsh-panel .tripo-dsh-timeline button[aria-pressed="true"] { background: var(--dsw-alias-button-ghost-active-fill); box-shadow: inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border); }
      .tripo-dsh-panel .tripo-dsh-timeline button:focus-visible { outline-offset: -2px; }
      .tripo-dsh-timeline .tripo-dsh-thumb { flex: none; width: 40px; height: 40px; border-radius: 8px; }
      .tripo-dsh-timeline small { display: block; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-progress { display: block; }
      .tripo-dsh-progress progress { width: min(100%, 220px); height: 8px; }
      @container (min-width: 520px) {
        .tripo-dsh-studio:not([data-preview]) { flex-direction: row; flex: 1; min-height: 0; }
        .tripo-dsh-studio:not([data-preview]) .tripo-dsh-stage { flex: 1; overflow: auto; padding-inline-end: 4px; }
        .tripo-dsh-studio:not([data-preview]) .tripo-dsh-versions { box-sizing: border-box; flex: 0 0 clamp(200px, 30%, 264px); padding-inline-start: 16px; border-inline-start: .5px solid var(--dsw-alias-border-l2); }
        .tripo-dsh-studio:not([data-preview]) .tripo-dsh-timeline { flex-direction: column; }
      }
      @container (min-width: 640px) {
        .tripo-dsh-studio[data-preview] { display: grid; grid-template-columns: clamp(280px, 40%, 380px) minmax(0, 1fr); grid-template-rows: minmax(320px, 1fr); flex: 1; min-height: 0; }
        .tripo-dsh-studio[data-preview] .tripo-dsh-stage { overflow: auto; padding-inline-end: 4px; }
        .tripo-dsh-viewport { grid-area: 1 / 2; overflow: auto; }
        .tripo-dsh-viewport .tripo-dsh-stagebox { flex: 1; }
        .tripo-dsh-viewport .tripo-dsh-canvas { flex: 1; height: auto; min-height: 200px; }
        .tripo-dsh-studio[data-preview] .tripo-dsh-versions { grid-column: 1 / -1; }
      }
      .tripo-dsh-controls, .tripo-dsh-task { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
      .tripo-dsh-controls { margin-bottom: 12px; }
      .tripo-dsh-task { justify-content: space-between; margin-top: 8px; }
      .tripo-dsh-animation label { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
      .tripo-dsh-task small { margin-inline-start: 4px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-dock { box-sizing: border-box; width: calc(100% - 2 * var(--dsh-composer-side-clearance, 0px) - 4 * var(--dsh-composer-dock-inset, 4px)); margin: 0 auto; }
      .tripo-dsh-dock-bar { position: relative; isolation: isolate; box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%; height: 36px; padding: 4px 12px; border: 0; border-radius: var(--dsw-radius-md, 10px); background: transparent; box-shadow: var(--dsw-elevation-panel, 0 1px 4px #0002); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; text-align: start; cursor: pointer; }
      .tripo-dsh-dock-bar::before { position: absolute; z-index: -1; inset: 0; border-radius: inherit; background: var(--dsw-specific-menu, Canvas); backdrop-filter: var(--dsw-menu-backdrop-filter); content: ''; pointer-events: none; }
      .tripo-dsh-dock-bar strong { flex: none; font-weight: 500; color: var(--dsw-alias-label-primary); }
      .tripo-dsh-dock-bar span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tripo-dsh-dock-bar:focus-visible { outline: 2px solid var(--dsw-alias-link, #5472ff); outline-offset: 2px; }
      @media (hover: hover) { .tripo-dsh-dock-bar:hover { color: var(--dsw-alias-label-primary); } }
      .tripo-dsh-badge { display: inline-flex; color: var(--dsw-alias-label-tertiary); }
      .tripo-dsh-command { display: flex; flex-direction: column; gap: 6px; font-size: 13px; }
      .tripo-dsh-command .tripo-dsh-task { margin: 0; }
      .tripo-dsh-card-header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; padding: 12px 20px 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-card-header [role="status"] { color: var(--dsw-alias-label-primary); }
      .tripo-dsh-card-body { padding: 12px 20px 20px; }
      .tripo-dsh-card-body p[role="alert"] { margin: 12px 0 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-card-body footer { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
      .tripo-dsh-command .tripo-dsh-task > span { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
      .tripo-dsh-result { padding: 10px; border: 1px solid var(--dsw-alias-label-quaternary, #8886); border-radius: 8px; }
      .tripo-dsh-texture { display: flex; flex-direction: column; gap: 12px; margin: 0; }
      .tripo-dsh-texture h3, .tripo-dsh-panel section h3 { font-size: 14px; font-weight: 500; margin: 0 0 8px; }
      .tripo-dsh-texture h3 { margin: 0; font-size: 13px; }
      .tripo-dsh-stage .tripo-dsh-texture h3 { display: none; }
      .tripo-dsh-texture label:not([class]) { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-texture textarea { display: block; width: 100%; box-sizing: border-box; resize: vertical; margin: 0; padding: 5px 8px; border: .5px solid var(--dsw-alias-border-l4, #8886); border-radius: var(--dsw-radius-md, 12px); outline: none; background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary, inherit); font: inherit; font-size: 14px; line-height: 22px; }
      .tripo-dsh-texture textarea:focus { border-color: var(--dsw-alias-state-business-primary, #4176e6); }
      .tripo-dsh-panel .tripo-dsh-texture p { margin: 0; font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
      .tripo-dsh-model-options { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 8px 16px; }
      .tripo-dsh-model-options > label:first-child { flex: 1 1 140px; min-width: 0; }
      .tripo-dsh-model-options > label:last-child { min-height: 36px; }
      .tripo-dsh-references { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md, 12px); }
      .tripo-dsh-texture .tripo-dsh-references > label { flex-flow: row wrap; align-items: center; justify-content: space-between; }
      .tripo-dsh-texture[data-dragging] .tripo-dsh-references { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-interactive-bg-hover); }
      .tripo-dsh-images { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .tripo-dsh-images img { width: 48px; height: 48px; object-fit: cover; border-radius: 6px; background: var(--dsw-alias-bg-layer-2, #8881); }
      .tripo-dsh-panel .tripo-dsh-texture .tripo-dsh-price { padding: 10px 12px; border-radius: 10px; background: var(--dsw-alias-bg-layer-2, #8881); color: var(--dsw-alias-label-primary); }
      .tripo-dsh-rigging { margin-block: 12px; }
      .tripo-dsh-rigging summary { width: fit-content; cursor: pointer; }
      .tripo-dsh-rigging select { margin-inline: 8px; font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-1); }
      .tripo-dsh-price small { display: block; margin-top: 4px; color: var(--dsw-alias-label-tertiary); }
      .tripo-dsh-approval[role="dialog"] { width: min(680px, 100%); max-height: 100%; padding: 0; overflow: auto; color: var(--dsw-alias-label-primary, CanvasText); }
      .tripo-dsh-assets { width: min(100%, 880px); margin-inline: auto; padding: 24px 24px 32px; }
      .tripo-dsh-assets h2 { margin-bottom: 16px; font-size: 18px; }
      .tripo-dsh-assets > .tripo-dsh-controls[aria-label] { margin-bottom: 12px; }
      .tripo-dsh-source { display: flex; align-items: center; gap: 8px; margin-bottom: 20px; font-size: 13px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-source .tripo-dsh-wide { flex: 0 1 280px; }
      .tripo-dsh-asset-grid { list-style: none; display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 16px; margin: 0; padding: 0; }
      .tripo-dsh-panel .tripo-dsh-asset-grid button { display: flex; flex-direction: column; align-items: stretch; gap: 4px; width: 100%; height: 100%; padding: 0 0 12px; overflow: hidden; border-color: var(--dsw-alias-border-l2, #8884); border-radius: 12px; text-align: start; }
      .tripo-dsh-asset-grid img, .tripo-dsh-asset-grid .tripo-dsh-thumb { display: block; flex: none; width: 100%; height: auto; aspect-ratio: 4 / 3; margin-bottom: 6px; object-fit: cover; border-radius: 0; background: var(--dsw-alias-bg-module-platform, #8881); }
      .tripo-dsh-asset-grid .tripo-dsh-thumb { display: flex; align-items: center; justify-content: center; box-sizing: border-box; padding: 16px; font-size: 12px; text-align: center; color: var(--dsw-alias-label-tertiary); }
      .tripo-dsh-asset-grid .tripo-dsh-thumb[data-missing] { outline: 1px dashed var(--dsw-alias-border-l3, #8886); outline-offset: -8px; color: var(--dsw-alias-label-secondary); }
      .tripo-dsh-asset-grid strong, .tripo-dsh-asset-grid small { padding-inline: 12px; overflow: hidden; }
      .tripo-dsh-asset-grid strong { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; font-size: 13px; font-weight: 500; line-height: 20px; overflow-wrap: anywhere; }
      .tripo-dsh-asset-grid small { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); text-overflow: ellipsis; white-space: nowrap; }
      [data-chat-flow-kind="command"]:has([data-tripo-dsh-ready]) { display: none; }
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
  ctx.inject(['sessions', 'uiWorkspace', 'remote.session'], scope => registerAssetLibrary(scope, namespace, asset => {
    open(asset.sessionId, [asset.taskId], asset.taskId, asset)
  }, (sessionId, path, options, signal) => ctx.remote.workspaceFiles.readBytes(sessionId, path, options, signal),
  (sessionId, path, signal) => ctx.remote.workspaceFiles.stat(sessionId, path, signal)))
  ctx.inject(['documentPreviews'], scope => {
    scope.effect(() => scope.documentPreviews.register({
      id: documentId, extensions: ['glb'], binaryExtensions: ['glb'], title: () => 'Tripo 3D', loading: 'renderer',
    }))
    const document = 'sidebar.right.tab.document'
    scope.slots.inject(document, () => scope.slots.register({
      name: document, key: documentId, locale: namespace, inject: sessionId => ({
        sessionId,
        readFile: (path, options, signal) => scope.remote.workspaceFiles.readBytes(sessionId, path, options, signal),
        commands: ctx.remote.commands,
      }),
    }, DocumentGlb))
  })

  const imageMediaTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }
  const extensionOf = name => /\.([a-z0-9]+)$/i.exec(name ?? '')?.[1]?.toLowerCase()
  const readImage = (sessionId, path) => async () => {
    const reply = await ctx.remote.workspaceFiles.readBytes(sessionId, path, {}, undefined)
    if (!reply.ok) throw new Error('Image unavailable')
    return new Blob([reply.value.data], { type: imageMediaTypes[extensionOf(path)] })
  }
  const generateAction = (sessionId, name, read) => ({
    id: 'tripo.generate', label: guideText().menuGenerate, failureLabel: guideText().menuFailed,
    run: async () => {
      const blob = await read()
      const type = Object.values(imageMediaTypes).includes(blob.type) ? blob.type : imageMediaTypes[extensionOf(name)]
      if (!type) throw new Error('Unsupported image')
      requestImages(sessionId, [new File([blob], name, { type })])
      open(sessionId, [])
    },
  })
  const matchesTask = (path, task) => [task.modelPath, task.exportPath].some(file => file && (path === file || path.endsWith(`/${file}`)))
  async function findTask(sessionId, path, signal) {
    const known = [...workspaceFor(sessionId).tasks.values()].find(task => matchesTask(path, task))
    if (known || !ctx.remote.tripoTexture) return known
    const reply = await ctx.remote.tripoTexture.versions(sessionId, {}, signal)
    const models = reply.ok ? reply.value.models ?? [] : []
    return models.find(task => matchesTask(path, task))
  }
  ctx.inject(['contextMenus'], scope => {
    scope.effect(() => scope.contextMenus.register({
      id: 'tripo.image', target: 'image', order: 400,
      resolve: target => {
        const sessionId = target.sessionId ?? ctx.sidebarRight.mounted.getSnapshot()
        if (!sessionId || ctx.sidebarRight.mounted.getSnapshot() !== sessionId) return []
        const name = target.name ?? target.path?.split(/[\\/]/).pop() ?? 'image.png'
        return [generateAction(sessionId, name, target.path && target.sessionId ? readImage(sessionId, target.path)
          : async () => (await fetch(target.url)).blob())]
      },
    }))
    scope.effect(() => scope.contextMenus.register({
      id: 'tripo.file', target: 'file', order: 400,
      resolve: async ({ sessionId, path }, signal) => {
        if (ctx.sidebarRight.mounted.getSnapshot() !== sessionId) return []
        if (imageMediaTypes[extensionOf(path)]) return [generateAction(sessionId, path.split(/[\\/]/).pop(), readImage(sessionId, path))]
        if (!/\.(?:glb|gltf|fbx|obj|stl|usdz|3mf)$/i.test(path)) return []
        const task = await findTask(sessionId, path, signal).catch(() => undefined)
        return task ? [{ id: 'tripo.open', label: guideText().menuOpenStudio, run: () => open(sessionId, [task.taskId], task.taskId, task) }] : []
      },
    }))
  })

  const tabSlot = 'sidebar.right.pane.tab'
  const commands = ctx.remote.commands
  const recordedAssets = sessionId => ctx.get('sessions')?.list.getSnapshot().byId[sessionId]?.projectionValues?.tripoAssets?.assets
  const registerWorkspace = (scope, textureApi) => scope.slots.inject(tabSlot, () => scope.slots.register({
    name: tabSlot, key: tabId, locale: namespace, inject: (sessionId) => ({
      sessionId, textureApi, commands, sidebarRight: ctx.sidebarRight, recordedAssets,
      readFile: (path, options, signal) => scope.remote.workspaceFiles.readBytes(sessionId, path, options, signal),
    }),
  }, Workspace))
  if (typeof ctx.remote.$mount === 'function') {
    ctx.inject(['remote'], scope => scope.remote.$mount({ package: textureRemotePackage, descriptors: textureEndpoints }))
    ctx.inject(['remote.tripoTexture'], scope => registerWorkspace(scope, scope.remote.tripoTexture))
  } else {
    registerWorkspace(ctx)
  }

  const header = 'conversation.session.header.actions'
  ctx.inject(['remote'], async scope => {
    if (typeof scope.remote.$mount !== 'function') return
    return await scope.remote.$mount({ package: '@vastai/tripo-dsh', descriptors: [taskRecoveryEndpoint] })
  })
  ctx.inject(['remote.tripoTasks'], scope => {
    const resume = (sessionId, signal) => scope.remote.tripoTasks.resume(sessionId, signal)
    scope.slots.inject(header, () => scope.slots.register({
      name: header, id: 'tripo-task-recovery', locale: namespace, inject: sessionId => ({ sessionId, resume }),
    }, SessionTaskRecovery))
    const badge = 'sidebar.session.row.trailing'
    scope.slots.inject(badge, () => scope.slots.register({
      name: badge, id: 'tripo-tasks', order: 50, locale: namespace,
      inject: () => ({ resume, activeSession: ctx.sidebarRight.mounted }),
    }, SessionBadge))
  })
  ctx.slots.inject(header, () => ctx.slots.register({
    name: header, id: tabId, locale: namespace,
    inject: (sessionId) => ({ openWorkspace: () => open(sessionId, []) }),
  }, ({ openWorkspace, t }) => <span className="tripo-dsh-header">
    <Button variant="outline" size="sm" title={t('openWorkspace')} onClick={openWorkspace}>Tripo 3D</Button>
  </span>))

  const dockSlot = 'conversation.input.dock'
  ctx.slots.inject(dockSlot, () => ctx.slots.register({
    name: dockSlot, id: 'tripo-tasks', order: 30, locale: namespace,
    inject: (sessionId) => ({ openTask: (task) => open(sessionId, [task.taskId], task.taskId, task) }),
  }, TaskDock))

  const commandSlot = 'conversation.chat.commandview'
  ctx.slots.inject(commandSlot, () => ctx.slots.register({
    name: commandSlot, key: 'tripo', locale: namespace,
    inject: (sessionId) => ({
      readFile: (path, options, signal) => ctx.remote.workspaceFiles.readBytes(sessionId, path, options, signal),
      openTask: (task) => open(sessionId, [task.taskId], task.taskId, task),
      openFile: (path) => ctx.sidebarRight.openResource(fileAddress(sessionId, path), {}),
    }),
  }, CommandCard))

  ctx.inject(['actionCards'], scope => {
    scope.effect(() => scope.actionCards.register({
      action: nextStepAction, locale: namespace,
      Body: props => <NextStepCard {...props} openTask={(task) => open(props.sessionId, [task.taskId], task.taskId, task)}
        onSubmitted={(receipt) => remember(props.sessionId, [receipt.taskId], undefined, receipt)} />,
    }))
  })

  const toolSlot = 'tool.call.toolview'
  ctx.slots.inject(toolSlot, () => ctx.slots.register({
    name: toolSlot, key: demoToolName, locale: namespace,
    inject: (sessionId) => ({ sessionId, openTask: (ids, id) => open(sessionId, ids, id) }),
  }, ResultCard))
  for (const [key, Card] of [[taskToolName, TaskCard], [submitToolName, TaskCard],
    [batchToolName, BatchTaskCard], [batchSubmitToolName, BatchSubmitCard]]) {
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
