import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import enLocale from '../plugin/locale/en.json'
import zhLocale from '../plugin/locale/zh.json'
import { isRegionalVerificationUrl } from '../plugin/workspace.js'

const preset = 'tripo-3d-creator'
const settingsEntry = 'tripo-3d'
const packageName = '@vastai/tripo-dsh'
const templates = { character: 'creatorCharacterDraft', prop: 'creatorPropDraft', connection: 'creatorConnectionDraft' }
const uiLangStorageKey = 'tripo-dsh-ui-lang'

const accountWatchers = new Set()
const langWatchers = new Set()
let accountEpoch = 0
let accountFetchSeq = 0
let sharedAccountApi
let uiLangOverride = readInitialUiLangOverride()

function readInitialUiLangOverride() {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(uiLangStorageKey) : null
    if (saved === 'zh' || saved === 'en') return saved
  } catch {}
  return 'auto'
}

export function setTripoUiLang(nextLang) {
  const normalized = nextLang === 'zh' || nextLang === 'en' ? nextLang : 'auto'
  if (uiLangOverride === normalized) return
  uiLangOverride = normalized
  try {
    if (typeof localStorage !== 'undefined') {
      if (normalized === 'auto') localStorage.removeItem(uiLangStorageKey)
      else localStorage.setItem(uiLangStorageKey, normalized)
    }
  } catch {}
  for (const listener of langWatchers) listener()
}

function subscribeUiLang(listener) {
  langWatchers.add(listener)
  return () => langWatchers.delete(listener)
}

function interpolateTemplate(template, params) {
  if (typeof template !== 'string') return ''
  if (!params || typeof params !== 'object') return template
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_, key) => (
    Object.hasOwn(params, key) && params[key] !== undefined && params[key] !== null
      ? String(params[key])
      : `{${key}}`
  ))
}

function detectEffectiveUiLang(override, dshT) {
  if (override === 'zh' || override === 'en') return override
  try {
    if (typeof dshT === 'function' && dshT('creatorRegionOv') === zhLocale.workspace.creatorRegionOv) {
      return 'zh'
    }
  } catch {}
  return 'en'
}

export function useTripoTranslate(dshT) {
  const override = useSyncExternalStore(subscribeUiLang, () => uiLangOverride)
  const lang = detectEffectiveUiLang(override, dshT)
  const dict = lang === 'zh' ? zhLocale.workspace : enLocale.workspace
  const t = useCallback((key, params) => {
    if (override === 'auto' && typeof dshT === 'function') {
      const candidate = dshT(key, params)
      if (typeof candidate === 'string' && candidate && candidate !== key) return candidate
    }
    const entry = dict?.[key] ?? enLocale.workspace?.[key]
    return typeof entry === 'string' ? interpolateTemplate(entry, params) : String(key)
  }, [override, dshT, dict])
  return { t, lang, setLang: setTripoUiLang }
}

export function TripoLangSwitch({ lang, setLang, label }) {
  return <span className="tripo-dsh-lang-switch" role="group" aria-label={label}>
    <button
      type="button"
      className="tripo-dsh-lang-btn"
      aria-pressed={lang === 'zh'}
      onClick={() => setLang('zh')}
    >
      {zhLocale.workspace.uiLangZh}
    </button>
    <button
      type="button"
      className="tripo-dsh-lang-btn"
      aria-pressed={lang === 'en'}
      onClick={() => setLang('en')}
    >
      {enLocale.workspace.uiLangEn}
    </button>
  </span>
}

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

  const applyStatus = useCallback((nextStatus) => {
    if (!nextStatus || typeof nextStatus !== 'object') return
    setState({ loading: false, status: nextStatus, settledSeq: ++accountFetchSeq })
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
    if (!pendingKey || !accountApi || state.loading) return
    const timer = setTimeout(() => {
      setManualTick(n => n + 1)
    }, 3000)
    return () => clearTimeout(timer)
  }, [pendingKey, accountApi, state.loading, state.settledSeq])

  return { ...state, accountApi, refresh, applyStatus }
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

