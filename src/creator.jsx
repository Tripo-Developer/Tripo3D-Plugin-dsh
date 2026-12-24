import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { isRegionalVerificationUrl } from '../plugin/workspace.js'

const preset = 'tripo-3d-creator'
const settingsEntry = 'tripo-3d'
const packageName = '@vastai/tripo-dsh'
const templates = { character: 'creatorCharacterDraft', prop: 'creatorPropDraft', connection: 'creatorConnectionDraft' }

const accountWatchers = new Set()
let accountEpoch = 0
let accountFetchSeq = 0
let sharedAccountApi

export function notifyTripoAccountChanged() {
  accountEpoch += 1
  for (const listener of accountWatchers) listener()
}

export function setTripoAccountApi(api) {
  if (sharedAccountApi === api) return
  sharedAccountApi = api
  notifyTripoAccountChanged()
}

export function getTripoAccountApi() {
  return sharedAccountApi
}

function subscribeAccountEpoch(listener) {
  accountWatchers.add(listener)
  return () => accountWatchers.delete(listener)
}

function unwrapRemoteReply(reply) {
  if (!reply || typeof reply !== 'object') return null
  if ('ok' in reply) {
    if (!reply.ok) throw new Error(reply.error?.message || 'Tripo account service unavailable')
    return reply.value
  }
  return reply
}

function openExternalVerificationUrl(url, region) {
  if (!isRegionalVerificationUrl(url, region)) return false
  try {
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer')
      return true
    }
  } catch {}
  return false
}

export function useTripoAccount(explicitAccountApi, preferredRegion, enabled = true) {
  const epoch = useSyncExternalStore(subscribeAccountEpoch, () => accountEpoch)
  const accountApi = enabled ? (explicitAccountApi ?? sharedAccountApi) : null
  const [state, setState] = useState({ loading: Boolean(accountApi), status: null, settledSeq: 0 })
  const [manualTick, setManualTick] = useState(0)

  const refresh = useCallback(() => {
    setManualTick(n => n + 1)
  }, [])

  useEffect(() => {
    if (!accountApi || !enabled || typeof window === 'undefined') return
    let lastFocusRefreshAt = 0
    const onResumeFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastFocusRefreshAt < 1500) return
      lastFocusRefreshAt = now
      setManualTick(n => n + 1)
    }
    window.addEventListener('focus', onResumeFocus)
    document?.addEventListener?.('visibilitychange', onResumeFocus)
    return () => {
      window.removeEventListener('focus', onResumeFocus)
      document?.removeEventListener?.('visibilitychange', onResumeFocus)
    }
  }, [accountApi, enabled])

  useEffect(() => {
    if (!accountApi || typeof accountApi.status !== 'function') {
      setState({ loading: false, status: null, settledSeq: accountFetchSeq })
      return
    }
    const seq = ++accountFetchSeq
    const controller = new AbortController()
    setState(prev => ({ ...prev, loading: true }))
    const region = preferredRegion === 'cn' || preferredRegion === 'ov' ? preferredRegion : undefined
    Promise.resolve(accountApi.status(region ? { region } : {}, controller.signal))
      .then(reply => {
        if (controller.signal.aborted) return
        setState({ loading: false, status: unwrapRemoteReply(reply), settledSeq: seq })
      })
      .catch(() => {
        if (!controller.signal.aborted) setState(prev => ({ loading: false, status: prev.status, settledSeq: seq }))
      })
    return () => controller.abort()
  }, [accountApi, preferredRegion, epoch, manualTick])

  const pendingKey = state.status?.pendingLogin
    ? `${state.status.pendingLogin.region}:${state.status.pendingLogin.user_code}`
    : ''

  useEffect(() => {
    if (!pendingKey || !accountApi) return
    const timer = setInterval(() => {
      setManualTick(n => n + 1)
    }, 3000)
    return () => clearInterval(timer)
  }, [pendingKey, accountApi])

  return { ...state, accountApi, refresh }
}

export function startCreatorSession(uiWorkspace, t, template, workspaceId) {
  const prompt = template === undefined ? undefined : t(templates[template])
  uiWorkspace.startSession(workspaceId, {
    agentPreset: preset,
    ...(prompt === undefined ? {} : { prompt, whenDraftExists: 'append' }),
  })
}

function formatNumber(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString() : '0'
}

