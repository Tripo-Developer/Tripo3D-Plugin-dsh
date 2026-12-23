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
import { isTaskProfile, taskRegions } from './workspace.js'

const CLI_KEY = 'DSH_TRIPO_CLI'
const NODE_KEY = 'DSH_TRIPO_NODE'
const KEY_KEY = 'DSH_TRIPO_API_KEY'
const REGION_KEY = 'DSH_TRIPO_REGION'
const PROFILE_KEY = 'DSH_TRIPO_PROFILE'
const SOURCE_KEY = 'DSH_TRIPO_KEY_SOURCE'

const SHIM_PATH = fileURLToPath(new URL('./cli-shim.js', import.meta.url))

export const tripoShellVariables = {
  [CLI_KEY]: { description: 'The Tripo CLI entry shipped with this plugin (POSIX: ELECTRON_RUN_AS_NODE=1 "$DSH_TRIPO_NODE" "$DSH_TRIPO_CLI" <command>; PowerShell: $env:ELECTRON_RUN_AS_NODE=\'1\'; & $env:DSH_TRIPO_NODE $env:DSH_TRIPO_CLI <command>).' },
  [NODE_KEY]: { description: 'Node.js executable that runs DSH_TRIPO_CLI.' },
  [KEY_KEY]: { description: 'Active Tripo API key supplied by the host session; read automatically by DSH_TRIPO_CLI. Never print it.' },
  [REGION_KEY]: { description: 'Active Tripo region for the current session: cn or ov.' },
  [PROFILE_KEY]: { description: 'Active Tripo CLI profile name when credentials come from the host profile store.' },
  [SOURCE_KEY]: { description: 'Origin of DSH_TRIPO_API_KEY: env or profile.' },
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
      const region = named.region === 'cn' || named.region === 'ov' ? named.region : preferredRegion
      return {
        key: named.api_key.trim(),
        ...(region === 'cn' || region === 'ov' ? { region } : {}),
        profile: requestedProfile,
        source: 'profile',
      }
    }
  }
  const envKey = process.env.TRIPO_API_KEY
  if (typeof envKey === 'string' && envKey.trim() && !requestedProfile) {
    const envRegion = process.env.TRIPO_REGION || preferredRegion
    return {
      key: envKey.trim(),
      ...(envRegion === 'cn' || envRegion === 'ov' ? { region: envRegion } : {}),
      source: 'env',
    }
  }
  const profileName = requestedProfile || process.env.TRIPO_PROFILE || cfg.active_profile || 'default'
  const entry = cfg.profiles?.[profileName]
  if (entry && typeof entry.api_key === 'string' && entry.api_key.trim()) {
    const region = entry.region === 'cn' || entry.region === 'ov' ? entry.region : preferredRegion
    return {
      key: entry.api_key.trim(),
      ...(region === 'cn' || region === 'ov' ? { region } : {}),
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
  return env
}

function hostCleanEnv(extraEnv = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase()
    if (upper === 'TRIPO_API_KEY' || upper === 'TRIPO_REGION' || upper === 'TRIPO_PROFILE' || upper.startsWith('DSH_TRIPO_') || v === undefined) continue
    env[k] = v
  }
  if (process.versions?.electron || process.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = '1'
  env.TRIPO_CLIENT_APP = 'deepseek'
  env.TRIPO_DISTRIBUTION_CHANNEL = 'deepseek_plugin'
  Object.assign(env, extraEnv)
  return env
}

const activeHostChildren = new Set()

function runHostCli(cliPath, args, timeoutMs = 30_000, { background = false, extraEnv, signal } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error('Aborted'))
      return
    }
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: hostCleanEnv(extraEnv),
      stdio: background ? 'ignore' : ['ignore', 'pipe', 'pipe'],
      detached: false,
      windowsHide: true,
    })
    activeHostChildren.add(child)
    if (background) child.unref?.()
    let stdout = ''
    let stderr = ''
    const onAbort = () => {
      try { child.kill('SIGTERM') } catch {}
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
    }, timeoutMs)
    timer.unref?.()
    if (!background) {
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { if (stdout.length < 262_144) stdout += chunk })
      child.stderr.on('data', (chunk) => { if (stderr.length < 262_144) stderr += chunk })
    }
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
      resolvePromise({ exitCode: code ?? 1, stdout, stderr, data })
    })
  })
}

const activeSignIns = new Map()