export function resolveAccountBadgeInfo({ loading, status, fallbackRegion = 'ov', t, variant = 'settings' }) {
  const regionLabel = (r) => t(r === 'cn' ? 'creatorRegionCn' : 'creatorRegionOv')
  if (loading && !status) {
    return {
      tone: 'checking',
      connected: false,
      label: t(variant === 'capsule' ? 'capsuleChecking' : 'accountCheckingBadge'),
    }
  }
  if (status?.connected) {
    const region = regionLabel(status.region)
    return {
      tone: 'connected',
      connected: true,
      label: variant === 'capsule'
        ? t('capsuleCredits', { region, balance: formatNumber(status.balance) })
        : t('accountConnectedBadge', { region }),
    }
  }
  if (status?.maskedKey) {
    const region = regionLabel(status.region ?? fallbackRegion)
    if (status.errorCode === 'authInvalid') {
      return {
        tone: 'error',
        connected: false,
        label: t(variant === 'capsule' ? 'capsuleInvalid' : 'accountInvalidBadge', { region }),
      }
    }
    return {
      tone: 'warning',
      connected: false,
      label: t(variant === 'capsule' ? 'capsuleSavedUnreachable' : 'accountSavedUnreachableBadge', { region }),
    }
  }
  return {
    tone: 'disconnected',
    connected: false,
    label: t(variant === 'capsule' ? 'capsuleNotConnected' : 'accountDisconnectedBadge'),
  }
}

function describeNetworkRoute(status, t) {
  if (!status?.proxySource) return ''
  if (status.proxySource === 'manual' && status.proxyUrl) {
    return t('accountRouteManual', { proxy: status.proxyUrl })
  }
  if (status.proxySource === 'system' && status.proxyUrl) {
    return t('accountRouteSystem', { proxy: status.proxyUrl })
  }
  if (status.proxySource === 'env' && status.proxyUrl) {
    return t('accountRouteEnv', { proxy: status.proxyUrl })
  }
  return t('accountRouteDirect')
}

function describeAccountDiagnostic(status, siteRegion, t) {
  if (!status) return null
  const regionName = (r) => t(r === 'cn' ? 'creatorRegionCn' : 'creatorRegionOv')
  const effectiveRegion = status.region === 'cn' || status.region === 'ov' ? status.region : siteRegion
  if (status.errorCode === 'envOverrideNotice') {
    return { tone: 'info', text: t('accountGuideEnvOverride') }
  }
  if (status.proxySource === 'manual' && status.proxyReachable === false && status.proxyUrl && !status.connected) {
    return {
      tone: 'warning',
      text: t('accountGuideProxyPortClosed', { proxy: status.proxyUrl }),
    }
  }
  if (!status.connected && status.maskedKey) {
    if (status.errorCode === 'authInvalid') {
      return { tone: 'error', text: t('accountGuideKeyInvalid', { region: regionName(effectiveRegion) }) }
    }
    if (status.proxySource && status.proxySource !== 'direct' && status.proxyUrl) {
      return {
        tone: 'warning',
        text: t('accountGuideProxyUnreachable', {
          region: regionName(effectiveRegion),
          proxy: status.proxyUrl,
        }),
      }
    }
    return {
      tone: 'warning',
      text: t(effectiveRegion === 'ov' ? 'accountGuideOvDirectUnreachable' : 'accountGuideCnDirectUnreachable'),
    }
  }
  return null
}