function CreatorAccountSection({ accountApi: explicitAccountApi, preferredRegion, t }) {
  const [siteRegion, setSiteRegion] = useState(preferredRegion === 'cn' || preferredRegion === 'ov' ? preferredRegion : 'cn')
  const [userSelectedRegion, setUserSelectedRegion] = useState(false)
  const [localPending, setLocalPending] = useState(null)
  const [showKeyForm, setShowKeyForm] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState('')
  const [feedback, setFeedback] = useState(null)
  const [errorDetail, setErrorDetail] = useState('')
  const statusQueryRegion = userSelectedRegion ? siteRegion : preferredRegion
  const { loading, status, settledSeq, accountApi, refresh } = useTripoAccount(explicitAccountApi, statusQueryRegion)

  useEffect(() => {
    const serverPendingRegion = status?.pendingLogin?.region
    if (localPending && settledSeq >= localPending.minFetchSeq && !status?.pendingLogin) {
      setLocalPending(null)
    }
    if (!userSelectedRegion && (serverPendingRegion === 'cn' || serverPendingRegion === 'ov')) {
      setSiteRegion(serverPendingRegion)
      return
    }
    if (status?.connected && (status.region === 'cn' || status.region === 'ov')) {
      if (!status.pendingLogin) {
        setErrorDetail('')
        if (userSelectedRegion && siteRegion === status.region && (!localPending || settledSeq >= localPending.minFetchSeq)) {
          setUserSelectedRegion(false)
        } else if (!userSelectedRegion) {
          setSiteRegion(status.region)
        }
      }
    } else if (!status?.connected && !userSelectedRegion && (preferredRegion === 'cn' || preferredRegion === 'ov')) {
      setSiteRegion(preferredRegion)
    }
  }, [status?.connected, status?.region, status?.pendingLogin, settledSeq, localPending, preferredRegion, siteRegion, userSelectedRegion])

  if (!accountApi) return null

  const regionName = (r) => t(r === 'cn' ? 'creatorRegionCn' : 'creatorRegionOv')
  const activeRegionForLinks = !userSelectedRegion && status?.connected && !status?.pendingLogin && (status.region === 'cn' || status.region === 'ov')
    ? status.region
    : siteRegion
  const topUpUrl = activeRegionForLinks === 'cn' ? 'https://developers.tripo3d.com' : 'https://developers.tripo3d.ai'
  const localStillWaiting = Boolean(localPending && localPending.region === siteRegion && settledSeq < localPending.minFetchSeq)
  const candidatePending = status?.pendingLogin?.region === siteRegion
    ? status.pendingLogin
    : (!status?.pendingLogin && localStillWaiting ? localPending : null)
  const pending = (candidatePending?.status === 'waiting_for_approval'
    && candidatePending.region === siteRegion
    && isRegionalVerificationUrl(candidatePending.verification_url, siteRegion))
    ? candidatePending
    : null

  const handleRegionChange = (event) => {
    const nextRegion = event.target.value
    setUserSelectedRegion(true)
    setSiteRegion(nextRegion)
    setLocalPending(null)
    setFeedback(null)
    setErrorDetail('')
  }

  const handleBrowserSignIn = async () => {
    if (busy) return
    setBusy('signin')
    setLocalPending(null)
    setFeedback(null)
    setErrorDetail('')
    try {
      const loginResult = unwrapRemoteReply(await accountApi.signIn({ region: siteRegion }))
      if (loginResult?.status === 'logged_in') {
        setUserSelectedRegion(false)
        setFeedback('accountSignedIn')
      } else if (
        loginResult?.status === 'waiting_for_approval'
        && loginResult.region === siteRegion
        && isRegionalVerificationUrl(loginResult.verification_url, siteRegion)
      ) {
        setLocalPending({ ...loginResult, minFetchSeq: accountFetchSeq + 1 })
        openExternalVerificationUrl(loginResult.verification_url, siteRegion)
      }
      notifyTripoAccountChanged()
    } catch (err) {
      setLocalPending(null)
      setFeedback('accountSignInFailed')
      const msg = err instanceof Error && err.message && err.message !== 'Tripo account service unavailable' ? err.message : ''
      setErrorDetail(msg)
    } finally {
      setBusy('')
    }
  }

  const handleSaveKey = async (event) => {
    event.preventDefault()
    if (busy || !apiKey.trim()) return
    setBusy('savekey')
    setFeedback(null)
    setErrorDetail('')
    try {
      await unwrapRemoteReply(await accountApi.saveKey({ region: siteRegion, apiKey: apiKey.trim() }))
      setApiKey('')
      setShowKeyForm(false)
      setLocalPending(null)
      setUserSelectedRegion(false)
      setFeedback('accountKeySaved')
      notifyTripoAccountChanged()
    } catch (err) {
      setFeedback('accountAuthFailed')
      const msg = err instanceof Error && err.message && err.message !== 'Tripo account service unavailable' ? err.message : ''
      setErrorDetail(msg)
    } finally {
      setBusy('')
    }
  }

  const handleSignOut = async () => {
    if (busy) return
    setBusy('signout')
    setLocalPending(null)
    setFeedback(null)
    setErrorDetail('')
    try {
      await unwrapRemoteReply(await accountApi.signOut({}))
      setFeedback('accountSignedOut')
      notifyTripoAccountChanged()
    } catch {
      setFeedback('accountAuthFailed')
    } finally {
      setBusy('')
    }
  }

  return <section className="tripo-dsh-result tripo-dsh-account-card" aria-label={t('accountSectionTitle')}>
    <div className="tripo-dsh-task">
      <h3>{t('accountSectionTitle')}</h3>
      <span className="tripo-dsh-badge" data-connected={Boolean(status?.connected)}>
        {status?.connected
          ? t('accountConnectedBadge', { region: regionName(status.region) })
          : t('accountDisconnectedBadge')}
      </span>
    </div>

    {status?.connected && <div className="tripo-dsh-account-summary">
      <p>
        <strong>{t('accountBalanceLabel', { balance: formatNumber(status.balance) })}</strong>
        {typeof status.frozen === 'number' && status.frozen > 0 && ` · ${t('accountFrozenLabel', { frozen: formatNumber(status.frozen) })}`}
        {status.maskedKey && <> · <code>{status.maskedKey}</code></>}
      </p>
      <small>
        {status.source === 'env'
          ? t('accountSourceEnv')
          : t('accountSourceProfile', { profile: status.profile ?? 'default' })}
      </small>
    </div>}

    <div className="tripo-dsh-controls tripo-dsh-animation">
      <label>{t('accountSiteRegion')}
        <select value={siteRegion} disabled={Boolean(busy)} onChange={handleRegionChange}>
          <option value="cn">{t('creatorRegionCn')}</option>
          <option value="ov">{t('creatorRegionOv')}</option>
        </select>
      </label>
      <button type="button" disabled={Boolean(busy)} onClick={handleBrowserSignIn}>
        {t(busy === 'signin' ? 'accountStartingSignIn' : 'accountBrowserSignIn')}
      </button>
      <button type="button" disabled={Boolean(busy)} onClick={() => { setShowKeyForm(v => !v); setFeedback(null) }}>
        {t(showKeyForm ? 'accountHideKeyForm' : 'accountToggleKeyForm')}
      </button>
      <button type="button" disabled={Boolean(busy) || loading} onClick={refresh}>
        {t('accountRefresh')}
      </button>
      <a className="tripo-dsh-link-btn" href={topUpUrl} target="_blank" rel="noopener noreferrer">
        {t('accountTopUp')}
      </a>
      {((status?.connected && status.source === 'profile') || status?.hasStoredProfile) && <button type="button" disabled={Boolean(busy)} onClick={handleSignOut}>
        {t(status?.source === 'env' ? 'accountClearStoredProfile' : 'accountSignOut')}
      </button>}
    </div>

    {pending && <div className="tripo-dsh-device-box" role="status">
      <p>{t('accountDeviceWaiting', { minutes: Math.max(1, Math.round((pending.expires_in ?? 600) / 60)) })}</p>
      <div className="tripo-dsh-controls">
        <a className="tripo-dsh-link-btn" href={pending.verification_url} target="_blank" rel="noopener noreferrer">
          {t('accountOpenVerifyUrl')}
        </a>
        {pending.user_code && <code>{t('accountVerifyCode', { code: pending.user_code })}</code>}
      </div>
    </div>}

    {showKeyForm && <form className="tripo-dsh-key-form" onSubmit={handleSaveKey}>
      <label>{t('accountApiKeyLabel')}
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={t('accountApiKeyPlaceholder')}
          value={apiKey}
          disabled={Boolean(busy)}
          onChange={(event) => setApiKey(event.target.value)}
        />
      </label>
      <div className="tripo-dsh-controls">
        <button type="submit" disabled={Boolean(busy) || !apiKey.trim()}>
          {t(busy === 'savekey' ? 'accountSavingKey' : 'accountSaveKey')}
        </button>
      </div>
    </form>}

    {feedback && <p role="status">{t(feedback)}</p>}
    {errorDetail && <p role="status">{errorDetail}</p>}
    {!errorDetail && status?.error && <p role="status">{status.error}</p>}
    <small className="tripo-dsh-muted">{t('accountBillingNotice')}</small>
  </section>
}

