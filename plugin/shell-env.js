// Trusted DSH_* shell environment facts + Host-side account hosting & sign-in for Tripo.
//
// Why it matters: a `workspace-write` sandbox blocks writing `~/.tripo`, so running
// `tripo login` inside the agent's bash tool fails with EPERM. The plugin host itself
// runs outside the shell sandbox:
// 1. `tripo_sign_in` and the Plugin Settings UI run browser device-code login or
//    verified API-key hosting on the Host (`0o600` atomic config write, never exposing
//    raw keys to the model context or browser UI).
// 2. `registerTripoShellEnv` reads active credentials from `process.env.TRIPO_API_KEY`
//    or Host `~/.tripo/config.json`, exposing `DSH_TRIPO_*` facts and `cli-shim.js`
//    so both plugin tools and sandboxed shell calls run with zero workspace key files.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicRenameWithRetry, bundledCli, extractCliError } from './task.js'
import {
  invalidateSystemProxyCache,
  normalizeHttpProxyUrl,
  redactProxyUrl,
  resolveEffectiveProxyInfo,
  validateManualProxyInput,
} from './system-proxy.js'
import { isRegionalVerificationUrl, isTaskProfile, taskRegions } from './workspace.js'

const CLI_KEY = 'DSH_TRIPO_CLI'
const NODE_KEY = 'DSH_TRIPO_NODE'
const KEY_KEY = 'DSH_TRIPO_API_KEY'
const REGION_KEY = 'DSH_TRIPO_REGION'
const PROFILE_KEY = 'DSH_TRIPO_PROFILE'
const SOURCE_KEY = 'DSH_TRIPO_KEY_SOURCE'
const PROXY_KEY = 'DSH_TRIPO_PROXY'

const SHIM_PATH = fileURLToPath(new URL('./cli-shim.js', import.meta.url))
const INTERACTIVE_PROBE_ENV = Object.freeze({
  TRIPO_DSH_HTTP_TIMEOUT_MS: '5000',
  TRIPO_DSH_MAX_RETRIES: '0',
})

export const tripoShellVariables = {
  [CLI_KEY]: { description: 'The Tripo CLI entry shipped with this plugin (POSIX: ELECTRON_RUN_AS_NODE=1 "$DSH_TRIPO_NODE" "$DSH_TRIPO_CLI" <command>; PowerShell: $env:ELECTRON_RUN_AS_NODE=\'1\'; & $env:DSH_TRIPO_NODE $env:DSH_TRIPO_CLI <command>).' },
  [NODE_KEY]: { description: 'Node.js executable that runs DSH_TRIPO_CLI.' },
  [KEY_KEY]: { description: 'Active Tripo API key supplied by the host session; read automatically by DSH_TRIPO_CLI. Never print it.' },
  [REGION_KEY]: { description: 'Active Tripo region for the current session: cn or ov.' },
  [PROFILE_KEY]: { description: 'Active Tripo CLI profile name when credentials come from the host profile store.' },
  [SOURCE_KEY]: { description: 'Origin of DSH_TRIPO_API_KEY: env or profile.' },
  [PROXY_KEY]: { description: 'Optional HTTP(S) proxy URL configured for Tripo CLI on the host.' },
}

export function topUpUrlForRegion(region) {
  return region === 'cn' ? 'https://developers.tripo3d.com' : 'https://developers.tripo3d.ai'
}

export function maskTripoApiKey(key) {
  if (typeof key !== 'string') return ''
  const trimmed = key.trim()
  if (!trimmed) return ''
  if (trimmed.length <= 8) return 'tsk_****'
  const prefix = trimmed.startsWith('tsk_') ? 'tsk_' : trimmed.slice(0, 4)
  return `${prefix}****${trimmed.slice(-4)}`
}

let cachedStore = { path: '', mtimeMs: -1, config: {} }

export function invalidateHostTripoCache() {
  cachedStore = { path: '', mtimeMs: -1, config: {} }
}

function candidateConfigPaths() {
  const primaryHome = process.env.TRIPO_HOME || join(homedir(), '.tripo')
  const paths = [join(primaryHome, 'config.json')]
  const dshHome = process.env.DSH_HOME
  if (typeof dshHome === 'string' && isAbsolute(dshHome)) {
    const fallback = join(dshHome, 'tripo-host-config.json')
    if (!paths.includes(fallback)) paths.push(fallback)
  }
  return paths
}

function hostConfigPath() {
  const candidates = candidateConfigPaths()
  for (const path of candidates) {
    if (existsSync(path)) return path
  }
  return candidates[0]
}

function normalizeHostConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const { api_key, region, api_base_url, platform_base_url, ...rest } = raw
  const legacy = {}
  if (typeof api_key === 'string' && api_key) legacy.api_key = api_key
  if (region === 'cn' || region === 'ov') legacy.region = region
  if (typeof api_base_url === 'string' && api_base_url) legacy.api_base_url = api_base_url
  if (typeof platform_base_url === 'string' && platform_base_url) legacy.platform_base_url = platform_base_url
  if (Object.keys(legacy).length === 0) return rest
  return {
    ...rest,
    profiles: { ...rest.profiles, default: { ...legacy, ...rest.profiles?.default } },
  }
}

