import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { readWorkspaceModel, taskRecoveryKey } from '../plugin/workspace.js'
import { startCreatorSession } from './creator.jsx'
import { MenuSelect } from './select.jsx'
import { previewMediaType } from './preview.mjs'

const panel = 'tripo-assets'
const recentSessions = 6
const stages = ['generate', 'texture', 'rig', 'retarget', 'decimate', 'segment', 'convert']

function AssetThumb({ asset, readFile, statFile, t }) {
  const [view, setView] = useState({ url: '', missing: false })
  const { sessionId, previewPath } = asset
  const file = asset.modelPath ?? asset.exportPath
  useEffect(() => {
    const controller = new AbortController()
    let objectUrl = ''
    setView({ url: '', missing: false })
    const read = async signal => {
      if (previewPath) {
        const reply = await readWorkspaceModel((path, options, readSignal) => readFile(sessionId, path, options, readSignal), previewPath, signal)
        if (reply?.ok || reply?.error?.code !== 'workspace-file/not-found') return reply
      }
      return await statFile(sessionId, file, signal)
    }
    read(controller.signal).then(reply => {
      if (controller.signal.aborted || !reply) return
      if (!reply.ok) {
        if (reply.error?.code === 'workspace-file/not-found') setView({ url: '', missing: true })
        return
      }
      const data = reply.value?.data instanceof Uint8Array ? reply.value.data : reply.value instanceof Uint8Array ? reply.value : null
      const type = previewMediaType(data)
      if (!type) return
      objectUrl = URL.createObjectURL(new Blob([data], { type }))
      setView({ url: objectUrl, missing: false })
    }).catch(() => {})
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [sessionId, previewPath, file, readFile, statFile])
  if (view.url) return <img src={view.url} alt="" />
  return <span className="tripo-dsh-thumb" data-missing={view.missing ? '' : undefined}>{view.missing ? t('assetMissing') : '3D'}</span>
}

function AssetPage({ catalog, refresh, readFile, statFile, openAsset, create, t }) {
  const { ids, byId } = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot)
  const sessions = ids.map(id => byId[id]).filter(row => row && !row.blank && row.origin !== 'subagent')
  const [selected, setSelected] = useState('')
  const [openFailed, setOpenFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const filter = sessions.some(row => row.id === selected) ? selected : ''
  const rows = filter ? sessions.filter(row => row.id === filter) : sessions
  // Conversations saved before the asset index existed have no cached row until DSH reads their log again.
  const unindexed = (filter ? rows : sessions.slice(0, recentSessions)).filter(row => !row.projectionValues?.tripoAssets).map(row => row.id).join('\n')
  useEffect(() => {
    let active = true
    setLoading(Boolean(unindexed))
    if (unindexed) Promise.allSettled(unindexed.split('\n').map(id => refresh?.(id))).then(() => active && setLoading(false))
    return () => { active = false }
  }, [unindexed, refresh])
  const listed = row => {
    const value = row.projectionValues?.tripoAssets?.assets
    return Array.isArray(value) ? value.filter(asset => asset?.modelPath || asset?.exportPath) : undefined
  }
  // A conversation without an index may still hold assets; only an index with none hides it from the picker.
  const sources = sessions.filter(row => row.id === filter || listed(row)?.length !== 0)
  const assets = rows.flatMap(row => (listed(row) ?? []).map(asset => ({ ...asset, sessionId: row.id })))
    .sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
  const title = (row) => row.displayTitle || row.title || row.id
  const prompt = asset => typeof asset.prompt === 'string' ? asset.prompt.trim() : ''
  const stage = asset => stages.includes(asset.operation) ? t(`stage_${asset.operation}`) : ''
  const name = asset => prompt(asset) || (stage(asset) ? `${stage(asset)} · ${asset.taskId.slice(0, 8)}` : t('assetUntitled', { id: asset.taskId.slice(0, 8) }))
  const details = asset => [prompt(asset) && stage(asset), Number.isFinite(asset.time) && new Date(asset.time).toLocaleDateString(),
    !filter && title(byId[asset.sessionId] ?? { id: asset.sessionId })].filter(Boolean).join(' · ')
  return <section className="tripo-dsh-panel tripo-dsh-assets" aria-label={t('assets')}>
    <h2>{t('assets')}</h2>
    <div className="tripo-dsh-controls" aria-label={t('creatorTemplates')}>
      <Button variant="outline" size="sm" onClick={() => create(t)}>{t('creatorNew')}</Button>
      <Button variant="outline" size="sm" onClick={() => create(t, 'character')}>{t('creatorCharacter')}</Button>
      <Button variant="outline" size="sm" onClick={() => create(t, 'prop')}>{t('creatorProp')}</Button>
    </div>
    <label className="tripo-dsh-source">{t('assetSource')}
      <MenuSelect label={t('assetSource')} className="tripo-dsh-wide" value={filter} onChange={id => { setSelected(id); setOpenFailed(false) }}
        options={[{ id: '', label: t('assetRecent') }, ...sources.length ? [{ type: 'separator', id: 'sessions' }] : [], ...sources.map(row => {
          const count = listed(row)?.length
          return { id: row.id, label: count ? `${title(row)} (${count})` : title(row) }
        })]} />
    </label>
    {!assets.length && <p>{t(loading ? 'loading' : 'assetEmpty')}</p>}
    {openFailed && <p role="status">{t('assetOpenFailed')}</p>}
    <ul className="tripo-dsh-asset-grid">
      {assets.map(asset => <li key={`${asset.sessionId}/${taskRecoveryKey(asset)}`}>
        <button type="button" title={asset.taskId} onClick={() => { setOpenFailed(false); openAsset(asset, () => setOpenFailed(true)) }}>
          <AssetThumb asset={asset} readFile={readFile} statFile={statFile} t={t} />
          <strong>{name(asset)}</strong>
          <small>{details(asset)}</small>
        </button>
      </li>)}
    </ul>
  </section>
}

export function registerAssetLibrary(ctx, namespace, openWorkspace, readFile, statFile) {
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
      refresh: sessionId => ctx.sessions.refreshProjections?.(sessionId),
      readFile: readFile ?? ((sessionId, path, options, signal) => ctx.remote.workspaceFiles.readBytes(sessionId, path, options, signal)),
      statFile: statFile ?? ((sessionId, path, signal) => ctx.remote.workspaceFiles.stat(sessionId, path, signal)),
      openAsset, create: (t, template) => startCreatorSession(ctx.uiWorkspace, t, template),
    }),
  }, AssetPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: panel, order: -95, label: () => t('assets'),
  }, () => <span aria-hidden="true">3D</span>))
}