function classifyAccountActionError(err, kind, siteRegion) {
  const msg = String(err?.message ?? err ?? '')
  if (kind === 'savekey') {
    const crossMatch = /\[ERR_KEY_CROSS_REGION:(cn|ov)\]/.exec(msg)
    if (crossMatch) {
      return {
        key: 'accountKeyWrongRegion',
        tone: 'warning',
        actualRegion: crossMatch[1],
        selectedRegion: siteRegion,
      }
    }
    if (msg.includes('[ERR_KEY_FORMAT]')) {
      return { key: 'accountKeyFormatInvalid', tone: 'error' }
    }
    if (msg.includes('[ERR_KEY_NETWORK]')) {
      return { key: 'accountKeyNetworkFailed', tone: 'warning', selectedRegion: siteRegion, openProxy: true }
    }
    if (msg.includes('[ERR_KEY_INVALID]')) {
      return { key: 'accountKeyRejected', tone: 'error', selectedRegion: siteRegion }
    }
    return { key: 'accountAuthFailed', tone: 'error' }
  }
  if (kind === 'saveproxy') {
    if (msg.includes('[ERR_PROXY_SOCKS]')) {
      return { key: 'accountProxySocksUnsupported', tone: 'error' }
    }
    if (msg.includes('[ERR_PROXY_MASKED]')) {
      return { key: 'accountProxyMaskedInvalid', tone: 'error' }
    }
    return { key: 'accountProxyFailed', tone: 'error' }
  }
  if (kind === 'signin') {
    return { key: 'accountSignInFailed', tone: 'warning', openProxy: true }
  }
  return { key: 'accountAuthFailed', tone: 'error' }
}

function renderActionFeedback(feedback, regionName, t) {
  if (!feedback) return null
  const item = typeof feedback === 'string' ? { key: feedback, tone: 'info' } : feedback
  const params = {}
  if (item.actualRegion) params.actualRegion = regionName(item.actualRegion)
  if (item.selectedRegion) params.selectedRegion = regionName(item.selectedRegion)
  if (item.region) params.region = regionName(item.region)
  return {
    tone: item.tone ?? 'info',
    text: t(item.key, Object.keys(params).length ? params : undefined),
  }
}