function loadHostTripoConfig() {
  const path = hostConfigPath()
  try {
    const { mtimeMs } = statSync(path)
    if (cachedStore.path === path && cachedStore.mtimeMs === mtimeMs) return cachedStore.config
    const parsed = normalizeHostConfig(JSON.parse(readFileSync(path, 'utf8')))
    cachedStore = { path, mtimeMs, config: parsed }
    return parsed
  } catch {
    return {}
  }
}

function hasAnyStoredHostProfiles() {
  const cfg = loadHostTripoConfig()
  if (!cfg?.profiles || typeof cfg.profiles !== 'object') return false
  return Object.values(cfg.profiles).some(entry => typeof entry?.api_key === 'string' && entry.api_key.trim().length > 0)
}

export function readHostManualProxyUrl(cfg = loadHostTripoConfig()) {
  const raw = cfg?.dsh_proxy_url
  return typeof raw === 'string' ? (normalizeHttpProxyUrl(raw) ?? '') : ''
}

export async function resolveHostTripoProxyInfo(baseEnv = process.env) {
  const manualProxyUrl = readHostManualProxyUrl()
  const info = await resolveEffectiveProxyInfo(baseEnv, {
    ...(manualProxyUrl ? { manualProxyUrl } : {}),
  })
  return {
    ...info,
    manualProxyUrl: manualProxyUrl ? redactProxyUrl(manualProxyUrl) : '',
  }
}

function buildProxyStatusMeta(proxyInfo) {
  if (!proxyInfo || typeof proxyInfo !== 'object') return {}
  return {
    ...(proxyInfo.proxySource ? { proxySource: proxyInfo.proxySource } : {}),
    ...(proxyInfo.proxyUrl ? { proxyUrl: proxyInfo.proxyUrl } : {}),
    ...(proxyInfo.manualProxyUrl ? { manualProxyUrl: proxyInfo.manualProxyUrl } : {}),
    ...(typeof proxyInfo.proxyReachable === 'boolean' ? { proxyReachable: proxyInfo.proxyReachable } : {}),
  }
}