function CreatorSettings({ view, useSettings, saveSettings, startSession, accountApi, t }) {
  const settings = useSettings()
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(null)
  const ready = settings.status === 'ready'
  const writable = ready && settings.writable
  const configuredRegion = ready ? (draft?.values.defaultRegion ?? settings.value.defaultRegion) : 'auto'
  const configuredFormat = ready ? (draft?.values.exportFormat ?? settings.value.exportFormat) : 'GLB'
  const { status: accountStatus } = useTripoAccount(accountApi, configuredRegion, view === 'summary')

  if (view === 'summary') {
    const regionLabel = configuredRegion === 'cn' ? t('creatorRegionCn')
      : configuredRegion === 'ov' ? t('creatorRegionOv')
      : t('creatorRegionAuto')
    if (accountStatus?.connected) {
      return <span>{t('creatorSummaryConnected', {
        region: t(accountStatus.region === 'cn' ? 'creatorRegionCn' : 'creatorRegionOv'),
        balance: formatNumber(accountStatus.balance),
        format: configuredFormat,
      })}</span>
    }
    return <span>{t('creatorSummaryDisconnected', { region: regionLabel, format: configuredFormat })}</span>
  }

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
      if (accepted) {
        setDraft(null)
        notifyTripoAccountChanged()
      }
      setNotice(accepted ? 'creatorSettingsSaved' : 'creatorSettingsRefused')
    } catch {
      setNotice('creatorSettingsRefused')
    } finally {
      setBusy(false)
    }
  }
  return <div className="tripo-dsh-settings-stack">
    <CreatorAccountSection accountApi={accountApi} preferredRegion={configuredRegion} t={t} />
    <section className="tripo-dsh-result" aria-label={t('creatorSettings')}>
      <h3>{t('creatorSettings')}</h3>
      {!ready ? <p role="status">{t(settings.status === 'loading' ? 'loading' : 'creatorSettingsUnavailable')}</p> : <form onSubmit={save}>
        <div className="tripo-dsh-controls tripo-dsh-animation">
          <label>{t('creatorDefaultRegion')}
            <select value={configuredRegion} disabled={!writable || busy}
              onChange={(event) => change('defaultRegion', event.target.value)}>
              <option value="auto">{t('creatorRegionAuto')}</option>
              <option value="cn">{t('creatorRegionCn')}</option>
              <option value="ov">{t('creatorRegionOv')}</option>
            </select>
          </label>
          <label>{t('creatorExportFormat')}
            <select value={configuredFormat} disabled={!writable || busy}
              onChange={(event) => change('exportFormat', event.target.value)}>
              <option value="GLB">GLB</option>
              <option value="FBX">FBX</option>
              <option value="OBJ">OBJ</option>
              <option value="STL">STL</option>
            </select>
          </label>
        </div>
        <p>{t('creatorSettingsScope')}</p>
        <div className="tripo-dsh-controls">
          <button type="submit" disabled={!writable || busy || !draft}>{t('creatorSaveSettings')}</button>
          {draft && <button type="button" disabled={busy} onClick={() => { setDraft(null); setNotice(null) }}>
            {t('creatorDiscardSettings')}
          </button>}
        </div>
        {!writable && <p role="status">{t('creatorSettingsReadonly')}</p>}
        {notice && <p role="status">{t(notice)}</p>}
      </form>}
      <div className="tripo-dsh-controls" aria-label={t('creatorTemplates')}>
        <button type="button" onClick={() => startSession(t, 'character')}>{t('creatorCharacter')}</button>
        <button type="button" onClick={() => startSession(t, 'prop')}>{t('creatorProp')}</button>
        <button type="button" onClick={() => startSession(t, 'connection')}>{t('creatorCheckConnection')}</button>
      </div>
    </section>
  </div>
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

function SignInToolCard({ phase, block, t }) {
  useEffect(() => {
    notifyTripoAccountChanged()
  }, [phase, block?.isError])

  if (phase !== 'result') return <p>{t('accountStartingSignIn')}</p>
  const text = block?.content?.find(item => item.type === 'text')?.text
  if (block?.isError) return <p>{typeof text === 'string' && text.trim() ? text : t('accountSignInFailed')}</p>
  return <p>{typeof text === 'string' && text.trim() ? text : t('accountSignedIn')}</p>
}

export function registerCreatorClient(ctx, namespace, getAccountApi) {
  const toolSlot = 'tool.call.toolview'
  ctx.slots.inject(toolSlot, () => ctx.slots.register({
    name: toolSlot, key: 'tripo_connection', locale: namespace,
  }, ConnectionCard))
  ctx.slots.inject(toolSlot, () => ctx.slots.register({
    name: toolSlot, key: 'tripo_sign_in', locale: namespace,
  }, SignInToolCard))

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
          accountApi: typeof getAccountApi === 'function' ? getAccountApi() : undefined,
        }),
      }, CreatorSettings)
    ))))
  })
}
