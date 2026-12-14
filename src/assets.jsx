import { useEffect, useState, useSyncExternalStore } from 'react'
import { readWorkspaceModel, taskRecoveryKey } from '../plugin/workspace.js'
import { startCreatorSession } from './creator.jsx'

const panel = 'tripo-assets'

function AssetThumb({ sessionId, path, readFile, label }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!path) return undefined
    const controller = new AbortController()
    let objectUrl = ''
    readWorkspaceModel((file, options, signal) => readFile(sessionId, file, options, signal), path, controller.signal).then(reply => {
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
  }, [sessionId, path, readFile])
  return url ? <img src={url} alt={label} /> : <span className="tripo-dsh-thumb" aria-hidden="true" />
}

function AssetPage({ catalog, readFile, openAsset, create, t }) {
  const { ids, byId } = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot)
  const sessions = ids.map(id => byId[id]).filter(row => row && !row.blank && row.origin !== 'subagent')
  const [selected, setSelected] = useState('')
  const [openFailed, setOpenFailed] = useState(false)
  const filter = sessions.some(row => row.id === selected) ? selected : ''
  const rows = filter ? sessions.filter(row => row.id === filter) : sessions
  const assets = rows.flatMap(row => {
    const listed = row.projectionValues?.tripoAssets?.assets
    return Array.isArray(listed) ? listed.filter(asset => asset?.modelPath || asset?.exportPath).map(asset => ({ ...asset, sessionId: row.id })) : []
  }).sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
  const title = (row) => row.displayTitle || row.title || row.id
  const label = asset => (typeof asset.prompt === 'string' && asset.prompt.trim()) || asset.operation || asset.taskId
  return <section className="tripo-dsh-panel tripo-dsh-assets" aria-label={t('assets')}>
    <h2>{t('assets')}</h2>
    <div className="tripo-dsh-controls" aria-label={t('creatorTemplates')}>
      <button type="button" onClick={() => create(t)}>{t('creatorNew')}</button>
      <button type="button" onClick={() => create(t, 'character')}>{t('creatorCharacter')}</button>
      <button type="button" onClick={() => create(t, 'prop')}>{t('creatorProp')}</button>
    </div>
    <div className="tripo-dsh-controls tripo-dsh-animation">
      <label>{t('assetSource')}
        <select value={filter} onChange={event => { setSelected(event.target.value); setOpenFailed(false) }}>
          <option value="">{t('assetRecent')}</option>
          {sessions.map(row => <option key={row.id} value={row.id}>{title(row)}</option>)}
        </select>
      </label>
    </div>
    {!assets.length && <p>{t('assetEmpty')}</p>}
    {openFailed && <p role="status">{t('assetOpenFailed')}</p>}
    <ul className="tripo-dsh-asset-grid">
      {assets.map(asset => <li key={`${asset.sessionId}/${taskRecoveryKey(asset)}`}>
        <button type="button" onClick={() => { setOpenFailed(false); openAsset(asset, () => setOpenFailed(true)) }}>
          <AssetThumb sessionId={asset.sessionId} path={asset.previewPath} readFile={readFile} label={label(asset)} />
          <strong>{title(byId[asset.sessionId] ?? { id: asset.sessionId })}</strong>
          <small>{label(asset)}</small>
        </button>
      </li>)}
    </ul>
  </section>
}

export function registerAssetLibrary(ctx, namespace, openWorkspace, readFile) {
  const mounted = ctx.sidebarRight.mounted
  let cancel = () => {}
  ctx.effect(() => () => cancel())
  const openAsset = (asset, onFailure) => {
    cancel()
    let frame = 0
    let dispose = () => {}
    const timeout = setTimeout(() => { cancel(); onFailure() }, 5000)
    cancel = () => { clearTimeout(timeout); cancelAnimationFrame(frame); dispose() }
    const check = () => {
      if (mounted.getSnapshot() !== asset.sessionId || frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (mounted.getSnapshot() !== asset.sessionId) return
        cancel()
        openWorkspace(asset)
      })
    }
    try {
      dispose = mounted.subscribe(check)
      ctx.uiWorkspace.openSession(asset.sessionId)
      check()
    } catch {
      cancel()
      onFailure()
    }
  }
  const t = ctx.locale.bind(namespace)
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: panel, locale: namespace, inject: () => ({
      catalog: ctx.sessions.list,
      readFile: readFile ?? ((sessionId, path, options, signal) => ctx.remote.workspaceFiles.readBytes(sessionId, path, options, signal)),
      openAsset, create: (t, template) => startCreatorSession(ctx.uiWorkspace, t, template),
    }),
  }, AssetPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: panel, order: -95, label: () => t('assets'),
  }, () => <span aria-hidden="true">3D</span>))
}