function CreatorAccountSection({ accountApi: explicitAccountApi, preferredRegion, t, lang, setLang }) {
  const [siteRegion, setSiteRegion] = useState(preferredRegion === 'cn' || preferredRegion === 'ov' ? preferredRegion : 'cn')
  const [userSelectedRegion, setUserSelectedRegion] = useState(false)
  const [localPending, setLocalPending] = useState(null)
  const [showKeyForm, setShowKeyForm] = useState(false)
  const [showProxyForm, setShowProxyForm] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [proxyInput, setProxyInput] = useState('')
  const [proxyInputDirty, setProxyInputDirty] = useState(false)
  const [busy, setBusy] = useState('')
  const [feedback, setFeedback] = useState(null)
  const statusQueryRegion = userSelectedRegion ? siteRegion : preferredRegion
  const { loading, status, settledSeq, accountApi, refresh, applyStatus } = useTripoAccount(explicitAccountApi, statusQueryRegion)

  useEffect(() => {
    if (!proxyInputDirty) {
      setProxyInput(status?.manualProxyUrl ?? '')
    }
  }, [status?.manualProxyUrl, proxyInputDirty])

  useEffect(() => {
    const serverPendingRegion = status?.pendingLogin?.region
    if (localPending && settledSeq >= localPending.minFetchSeq && !status?.pendingLogin) {
      setLocalPending(null)
    }
    if (!userSelectedRegion && (serverPendingRegion === 'cn' || serverPendingRegion === 'ov')) {
      setSiteRegion(serverPendingRegion)
      return
    }
    const statusRegion = status?.region === 'cn' || status?.region === 'ov' ? status.region : undefined
    if (status?.connected && statusRegion) {
      if (!status.pendingLogin) {
        if (userSelectedRegion && siteRegion === statusRegion && (!localPending || settledSeq >= localPending.minFetchSeq)) {
          setUserSelectedRegion(false)
        } else if (!userSelectedRegion) {
          setSiteRegion(statusRegion)
        }
      }
    } else if (!status?.connected && !userSelectedRegion) {
      if (status?.maskedKey && statusRegion) {
        setSiteRegion(statusRegion)
      } else if (preferredRegion === 'cn' || preferredRegion === 'ov') {
        setSiteRegion(preferredRegion)
      }
    }
  }, [status?.connected, status?.maskedKey, status?.region, status?.pendingLogin, settledSeq, localPending, preferredRegion, siteRegion, userSelectedRegion])

  if (!accountApi) return null

  const regionName = (r) => t(r === 'cn' ? 'creatorRegionCn' : 'creatorRegionOv')
  const activeRegionForLinks = !userSelectedRegion && (status?.connected || status?.maskedKey) && !status?.pendingLogin && (status.region === 'cn' || status.region === 'ov')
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
  const badge = resolveAccountBadgeInfo({ loading, status, fallbackRegion: siteRegion, t, variant: 'settings' })
  const routeSummary = describeNetworkRoute(status, t)
  const diagnostic = describeAccountDiagnostic(status, siteRegion, t)
  const showSwitchHint = Boolean(
    status?.connected
    && userSelectedRegion
    && (status.region === 'cn' || status.region === 'ov')
    && status.region !== siteRegion
    && !pending,
  )
  const showUnconnectedSiteHint = Boolean((Boolean(status) || !loading) && !status?.connected && !status?.maskedKey && !pending)
  const canSetProxy = typeof accountApi.setProxy === 'function'

  const handleRegionChange = (event) => {
    const nextRegion = event.target.value
    setUserSelectedRegion(true)
    setSiteRegion(nextRegion)
    setLocalPending(null)
    setFeedback(null)
  }

  const handleBrowserSignIn = async () => {
    if (busy) return
    setBusy('signin')
    setLocalPending(null)
    setFeedback(null)
    try {
      const loginResult = unwrapRemoteReply(await accountApi.signIn({ region: siteRegion }))
      if (loginResult?.status === 'logged_in') {
        setUserSelectedRegion(false)
        setFeedback({ key: 'accountSignedIn', tone: 'success' })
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
      const next = classifyAccountActionError(err, 'signin', siteRegion)
      setFeedback(next)
      if (next.openProxy) setShowProxyForm(true)
    } finally {
      setBusy('')
    }
  }

  const handleSaveKey = async (event) => {
    event.preventDefault()
    if (busy || !apiKey.trim()) return
    setBusy('savekey')
    setFeedback(null)
    try {
      const savedStatus = unwrapRemoteReply(await accountApi.saveKey({ region: siteRegion, apiKey: apiKey.trim() }))
      applyStatus(savedStatus)
      setApiKey('')
      setShowKeyForm(false)
      setLocalPending(null)
      setUserSelectedRegion(false)
      setFeedback({ key: 'accountKeySaved', tone: 'success' })
      notifyTripoAccountChanged()
    } catch (err) {
      const next = classifyAccountActionError(err, 'savekey', siteRegion)
      setFeedback(next)
      if (next.openProxy) setShowProxyForm(true)
    } finally {
      setBusy('')
    }
  }

  const applyProxyValue = async (nextProxyUrl) => {
    if (busy || !canSetProxy) return
    setBusy('saveproxy')
    setFeedback(null)
    try {
      const updated = unwrapRemoteReply(await accountApi.setProxy({ proxyUrl: nextProxyUrl, region: siteRegion }))
      applyStatus(updated)
      const fallbackRedacted = nextProxyUrl
        ? (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(nextProxyUrl) ? nextProxyUrl : `http://${nextProxyUrl}`)
          .replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)(?!\*{4}:\*{4}@(?![^/?#\s]*@))[^/?#\s]+@/i, '$1****:****@')
        : ''
      setProxyInput(updated?.manualProxyUrl ?? fallbackRedacted)
      setProxyInputDirty(false)
      if (!nextProxyUrl) setShowProxyForm(false)
      const savedTone = updated && !updated.connected && updated.maskedKey ? 'info' : 'success'
      setFeedback(nextProxyUrl && updated?.proxyReachable === false ? null : { key: 'accountProxySaved', tone: savedTone })
      notifyTripoAccountChanged()
    } catch (err) {
      setFeedback(classifyAccountActionError(err, 'saveproxy', siteRegion))
    } finally {
      setBusy('')
    }
  }

  const handleSaveProxy = async (event) => {
    event.preventDefault()
    await applyProxyValue(proxyInput.trim())
  }

  const handleSignOut = async () => {
    if (busy) return
    setBusy('signout')
    setLocalPending(null)
    setFeedback(null)
    try {
      const clearedStatus = unwrapRemoteReply(await accountApi.signOut({}))
      applyStatus(clearedStatus)
      setFeedback({ key: 'accountSignedOut', tone: 'info' })
      notifyTripoAccountChanged()
    } catch (err) {
      setFeedback(classifyAccountActionError(err, 'signout', siteRegion))
    } finally {
      setBusy('')
    }
  }

  return <section className="tripo-dsh-result tripo-dsh-account-card" aria-label={t('accountSectionTitle')}>
    <div className="tripo-dsh-task">
      <h3>{t('accountSectionTitle')}</h3>
      <div className="tripo-dsh-capsule-bar">
        <span className="tripo-dsh-badge" data-connected={badge.connected} data-state={badge.tone}>
          {badge.label}
        </span>
        <TripoLangSwitch lang={lang} setLang={setLang} label={t('uiLangSwitchLabel')} />
      </div>
    </div>

    {(status?.connected || status?.maskedKey) && <div className="tripo-dsh-account-summary">
      {status.connected ? <p>
        <strong>{t('accountBalanceLabel', { balance: formatNumber(status.balance) })}</strong>
        {typeof status.frozen === 'number' && status.frozen > 0 && ` · ${t('accountFrozenLabel', { frozen: formatNumber(status.frozen) })}`}
        {status.maskedKey && <> · <code>{status.maskedKey}</code></>}
      </p> : <p>
        <strong>{t('accountStoredKeyLabel', { key: status.maskedKey })}</strong>
      </p>}
      <small>
        {status.source === 'env'
          ? t('accountSourceEnv')
          : t('accountSourceProfile', { profile: status.profile ?? 'default' })}
        {routeSummary ? ` · ${routeSummary}` : ''}
      </small>
    </div>}

    {!status?.connected && !status?.maskedKey && routeSummary && <small className="tripo-dsh-muted">{routeSummary}</small>}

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
      {canSetProxy && <button type="button" disabled={Boolean(busy)} onClick={() => { setShowProxyForm(v => !v); setFeedback(null) }}>
        {t(showProxyForm ? 'accountHideProxyForm' : 'accountToggleProxyForm')}
      </button>}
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

    {showUnconnectedSiteHint && <p className="tripo-dsh-guide-box" data-tone="info" role="note">
      {t(siteRegion === 'cn' ? 'accountSiteGuideCn' : 'accountSiteGuideOv')}
    </p>}

    {showSwitchHint && <p className="tripo-dsh-guide-box" data-tone="info" role="status">
      {t('accountSwitchRegionGuide', {
        currentRegion: regionName(status.region),
        targetRegion: regionName(siteRegion),
      })}
    </p>}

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

    {canSetProxy && showProxyForm && <form className="tripo-dsh-key-form" onSubmit={handleSaveProxy}>
      <label>{t('accountProxyInputLabel')}
        <input
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder={t('accountProxyPlaceholder')}
          value={proxyInput}
          disabled={Boolean(busy)}
          onChange={(event) => {
            setProxyInput(event.target.value)
            setProxyInputDirty(true)
          }}
        />
      </label>
      <div className="tripo-dsh-controls">
        <button type="submit" disabled={Boolean(busy)}>
          {t(busy === 'saveproxy' ? 'accountSavingProxy' : 'accountSaveProxy')}
        </button>
        {(status?.manualProxyUrl || proxyInput.trim()) && <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => void applyProxyValue('')}
        >
          {t('accountResetProxy')}
        </button>}
      </div>
    </form>}

    {(() => {
      const renderedFeedback = renderActionFeedback(feedback, regionName, t)
      return renderedFeedback && <p className="tripo-dsh-guide-box" data-tone={renderedFeedback.tone} role="status">
        {renderedFeedback.text}
      </p>
    })()}
    {diagnostic && <p className="tripo-dsh-guide-box" data-tone={diagnostic.tone} role="status">
      {diagnostic.text}
    </p>}
    <small className="tripo-dsh-muted">{t('accountBillingNotice')}</small>
  </section>
}

function CreatorSettings({ view, useSettings, saveSettings, startSession, accountApi, t: dshT }) {
  const { t, lang, setLang } = useTripoTranslate(dshT)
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
    if (accountStatus?.maskedKey) {
      const savedRegionLabel = t((accountStatus.region ?? configuredRegion) === 'cn' ? 'creatorRegionCn' : 'creatorRegionOv')
      return <span>{t(accountStatus.errorCode === 'authInvalid' ? 'creatorSummaryInvalid' : 'creatorSummarySavedUnreachable', {
        region: savedRegionLabel,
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
    <CreatorAccountSection accountApi={accountApi} preferredRegion={configuredRegion} t={t} lang={lang} setLang={setLang} />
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

function ConnectionCard({ phase, block, t: dshT }) {
  const { t } = useTripoTranslate(dshT)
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

function extractSignInVerificationFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  const urlMatch = /https:\/\/developers\.tripo3d\.(?:com|ai)\/[^\s)]+/i.exec(text)
  if (!urlMatch) return null
  const url = urlMatch[0]
  const region = url.includes('developers.tripo3d.com') ? 'cn' : 'ov'
  if (!isRegionalVerificationUrl(url, region)) return null
  const codeMatch = /verification code\s+([A-Z0-9-]{4,16})/i.exec(text) ?? /[?&]code=([A-Z0-9-]{4,16})/i.exec(text)
  return { url, region, code: codeMatch ? codeMatch[1] : '' }
}

function SignInToolCard({ phase, block, t: dshT }) {
  const { t } = useTripoTranslate(dshT)
  const { status } = useTripoAccount()

  useEffect(() => {
    notifyTripoAccountChanged()
  }, [phase, block?.isError])

  if (phase !== 'result') return <p>{t('accountStartingSignIn')}</p>
  const text = block?.content?.find(item => item.type === 'text')?.text
  if (block?.isError) return <p>{t('accountSignInFailed')}</p>

  const parsed = extractSignInVerificationFromText(text)
  const regionName = (r) => t(r === 'cn' ? 'creatorRegionCn' : 'creatorRegionOv')
  if (status?.connected && (!parsed || status.region === parsed.region) && !status.pendingLogin) {
    return <p role="status">{t('signInCardConnected', {
      region: regionName(status.region),
      balance: formatNumber(status.balance),
    })}</p>
  }
  if (parsed) {
    return <div className="tripo-dsh-device-box" role="status">
      <p>{t('signInCardWaiting', { region: regionName(parsed.region) })}</p>
      <div className="tripo-dsh-controls">
        <a className="tripo-dsh-link-btn" href={parsed.url} target="_blank" rel="noopener noreferrer">
          {t('accountOpenVerifyUrl')}
        </a>
        {parsed.code && <code>{t('accountVerifyCode', { code: parsed.code })}</code>}
      </div>
    </div>
  }
  return <p>{t('accountSignedIn')}</p>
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
