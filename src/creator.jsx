import { useState, useSyncExternalStore } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { MenuSelect } from './select.jsx'

const preset = 'tripo-3d-creator'
const settingsEntry = 'tripo-3d'
const packageName = '@vastai/tripo-dsh'
const templates = { character: 'creatorCharacterDraft', prop: 'creatorPropDraft', connection: 'creatorConnectionDraft' }

export function startCreatorSession(uiWorkspace, t, template, workspaceId) {
  const prompt = template === undefined ? undefined : t(templates[template])
  uiWorkspace.startSession(workspaceId, {
    agentPreset: preset,
    ...(prompt === undefined ? {} : { prompt, whenDraftExists: 'append' }),
  })
}

function CreatorSettings({ useSettings, saveSettings, startSession, t }) {
  const settings = useSettings()
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(null)
  const ready = settings.status === 'ready'
  const writable = ready && settings.writable
  const change = (field, value) => {
    setDraft(current => ({
      revision: current?.revision ?? settings.revision,
      values: { ...current?.values, [field]: value },
    }))
    setNotice(null)
  }
  const save = async (event) => {
    event.preventDefault()
    if (!draft || !writable || busy) return
    setBusy(true)
    try {
      const accepted = await saveSettings(Object.entries(draft.values).map(([field, value]) => (
        { op: 'set', path: [field], value }
      )), draft.revision)
      if (accepted) setDraft(null)
      setNotice(accepted ? 'creatorSettingsSaved' : 'creatorSettingsRefused')
    } catch {
      setNotice('creatorSettingsRefused')
    } finally {
      setBusy(false)
    }
  }
  return <section className="tripo-dsh-result" aria-label={t('creatorSettings')}>
    <h3>{t('creatorSettings')}</h3>
    {!ready ? <p role="status">{t(settings.status === 'loading' ? 'loading' : 'creatorSettingsUnavailable')}</p> : <form onSubmit={save}>
      <div className="tripo-dsh-controls tripo-dsh-animation">
        <label>{t('creatorDefaultRegion')}
          <MenuSelect label={t('creatorDefaultRegion')} value={draft?.values.defaultRegion ?? settings.value.defaultRegion}
            disabled={!writable || busy} onChange={(value) => change('defaultRegion', value)} options={[
              { id: 'auto', label: t('creatorRegionAuto') },
              { id: 'cn', label: t('creatorRegionCn') },
              { id: 'ov', label: t('creatorRegionOv') },
            ]} />
        </label>
        <label>{t('creatorExportFormat')}
          <MenuSelect label={t('creatorExportFormat')} value={draft?.values.exportFormat ?? settings.value.exportFormat}
            disabled={!writable || busy} onChange={(value) => change('exportFormat', value)}
            options={['GLB', 'FBX', 'OBJ'].map(format => ({ id: format, label: format }))} />
        </label>
      </div>
      <p>{t('creatorSettingsScope')}</p>
      <div className="tripo-dsh-controls">
        <Button type="submit" variant="primary" size="sm" disabled={!writable || busy || !draft}>{t('creatorSaveSettings')}</Button>
        {draft && <Button variant="outline" size="sm" disabled={busy} onClick={() => { setDraft(null); setNotice(null) }}>
          {t('creatorDiscardSettings')}
        </Button>}
      </div>
      {!writable && <p role="status">{t('creatorSettingsReadonly')}</p>}
      {notice && <p role="status">{t(notice)}</p>}
    </form>}
    <div className="tripo-dsh-controls" aria-label={t('creatorTemplates')}>
      <Button variant="outline" size="sm" onClick={() => startSession(t, 'character')}>{t('creatorCharacter')}</Button>
      <Button variant="outline" size="sm" onClick={() => startSession(t, 'prop')}>{t('creatorProp')}</Button>
      <Button variant="outline" size="sm" onClick={() => startSession(t, 'connection')}>{t('creatorCheckConnection')}</Button>
    </div>
  </section>
}

function ConnectionCard({ phase, block, t }) {
  if (phase !== 'result') return <p>{t('loading')}</p>
  const text = block.content?.find(item => item.type === 'text')?.text
  let result
  try {
    if (!block.isError && typeof text === 'string') result = JSON.parse(text)
  } catch {
    return <p>{t('creatorConnectionUnavailable')}</p>
  }
  const regionKey = { cn: 'creatorRegionCn', ov: 'creatorRegionOv' }
  if (!result || !Object.hasOwn(regionKey, result.region)) return <p>{t('creatorConnectionUnavailable')}</p>
  const details = { region: t(regionKey[result.region]), profile: result.profile ?? t('defaultProfile') }
  if (result.status === 'connected') return <p>{t('creatorConnectionConnected', details)}</p>
  if (result.status === 'regionMismatch' && Object.hasOwn(regionKey, result.expectedRegion)) {
    return <p>{t('creatorConnectionMismatch', { ...details, expectedRegion: t(regionKey[result.expectedRegion]) })}</p>
  }
  return <p>{t('creatorConnectionUnavailable')}</p>
}

export function registerCreatorClient(ctx, namespace) {
  const toolSlot = 'tool.call.toolview'
  ctx.slots.inject(toolSlot, () => ctx.slots.register({
    name: toolSlot, key: 'tripo_connection', locale: namespace,
  }, ConnectionCard))

  ctx.inject(['configForms', 'uiWorkspace'], scope => {
    const form = scope.configForms.get(settingsEntry)
    const subscribe = (listener) => form.subscribe(listener)
    const snapshot = () => form.getSnapshot()
    const settingsSlot = 'plugins.bundle.config'
    scope.effect(() => scope.configForms.whileServed([settingsEntry], () => scope.slots.inject(settingsSlot, () => (
      scope.slots.register({
        name: settingsSlot, key: packageName, locale: namespace,
        inject: () => ({
          useSettings: () => useSyncExternalStore(subscribe, snapshot),
          saveSettings: (ops, revision) => form.mutate(ops, revision),
          startSession: (t, template) => startCreatorSession(scope.uiWorkspace, t, template),
        }),
      }, CreatorSettings)
    ))))
  })
}