async function resolveAtomicWriteTarget(candidatePath) {
  try {
    const st = await lstat(candidatePath)
    if (st.isSymbolicLink()) {
      try {
        return await realpath(candidatePath)
      } catch {
        // Dangling symlink: unlink it so a clean 0600 file can be created in place.
        await unlink(candidatePath)
        return candidatePath
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  return candidatePath
}

async function writeHostTripoConfigAtomically(nextConfig) {
  let lastError
  for (const candidatePath of candidateConfigPaths()) {
    let tempPath
    try {
      const targetPath = await resolveAtomicWriteTarget(candidatePath)
      const dir = dirname(targetPath)
      tempPath = `${targetPath}.${randomUUID()}.tmp`
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(tempPath, `${JSON.stringify(nextConfig, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      await chmod(tempPath, 0o600).catch(() => {})
      await atomicRenameWithRetry(tempPath, targetPath)
      invalidateHostTripoCache()
      return targetPath
    } catch (err) {
      lastError = err
      if (tempPath) await unlink(tempPath).catch(() => {})
    }
  }
  throw lastError ?? new Error('Could not persist Tripo credentials on this host.')
}

/**
 * Resolve active Tripo credentials on the host:
 * - Explicit `requestedProfile` selects that named profile directly from host config.
 * - Otherwise `process.env.TRIPO_API_KEY` takes precedence over the active profile.
 */
export function readHostTripoCredentials(preferredRegion, requestedProfile) {
  const cfg = loadHostTripoConfig()
  if (requestedProfile) {
    const named = cfg.profiles?.[requestedProfile]
    if (named && typeof named.api_key === 'string' && named.api_key.trim()) {
      const explicitRegion = named.region === 'cn' || named.region === 'ov'
      const region = explicitRegion ? named.region : preferredRegion
      return {
        key: named.api_key.trim(),
        ...(region === 'cn' || region === 'ov' ? { region } : {}),
        explicitRegion,
        profile: requestedProfile,
        source: 'profile',
      }
    }
  }
  const envKey = process.env.TRIPO_API_KEY
  if (typeof envKey === 'string' && envKey.trim() && !requestedProfile) {
    const explicitRegion = process.env.TRIPO_REGION === 'cn' || process.env.TRIPO_REGION === 'ov'
    const envRegion = explicitRegion ? process.env.TRIPO_REGION : preferredRegion
    return {
      key: envKey.trim(),
      ...(envRegion === 'cn' || envRegion === 'ov' ? { region: envRegion } : {}),
      explicitRegion,
      source: 'env',
    }
  }
  const profileName = requestedProfile || process.env.TRIPO_PROFILE || cfg.active_profile || 'default'
  const entry = cfg.profiles?.[profileName]
  if (entry && typeof entry.api_key === 'string' && entry.api_key.trim()) {
    const explicitRegion = entry.region === 'cn' || entry.region === 'ov'
    const region = explicitRegion ? entry.region : preferredRegion
    return {
      key: entry.api_key.trim(),
      ...(region === 'cn' || region === 'ov' ? { region } : {}),
      explicitRegion,
      profile: profileName,
      source: 'profile',
    }
  }
  return null
}

/** Register DSH_* facts on ctx.shellEnv. */
export function registerTripoShellEnv(ctx, config) {
  ctx.shellEnv.register({
    name: 'tripo',
    variables: tripoShellVariables,
    resolve: () => {
      const rawCli = bundledCli()
      const configured = config?.defaultRegion?.get?.() ?? config?.defaultRegion
      const regionHint = configured === 'cn' || configured === 'ov' ? configured : undefined
      const facts = { [NODE_KEY]: process.execPath }
      if (rawCli) facts[CLI_KEY] = SHIM_PATH
      const manualProxy = readHostManualProxyUrl()
      if (manualProxy) facts[PROXY_KEY] = manualProxy
      const cred = readHostTripoCredentials(regionHint)
      if (cred?.key) {
        facts[KEY_KEY] = cred.key
        facts[SOURCE_KEY] = cred.source
        if (cred.region === 'cn' || cred.region === 'ov') facts[REGION_KEY] = cred.region
        if (cred.profile) facts[PROFILE_KEY] = cred.profile
      }
      return facts
    },
  })
}

/** Map collected DSH_* facts onto TRIPO_* variables for runTripo subprocesses. */
export function tripoCliEnv(dshEnv = {}, requestedProfile) {
  const env = {}
  const key = dshEnv[KEY_KEY]
  const source = dshEnv[SOURCE_KEY]
  if (typeof key === 'string' && key && !(source === 'profile' && requestedProfile)) {
    env.TRIPO_API_KEY = key
    const region = dshEnv[REGION_KEY]
    if (region === 'cn' || region === 'ov') env.TRIPO_REGION = region
  }
  const manualProxy = normalizeHttpProxyUrl(dshEnv[PROXY_KEY])
  if (manualProxy) {
    env.HTTPS_PROXY = manualProxy
    env.https_proxy = manualProxy
    env.HTTP_PROXY = manualProxy
    env.http_proxy = manualProxy
    env.NODE_USE_ENV_PROXY = '1'
  }
  return env
}

function hostCleanEnv(extraEnv = {}, { stripProxy = false } = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase()
    if (upper === 'TRIPO_API_KEY' || upper === 'TRIPO_REGION' || upper === 'TRIPO_PROFILE' || upper.startsWith('DSH_TRIPO_') || v === undefined) continue
    if (stripProxy && (upper === 'HTTPS_PROXY' || upper === 'HTTP_PROXY' || upper === 'ALL_PROXY' || upper === 'NODE_USE_ENV_PROXY')) continue
    env[k] = v
  }
  if (process.versions?.electron || process.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = '1'
  env.TRIPO_CLIENT_APP = 'deepseek'
  env.TRIPO_DISTRIBUTION_CHANNEL = 'deepseek_plugin'
  Object.assign(env, extraEnv)
  return env
}

const activeHostChildren = new Set()

function isNetworkCliFailure(res, errMsg = '') {
  if (res?.timedOut || res?.exitCode === 7) return true
  const combined = `${errMsg} ${typeof res?.data?.error === 'string' ? res.data.error : ''} ${res?.stderr ?? ''}`
  return /network error|fetch failed|cannot reach|authorization service unavailable|request timed out|timed out|ECONN|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|socket hang up|proxy|HTTP 50[234]/i.test(combined)
}

function classifyAccountFailure(res, errMsg = '') {
  if (res?.exitCode === 3 && !isNetworkCliFailure(res, errMsg)) return 'authInvalid'
  if (isNetworkCliFailure(res, errMsg)) return 'networkUnreachable'
  return 'verificationFailed'
}

async function runHostCli(cliPath, args, timeoutMs = 30_000, { background = false, extraEnv, signal, directOnly = false, targetRegion } = {}) {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('Aborted')
  }
  const proxyInfo = directOnly
    ? { proxySource: 'direct', envOverlay: {}, manualProxyUrl: readHostManualProxyUrl() ? redactProxyUrl(readHostManualProxyUrl()) : '' }
    : await resolveHostTripoProxyInfo(process.env)
  if (signal?.aborted) {
    throw signal.reason ?? new Error('Aborted')
  }
  const firstRun = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: hostCleanEnv({ ...proxyInfo.envOverlay, ...extraEnv }, { stripProxy: directOnly }),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      windowsHide: true,
    })
    activeHostChildren.add(child)
    if (background) {
      child.unref?.()
      child.stdout?.unref?.()
      child.stderr?.unref?.()
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const onAbort = () => {
      try { child.kill('SIGTERM') } catch {}
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch {}
    }, timeoutMs)
    timer.unref?.()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { if (stdout.length < 262_144) stdout += chunk })
    child.stderr.on('data', (chunk) => { if (stderr.length < 262_144) stderr += chunk })
    child.on('error', (err) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      activeHostChildren.delete(child)
      rejectPromise(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      activeHostChildren.delete(child)
      let data
      try { data = JSON.parse(stdout) } catch {}
      resolvePromise({ exitCode: code ?? 1, stdout, stderr, data, timedOut, proxyInfo })
    })
  })
  // If an auto-detected OS system proxy fails to reach China mainland (`cn` / tripo3d.com) —
  // e.g. user enabled Global Proxy with a dead overseas node — retry once via direct connection.
  if (
    !directOnly
    && !background
    && targetRegion === 'cn'
    && proxyInfo.proxySource === 'system'
    && firstRun.exitCode !== 0
    && isNetworkCliFailure(firstRun)
    && !signal?.aborted
  ) {
    return await runHostCli(cliPath, args, timeoutMs, {
      background,
      extraEnv,
      signal,
      directOnly: true,
      targetRegion,
    })
  }
  return firstRun
}

// Keyed by `profileKey` (`effectiveHostProfileName(profile)`) because ~/.tripo/pending-login.json
// holds a single active device grant per host home; switching regions must cancel
// any stale watcher for the old region immediately so cross-region URLs never bleed.
const activeSignIns = new Map()
const pendingRedemptions = new Map()

function effectiveHostProfileName(requestedProfile, cfg = loadHostTripoConfig()) {
  if (requestedProfile) return requestedProfile
  return process.env.TRIPO_PROFILE || cfg?.active_profile || 'default'
}

function pendingGrantFilePath() {
  const primaryHome = process.env.TRIPO_HOME || join(homedir(), '.tripo')
  return join(primaryHome, 'pending-login.json')
}

function readDiskPendingSignIn(regionHint, profile) {
  const targetProfile = effectiveHostProfileName(profile)
  try {
    const saved = JSON.parse(readFileSync(pendingGrantFilePath(), 'utf8'))
    const savedRegion = saved?.region
    const savedProfile = saved?.profile || 'default'
    if (!taskRegions.includes(savedRegion) || savedProfile !== targetProfile) return null
    if (regionHint && savedRegion !== regionHint) return null
    const left = Math.floor(((saved?.expires_at ?? 0) - Date.now()) / 1000)
    if (left <= 0) return null
    const url = saved?.grant?.verification_url_complete
    if (!isRegionalVerificationUrl(url, savedRegion)) return null
    return {
      status: 'waiting_for_approval',
      region: savedRegion,
      ...(profile ? { profile } : {}),
      verification_url: url,
      user_code: String(saved?.grant?.user_code ?? ''),
      expires_in: left,
    }
  } catch {
    return null
  }
}

async function clearMismatchedDiskPendingGrant(expectedRegion, profile) {
  const targetProfile = effectiveHostProfileName(profile)
  const filePath = pendingGrantFilePath()
  try {
    const saved = JSON.parse(await readFile(filePath, 'utf8'))
    if ((saved?.profile || 'default') === targetProfile && saved?.region !== expectedRegion) {
      await unlink(filePath).catch(() => {})
    }
  } catch {}
}

/** Release any in-flight host CLI probes or device-login watchers when the plugin disables or unloads. */
export function disposeHostSignIns() {
  for (const entry of activeSignIns.values()) {
    try { entry.controller.abort() } catch {}
  }
  activeSignIns.clear()
  pendingRedemptions.clear()
  for (const child of activeHostChildren) {
    try { child.kill('SIGTERM') } catch {}
  }
  activeHostChildren.clear()
}

export function getPendingSignIn(region, profile) {
  if (region !== undefined && !taskRegions.includes(region)) return null
  const profileKey = effectiveHostProfileName(profile)
  const entry = activeSignIns.get(profileKey)
  if (entry) {
    const left = Math.floor((entry.expiresAt - Date.now()) / 1000)
    if (left <= 0) {
      try { entry.controller.abort() } catch {}
      activeSignIns.delete(profileKey)
    } else if (!region || entry.view.region === region) {
      return { ...entry.view, expires_in: left }
    } else {
      return null
    }
  }
  return readDiskPendingSignIn(region, profile)
}

/**
 * Start a browser device-auth login on the host (outside the sandbox) and poll for
 * completion in the background so ~/.tripo/config.json updates as soon as approved.
 * Also handles immediate grant redemption (`status: 'logged_in'`) when a pending browser
 * grant was already approved before a retry/reload, and cancels any prior watcher on a
 * different region so `cn` and `ov` device codes never collide.
 */
export async function signInOnHost({ region, profile: rawProfile, runner, signal } = {}) {
  const profile = rawProfile === '' || rawProfile === null ? undefined : rawProfile
  if (!taskRegions.includes(region)) {
    throw new Error('Choose a Tripo site region: "cn" (developers.tripo3d.com) or "ov" (developers.tripo3d.ai).')
  }
  if (profile !== undefined && !isTaskProfile(profile)) {
    throw new Error('Invalid Tripo profile name.')
  }
  invalidateHostTripoCache()
  const profileKey = effectiveHostProfileName(profile)
  const priorCred = readHostTripoCredentials(undefined, profile)
  const startedKey = priorCred?.key ?? ''
  const existing = activeSignIns.get(profileKey)
  if (existing && existing.view.region !== region) {
    try { existing.controller.abort() } catch {}
    activeSignIns.delete(profileKey)
    await existing.settled?.catch(() => {})
  }
  await clearMismatchedDiskPendingGrant(region, profile)

  const cliPath = bundledCli()
  const execCli = runner ?? ((args, timeoutMs, opts) => {
    if (!cliPath) throw new Error('Bundled Tripo CLI is unavailable on this host.')
    return runHostCli(cliPath, args, timeoutMs, { ...opts, targetRegion: region })
  })
  const baseArgs = ['login', '--region', region, ...(profile ? ['--profile', profile] : []), '--no-open', '--json']
  const started = await execCli([...baseArgs, '--no-wait'], 15_000, {
    background: false,
    extraEnv: INTERACTIVE_PROBE_ENV,
    signal,
  })
  const payload = started?.data ?? {}
  if (started.exitCode === 0 && payload.status === 'logged_in') {
    const resolvedRegion = taskRegions.includes(payload.region) ? payload.region : region
    const live = activeSignIns.get(profileKey)
    if (live) {
      try { live.controller.abort() } catch {}
      activeSignIns.delete(profileKey)
    }
    invalidateHostTripoCache()
    return {
      status: 'logged_in',
      region: resolvedRegion,
      ...(profile ? { profile } : {}),
      verification_url: topUpUrlForRegion(resolvedRegion),
      user_code: '',
      expires_in: 0,
    }
  }
  if (started.exitCode !== 0 || !isRegionalVerificationUrl(payload.verification_url, region)) {
    throw new Error(extractCliError(payload, 'Tripo CLI could not start browser device sign-in.', started?.stderr))
  }
  const expiresIn = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 600
  const userCode = String(payload.user_code ?? '')
  const view = {
    status: 'waiting_for_approval',
    region,
    ...(profile ? { profile } : {}),
    verification_url: payload.verification_url,
    user_code: userCode,
    expires_in: expiresIn,
  }

  const current = activeSignIns.get(profileKey)
  if (current && current.view.region === region && current.view.user_code === userCode && !current.controller.signal.aborted) {
    current.view = view
    current.expiresAt = Date.now() + expiresIn * 1000
    return view
  }
  if (current) {
    try { current.controller.abort() } catch {}
    activeSignIns.delete(profileKey)
    await current.settled?.catch(() => {})
  }

  const controller = new AbortController()
  const record = { view, startedKey, expiresAt: Date.now() + expiresIn * 1000, controller, settled: null }
  activeSignIns.set(profileKey, record)
  record.settled = Promise.resolve()
    .then(() => {
      if (controller.signal.aborted) return null
      return execCli(baseArgs, (expiresIn + 30) * 1000, { background: true, signal: controller.signal })
    })
    .then((done) => {
      if (done?.exitCode === 0) invalidateHostTripoCache()
    })
    .catch(() => {})
    .finally(() => {
      if (activeSignIns.get(profileKey) === record) activeSignIns.delete(profileKey)
    })
  return view
}

async function redeemParkedPendingGrantOnce({ profileKey, profile, parkedRegion, execCli, signal }) {
  signal?.throwIfAborted?.()
  let task = pendingRedemptions.get(profileKey)
  if (!task) {
    // Do not bind the shared single-use device_code redemption subprocess to an individual UI
    // caller's React useEffect AbortSignal (which could SIGTERM `tripo login --no-wait` after
    // `clearPendingGrant()` and before `saveConfig()`); `disposeHostSignIns()` owns unload cleanup.
    const checkArgs = ['login', '--region', parkedRegion, ...(profile ? ['--profile', profile] : []), '--no-open', '--json', '--no-wait']
    task = execCli(checkArgs, 15_000, { background: false })
      .then((redeemed) => {
        if (redeemed?.exitCode === 0 && redeemed?.data?.status === 'logged_in') {
          invalidateHostTripoCache()
          return true
        }
        return false
      })
      .finally(() => {
        if (pendingRedemptions.get(profileKey) === task) pendingRedemptions.delete(profileKey)
      })
    pendingRedemptions.set(profileKey, task)
  }
  const ok = await task
  signal?.throwIfAborted?.()
  return ok
}

/**
 * Inspect active Host Tripo credentials and live credit balance without ever returning
 * the raw API key to the client UI or LLM context.
 */
export async function inspectHostTripoAccount({ region: preferredRegion, profile: rawProfile, runner, signal } = {}) {
  const profile = rawProfile === '' || rawProfile === null ? undefined : rawProfile
  const regionHint = taskRegions.includes(preferredRegion) ? preferredRegion : undefined
  if (profile !== undefined && !isTaskProfile(profile)) {
    throw new Error('Invalid Tripo profile name.')
  }
  const cliPath = bundledCli()
  const execCli = runner ?? ((args, timeoutMs, opts) => {
    if (!cliPath) throw new Error('Bundled Tripo CLI is unavailable on this host.')
    return runHostCli(cliPath, args, timeoutMs, opts)
  })

  invalidateHostTripoCache()
  const profileKey = effectiveHostProfileName(profile)
  let cred = readHostTripoCredentials(regionHint, profile)

  // Always check the profile's actual parked grant without regionHint filtering so a
  // chat `tripo_sign_in(ov)` grant is never hidden by `defaultRegion='cn'` or `'auto'`.
  // Also allow redeeming when the user is switching regions (`cred.region !== parked.region`).
  const tryRedeemParked = async (allowOverwriteExisting = false) => {
    if (activeSignIns.has(profileKey)) return false
    const parked = readDiskPendingSignIn(undefined, profile)
    if (!parked) return false
    if (cred?.key && !allowOverwriteExisting && cred.region === parked.region) return false
    try {
      const ok = await redeemParkedPendingGrantOnce({
        profileKey,
        profile,
        parkedRegion: parked.region,
        execCli,
        signal,
      })
      if (ok) {
        cred = readHostTripoCredentials(regionHint, profile)
        return true
      }
    } catch {
      signal?.throwIfAborted?.()
    }
    return false
  }

  await tryRedeemParked(false)

  const hasStoredProfile = hasAnyStoredHostProfiles()
  const proxyMeta = buildProxyStatusMeta(await resolveHostTripoProxyInfo(process.env))
  // Return the profile's active pending login regardless of `regionHint` so chat-initiated
  // `ov` device logins immediately trigger UI polling and region sync; the UI still validates
  // `pending.region === siteRegion` before rendering a device box for a manually chosen site.
  const currentPending = () => getPendingSignIn(undefined, profile)

  if (!cred?.key) {
    const pending = currentPending()
    const fallbackRegion = pending?.region ?? regionHint ?? 'ov'
    return {
      connected: false,
      ...(regionHint ? { region: regionHint } : {}),
      hasStoredProfile,
      ...proxyMeta,
      topUpUrl: topUpUrlForRegion(fallbackRegion),
      ...(pending ? { pendingLogin: pending } : {}),
    }
  }

  const probeWhoami = async (targetCred) => {
    const pRegion = targetCred.region ?? regionHint
    let res = await execCli(['whoami', '--json'], 10_000, {
      background: false,
      extraEnv: {
        ...INTERACTIVE_PROBE_ENV,
        TRIPO_API_KEY: targetCred.key,
        ...(pRegion ? { TRIPO_REGION: pRegion } : {}),
      },
      targetRegion: pRegion,
      signal,
    })
    let effectiveRegion = pRegion
    if (res.exitCode === 3 && !targetCred.explicitRegion) {
      const alternateRegion = (pRegion ?? 'ov') === 'cn' ? 'ov' : 'cn'
      const retry = await execCli(['whoami', '--json'], 10_000, {
        background: false,
        extraEnv: {
          ...INTERACTIVE_PROBE_ENV,
          TRIPO_API_KEY: targetCred.key,
          TRIPO_REGION: alternateRegion,
        },
        targetRegion: alternateRegion,
        signal,
      })
      // If alternate region succeeded OR failed due to network (meaning the key might belong to
      // the unreachable alternate region rather than being invalid!), prefer the alternate verdict.
      if (retry.exitCode === 0 || isNetworkCliFailure(retry)) {
        res = retry
        effectiveRegion = alternateRegion
      }
    }
    return { res, probeRegion: effectiveRegion }
  }

  const probeRegionFallback = cred.region ?? regionHint
  try {
    let { res, probeRegion } = await probeWhoami(cred)
    // If an old stored key expired/was revoked (exitCode 3) and a parked re-login grant was approved, redeem it now.
    if (res.exitCode === 3 && await tryRedeemParked(true) && cred?.key) {
      ({ res, probeRegion } = await probeWhoami(cred))
    }
    const effectiveMeta = res?.proxyInfo ? buildProxyStatusMeta(res.proxyInfo) : proxyMeta
    const data = res?.data ?? {}
    if (res.exitCode === 0 && taskRegions.includes(data.region) && Number.isFinite(data.balance)) {
      const live = activeSignIns.get(profileKey)
      // Abort an active sign-in watcher ONLY once a NEW key for the watcher's target region has actually landed;
      // otherwise a user switching from a connected `cn` account to `ov` would have their `ov` watcher killed on the first poll!
      if (live && data.region === live.view.region && cred.key !== live.startedKey) {
        try { live.controller.abort() } catch {}
        activeSignIns.delete(profileKey)
      }
      const pending = currentPending()
      return {
        connected: true,
        region: data.region,
        source: cred.source,
        hasStoredProfile,
        ...(cred.profile ? { profile: cred.profile } : {}),
        maskedKey: maskTripoApiKey(cred.key),
        balance: data.balance,
        ...(Number.isFinite(data.frozen) ? { frozen: data.frozen } : {}),
        ...effectiveMeta,
        topUpUrl: topUpUrlForRegion(data.region),
        ...(pending ? { pendingLogin: pending } : {}),
      }
    }
    const pending = currentPending()
    const errText = extractCliError(data, res?.timedOut ? 'Network request timed out while verifying Tripo account.' : 'Stored Tripo credentials could not be verified.', res?.stderr)
    return {
      connected: false,
      ...(probeRegion ? { region: probeRegion } : {}),
      source: cred.source,
      hasStoredProfile,
      ...(cred.profile ? { profile: cred.profile } : {}),
      maskedKey: maskTripoApiKey(cred.key),
      ...effectiveMeta,
      topUpUrl: topUpUrlForRegion(probeRegion ?? 'ov'),
      errorCode: classifyAccountFailure(res, errText),
      error: errText,
      ...(pending ? { pendingLogin: pending } : {}),
    }
  } catch (err) {
    signal?.throwIfAborted?.()
    const pending = currentPending()
    const errMsg = err instanceof Error ? err.message : 'Could not verify Tripo account status.'
    return {
      connected: false,
      ...(probeRegionFallback ? { region: probeRegionFallback } : {}),
      source: cred.source,
      hasStoredProfile,
      ...(cred.profile ? { profile: cred.profile } : {}),
      maskedKey: maskTripoApiKey(cred.key),
      ...proxyMeta,
      topUpUrl: topUpUrlForRegion(probeRegionFallback ?? 'ov'),
      errorCode: classifyAccountFailure(null, errMsg),
      error: extractCliError(null, errMsg),
      ...(pending ? { pendingLogin: pending } : {}),
    }
  }
}

/**
 * Verify a `tsk_...` API key against the selected regional Tripo API on the Host and
 * store it atomically with `0o600` permissions (never enters model prompts).
 */
export async function saveHostTripoApiKey({ region, apiKey, profile: rawProfile, runner, signal } = {}) {
  const profile = rawProfile === '' || rawProfile === null || rawProfile === undefined ? 'default' : rawProfile
  if (!taskRegions.includes(region)) {
    throw new Error('Choose a Tripo site region: "cn" or "ov".')
  }
  if (!isTaskProfile(profile)) {
    throw new Error('Invalid Tripo profile name.')
  }
  if (typeof apiKey !== 'string') {
    throw new Error('[ERR_KEY_FORMAT] Enter a valid Tripo API key starting with tsk_.')
  }
  const trimmed = apiKey.trim()
  if (!/^tsk_[A-Za-z0-9_-]{12,240}$/.test(trimmed)) {
    throw new Error('[ERR_KEY_FORMAT] Tripo API keys must start with "tsk_" and contain no spaces.')
  }

  const cliPath = bundledCli()
  const execCli = runner ?? ((args, timeoutMs, opts) => {
    if (!cliPath) throw new Error('Bundled Tripo CLI is unavailable on this host.')
    return runHostCli(cliPath, args, timeoutMs, { ...opts, targetRegion: region })
  })
  const verify = await execCli(['whoami', '--json'], 10_000, {
    background: false,
    extraEnv: {
      ...INTERACTIVE_PROBE_ENV,
      TRIPO_API_KEY: trimmed,
      TRIPO_REGION: region,
    },
    signal,
  })
  signal?.throwIfAborted?.()
  const data = verify?.data ?? {}
  if (verify.exitCode !== 0 || !taskRegions.includes(data.region) || !Number.isFinite(data.balance)) {
    const rawDetail = extractCliError(data, 'Authentication failed: invalid API key or wrong site region.', verify?.stderr)
    if (isNetworkCliFailure(verify, rawDetail)) {
      throw new Error(`[ERR_KEY_NETWORK] ${rawDetail}`)
    }
    if (verify.exitCode === 3) {
      const alternateRegion = region === 'cn' ? 'ov' : 'cn'
      const altExec = runner ?? ((args, timeoutMs, opts) => {
        if (!cliPath) throw new Error('Bundled Tripo CLI is unavailable on this host.')
        return runHostCli(cliPath, args, timeoutMs, { ...opts, targetRegion: alternateRegion })
      })
      const altVerify = await altExec(['whoami', '--json'], 10_000, {
        background: false,
        extraEnv: {
          ...INTERACTIVE_PROBE_ENV,
          TRIPO_API_KEY: trimmed,
          TRIPO_REGION: alternateRegion,
        },
        signal,
      }).catch(() => null)
      signal?.throwIfAborted?.()
      if (altVerify?.exitCode === 0 && altVerify?.data?.region === alternateRegion && Number.isFinite(altVerify?.data?.balance)) {
        throw new Error(`[ERR_KEY_CROSS_REGION:${alternateRegion}] This API key belongs to Tripo "${alternateRegion}", not "${region}" (${rawDetail}).`)
      }
      throw new Error(`[ERR_KEY_INVALID] ${rawDetail}`)
    }
    throw new Error(rawDetail)
  }

  const savedRecord = activeSignIns.get(profile)
  if (savedRecord) {
    try { savedRecord.controller.abort() } catch {}
    activeSignIns.delete(profile)
    await savedRecord.settled?.catch(() => {})
  }
  pendingRedemptions.delete(profile)
  try {
    const parked = JSON.parse(await readFile(pendingGrantFilePath(), 'utf8'))
    if ((parked?.profile || 'default') === profile) {
      await unlink(pendingGrantFilePath()).catch(() => {})
    }
  } catch {}

  let existing = {}
  const currentPath = hostConfigPath()
  try {
    existing = normalizeHostConfig(JSON.parse(await readFile(currentPath, 'utf8')))
  } catch {}
  const nextConfig = {
    ...existing,
    active_profile: profile,
    profiles: {
      ...(existing.profiles && typeof existing.profiles === 'object' ? existing.profiles : {}),
      [profile]: {
        ...(existing.profiles?.[profile] && typeof existing.profiles[profile] === 'object' ? existing.profiles[profile] : {}),
        api_key: trimmed,
        region: data.region,
      },
    },
  }
  await writeHostTripoConfigAtomically(nextConfig)

  const envKey = process.env.TRIPO_API_KEY
  if (typeof envKey === 'string' && envKey.trim()) {
    const activeEnvState = await inspectHostTripoAccount({ region: data.region, runner, signal })
    return {
      ...activeEnvState,
      hasStoredProfile: true,
      errorCode: 'envOverrideNotice',
      error: 'Saved profile key to host, while TRIPO_API_KEY in the host environment remains active for default sessions.',
    }
  }
  const proxyMeta = buildProxyStatusMeta(await resolveHostTripoProxyInfo(process.env))
  return {
    connected: true,
    region: data.region,
    source: 'profile',
    hasStoredProfile: true,
    profile,
    maskedKey: maskTripoApiKey(trimmed),
    balance: data.balance,
    ...(Number.isFinite(data.frozen) ? { frozen: data.frozen } : {}),
    ...proxyMeta,
    topUpUrl: topUpUrlForRegion(data.region),
  }
}

/**
 * Save or clear an explicit HTTP(S) proxy override on the Host (`~/.tripo/config.json`)
 * and immediately return updated account status + proxy routing metadata.
 */
export async function saveHostTripoProxy({ proxyUrl, region, profile, runner, signal } = {}) {
  const checked = validateManualProxyInput(proxyUrl)
  if (!checked.ok) {
    throw new Error(checked.message)
  }
  let normalized = checked.normalized

  let existing = {}
  const currentPath = hostConfigPath()
  try {
    existing = normalizeHostConfig(JSON.parse(await readFile(currentPath, 'utf8')))
  } catch {}
  if (normalized) {
    const parsed = new URL(normalized)
    const decodedUser = decodeURIComponent(parsed.username || '')
    const decodedPass = decodeURIComponent(parsed.password || '')
    if (/^\*{3,}$/.test(decodedUser) || /^\*{3,}$/.test(decodedPass)) {
      const storedManual = readHostManualProxyUrl(existing)
      if (storedManual && redactProxyUrl(storedManual) === normalized) {
        normalized = storedManual
      } else {
        throw new Error('[ERR_PROXY_MASKED] Enter the full proxy username and password instead of the masked placeholder.')
      }
    }
  }
  const nextConfig = { ...existing }
  if (normalized) nextConfig.dsh_proxy_url = normalized
  else delete nextConfig.dsh_proxy_url
  await writeHostTripoConfigAtomically(nextConfig)
  invalidateSystemProxyCache()
  return await inspectHostTripoAccount({ region, profile, runner, signal })
}

/** Remove stored Host profile credentials first, then report remaining active status (e.g. TRIPO_API_KEY env). */
export async function signOutHostTripoAccount({ profile: rawProfile, runner, signal } = {}) {
  const profile = rawProfile === '' || rawProfile === null ? undefined : rawProfile
  if (profile !== undefined && !isTaskProfile(profile)) {
    throw new Error('Invalid Tripo profile name.')
  }
  if (!profile) {
    const waiters = []
    for (const entry of activeSignIns.values()) {
      try { entry.controller.abort() } catch {}
      if (entry.settled) waiters.push(entry.settled.catch(() => {}))
    }
    activeSignIns.clear()
    await Promise.all(waiters)
  }
  const currentPath = hostConfigPath()
  let hadFile = false
  let existing = {}
  try {
    existing = normalizeHostConfig(JSON.parse(await readFile(currentPath, 'utf8')))
    hadFile = true
  } catch {
    invalidateHostTripoCache()
  }
  const targetProfile = profile || existing.active_profile || 'default'
  if (profile) {
    const live = activeSignIns.get(targetProfile)
    if (live) {
      try { live.controller.abort() } catch {}
      activeSignIns.delete(targetProfile)
      await live.settled?.catch(() => {})
    }
  }
  if (hadFile) {
    const profiles = { ...(existing.profiles && typeof existing.profiles === 'object' ? existing.profiles : {}) }
    if (profile) delete profiles[targetProfile]
    else for (const k of Object.keys(profiles)) delete profiles[k]
    const remaining = Object.keys(profiles)
    await writeHostTripoConfigAtomically({
      ...existing,
      active_profile: remaining[0] ?? 'default',
      profiles,
    })
  }
  if (!profile) {
    await unlink(pendingGrantFilePath()).catch(() => {})
  } else {
    try {
      const parked = JSON.parse(await readFile(pendingGrantFilePath(), 'utf8'))
      if ((parked?.profile ?? 'default') === targetProfile) {
        await unlink(pendingGrantFilePath()).catch(() => {})
      }
    } catch {}
  }

  const envKey = process.env.TRIPO_API_KEY
  if (typeof envKey === 'string' && envKey.trim()) {
    const activeEnvState = await inspectHostTripoAccount({ runner, signal })
    return {
      ...activeEnvState,
      errorCode: 'envOverrideNotice',
      error: 'Cleared local stored Tripo profile; TRIPO_API_KEY from the host environment remains active.',
    }
  }
  const proxyMeta = buildProxyStatusMeta(await resolveHostTripoProxyInfo(process.env))
  return {
    connected: false,
    hasStoredProfile: hasAnyStoredHostProfiles(),
    ...proxyMeta,
    topUpUrl: topUpUrlForRegion('ov'),
  }
}

/** Host-side browser sign-in tool (`tripo_sign_in`), bypassing sandboxed ~/.tripo EPERM. */
export function registerTripoSignIn(ctx, config, options = {}) {
  ctx.tools.register({
    name: 'tripo_sign_in',
    description:
      'Sign the user in to Tripo on the host (browser device-code flow) without touching the workspace sandbox. ' +
      'Call this whenever Tripo reports no active credentials or an expired key; never run `tripo login` in bash. ' +
      'Ask the user whether their account is on "cn" (China mainland, developers.tripo3d.com) or "ov" (International, developers.tripo3d.ai) when region is unknown, then show the verification link and one-time code.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        region: { type: 'string', enum: taskRegions, description: 'Tripo site: "cn" (China mainland) or "ov" (International).' },
        profile: { type: 'string', description: 'Optional named CLI profile to store the login under.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'region', 'verification_url', 'user_code', 'expires_in'],
        properties: {
          status: { type: 'string' },
          region: { type: 'string', enum: taskRegions },
          profile: { type: 'string' },
          verification_url: { type: 'string' },
          user_code: { type: 'string' },
          expires_in: { type: 'number' },
        },
      },
      render: (_args, v) => [{
        type: 'text',
        text: v.status === 'logged_in'
          ? `Signed in to Tripo (${v.region}) using completed browser authorization.`
          : `Open ${v.verification_url} and enter verification code ${v.user_code} (expires in ${Math.max(1, Math.round(v.expires_in / 60))} min). The plugin finishes sign-in automatically once authorized.`,
      }],
    },
    async execute(args, exec) {
      const configured = config?.defaultRegion?.get?.() ?? config?.defaultRegion
      const region = args?.region ?? (taskRegions.includes(configured) ? configured : undefined)
      return await signInOnHost({ region, profile: args?.profile, runner: options.runner, signal: exec?.signal })
    },
  })
}