/** Release any in-flight host CLI probes or device-login watchers when the plugin disables or unloads. */
export function disposeHostSignIns() {
  activeSignIns.clear()
  for (const child of activeHostChildren) {
    try { child.kill('SIGTERM') } catch {}
  }
  activeHostChildren.clear()
}

export function getPendingSignIn(region, profile) {
  if (region && taskRegions.includes(region)) {
    return activeSignIns.get(`${region}:${profile ?? 'default'}`) ?? null
  }
  for (const entry of activeSignIns.values()) return entry
  return null
}

/**
 * Start a browser device-auth login on the host (outside the sandbox) and poll for
 * completion in the background so ~/.tripo/config.json updates as soon as approved.
 * Also handles immediate grant redemption (`status: 'logged_in'`) when a pending browser
 * grant was already approved before a retry/reload.
 */
export async function signInOnHost({ region, profile: rawProfile, runner, signal } = {}) {
  const profile = rawProfile === '' || rawProfile === null ? undefined : rawProfile
  if (!taskRegions.includes(region)) {
    throw new Error('Choose a Tripo site region: "cn" (developers.tripo3d.com) or "ov" (developers.tripo3d.ai).')
  }
  if (profile !== undefined && !isTaskProfile(profile)) {
    throw new Error('Invalid Tripo profile name.')
  }
  const slotKey = `${region}:${profile ?? 'default'}`
  if (activeSignIns.has(slotKey)) return activeSignIns.get(slotKey)

  const cliPath = bundledCli()
  const execCli = runner ?? ((args, timeoutMs, opts) => {
    if (!cliPath) throw new Error('Bundled Tripo CLI is unavailable on this host.')
    return runHostCli(cliPath, args, timeoutMs, opts)
  })
  const baseArgs = ['login', '--region', region, ...(profile ? ['--profile', profile] : []), '--no-open', '--json']
  const started = await execCli([...baseArgs, '--no-wait'], 30_000, { background: false, signal })
  const payload = started?.data ?? {}
  if (started.exitCode === 0 && payload.status === 'logged_in') {
    const resolvedRegion = taskRegions.includes(payload.region) ? payload.region : region
    invalidateHostTripoCache()
    activeSignIns.delete(slotKey)
    return {
      status: 'logged_in',
      region: resolvedRegion,
      ...(profile ? { profile } : {}),
      verification_url: topUpUrlForRegion(resolvedRegion),
      user_code: '',
      expires_in: 0,
    }
  }
  if (started.exitCode !== 0 || typeof payload.verification_url !== 'string' || !payload.verification_url.startsWith('https://')) {
    throw new Error(extractCliError(payload, 'Tripo CLI could not start browser device sign-in.', started?.stderr))
  }
  const expiresIn = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 600
  const view = {
    status: 'waiting_for_approval',
    region,
    ...(profile ? { profile } : {}),
    verification_url: payload.verification_url,
    user_code: String(payload.user_code ?? ''),
    expires_in: expiresIn,
  }
  activeSignIns.set(slotKey, view)
  Promise.resolve()
    .then(() => execCli(baseArgs, (expiresIn + 30) * 1000, { background: true }))
    .then((done) => {
      if (done?.exitCode === 0) invalidateHostTripoCache()
    })
    .catch(() => {})
    .finally(() => {
      if (activeSignIns.get(slotKey) === view) activeSignIns.delete(slotKey)
    })
  return view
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
  invalidateHostTripoCache()
  const hasStoredProfile = hasAnyStoredHostProfiles()
  const cred = readHostTripoCredentials(regionHint, profile)
  const pending = getPendingSignIn(regionHint, profile)
  const fallbackRegion = cred?.region ?? regionHint ?? pending?.region ?? 'ov'

  if (!cred?.key) {
    return {
      connected: false,
      ...(regionHint ? { region: regionHint } : {}),
      hasStoredProfile,
      topUpUrl: topUpUrlForRegion(fallbackRegion),
      ...(pending ? { pendingLogin: pending } : {}),
    }
  }

  const cliPath = bundledCli()
  const execCli = runner ?? ((args, timeoutMs, opts) => {
    if (!cliPath) throw new Error('Bundled Tripo CLI is unavailable on this host.')
    return runHostCli(cliPath, args, timeoutMs, opts)
  })
  const probeRegion = cred.region ?? regionHint
  const extraEnv = {
    TRIPO_API_KEY: cred.key,
    ...(probeRegion ? { TRIPO_REGION: probeRegion } : {}),
  }
  try {
    const res = await execCli(['whoami', '--json'], 15_000, { background: false, extraEnv, signal })
    const data = res?.data ?? {}
    if (res.exitCode === 0 && taskRegions.includes(data.region) && Number.isFinite(data.balance)) {
      return {
        connected: true,
        region: data.region,
        source: cred.source,
        hasStoredProfile,
        ...(cred.profile ? { profile: cred.profile } : {}),
        maskedKey: maskTripoApiKey(cred.key),
        balance: data.balance,
        ...(Number.isFinite(data.frozen) ? { frozen: data.frozen } : {}),
        topUpUrl: topUpUrlForRegion(data.region),
      }
    }
    return {
      connected: false,
      ...(probeRegion ? { region: probeRegion } : {}),
      source: cred.source,
      hasStoredProfile,
      ...(cred.profile ? { profile: cred.profile } : {}),
      maskedKey: maskTripoApiKey(cred.key),
      topUpUrl: topUpUrlForRegion(probeRegion ?? 'ov'),
      error: extractCliError(data, 'Stored Tripo credentials could not be verified.', res?.stderr),
      ...(pending ? { pendingLogin: pending } : {}),
    }
  } catch (err) {
    signal?.throwIfAborted?.()
    return {
      connected: false,
      ...(probeRegion ? { region: probeRegion } : {}),
      source: cred.source,
      hasStoredProfile,
      ...(cred.profile ? { profile: cred.profile } : {}),
      maskedKey: maskTripoApiKey(cred.key),
      topUpUrl: topUpUrlForRegion(probeRegion ?? 'ov'),
      error: extractCliError(null, err instanceof Error ? err.message : 'Could not verify Tripo account status.'),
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
    throw new Error('Enter a valid Tripo API key starting with tsk_.')
  }
  const trimmed = apiKey.trim()
  if (!/^tsk_[A-Za-z0-9_-]{12,240}$/.test(trimmed)) {
    throw new Error('Tripo API keys must start with "tsk_" and contain no spaces.')
  }

  const cliPath = bundledCli()
  const execCli = runner ?? ((args, timeoutMs, opts) => {
    if (!cliPath) throw new Error('Bundled Tripo CLI is unavailable on this host.')
    return runHostCli(cliPath, args, timeoutMs, opts)
  })
  const verify = await execCli(['whoami', '--json'], 15_000, {
    background: false,
    extraEnv: { TRIPO_API_KEY: trimmed, TRIPO_REGION: region },
    signal,
  })
  const data = verify?.data ?? {}
  if (verify.exitCode !== 0 || !taskRegions.includes(data.region) || !Number.isFinite(data.balance)) {
    throw new Error(extractCliError(data, 'Authentication failed: invalid API key or wrong site region.', verify?.stderr))
  }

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
  activeSignIns.delete(`${region}:${profile}`)

  const envKey = process.env.TRIPO_API_KEY
  if (typeof envKey === 'string' && envKey.trim()) {
    const activeEnvState = await inspectHostTripoAccount({ region: data.region, runner, signal })
    return {
      ...activeEnvState,
      hasStoredProfile: true,
      error: 'Saved profile key to host, while TRIPO_API_KEY in the host environment remains active for default sessions.',
    }
  }
  return {
    connected: true,
    region: data.region,
    source: 'profile',
    hasStoredProfile: true,
    profile,
    maskedKey: maskTripoApiKey(trimmed),
    balance: data.balance,
    ...(Number.isFinite(data.frozen) ? { frozen: data.frozen } : {}),
    topUpUrl: topUpUrlForRegion(data.region),
  }
}

/** Remove stored Host profile credentials first, then report remaining active status (e.g. TRIPO_API_KEY env). */
export async function signOutHostTripoAccount({ profile: rawProfile, runner, signal } = {}) {
  const profile = rawProfile === '' || rawProfile === null ? undefined : rawProfile
  if (profile !== undefined && !isTaskProfile(profile)) {
    throw new Error('Invalid Tripo profile name.')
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
  for (const r of taskRegions) activeSignIns.delete(`${r}:${targetProfile}`)

  const envKey = process.env.TRIPO_API_KEY
  if (typeof envKey === 'string' && envKey.trim()) {
    const activeEnvState = await inspectHostTripoAccount({ runner, signal })
    return {
      ...activeEnvState,
      error: 'Cleared local stored Tripo profile; TRIPO_API_KEY from the host environment remains active.',
    }
  }
  return {
    connected: false,
    hasStoredProfile: hasAnyStoredHostProfiles(),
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
