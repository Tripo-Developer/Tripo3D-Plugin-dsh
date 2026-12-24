// Automatic OS system-proxy resolution for Desktop GUI launches (Windows WinINET
// Registry & macOS scutil) where `HTTPS_PROXY` / `HTTP_PROXY` are absent from
// `process.env`. Keeps explicit environment proxy settings authoritative and
// probes loopback proxy ports before injecting them so a closed local proxy app
// with stale OS settings never breaks direct China-mainland (`cn`) requests.
import { execFileSync } from 'node:child_process'
import net from 'node:net'
import { join } from 'node:path'

const CACHE_TTL_MS = 15_000
const LOOPBACK_PROBE_TIMEOUT_MS = 600
const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1,[::1]'
const PER_SCHEME_PROXY_RE = /(?:^|[;\s])(?:https?|ftp|socks[45]?)=/i

let cached = { expiresAt: 0, platform: '', result: null }

export function invalidateSystemProxyCache() {
  cached = { expiresAt: 0, platform: '', result: null }
}

function readFirstEnv(env, names) {
  for (const name of names) {
    const val = env?.[name]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

/** Normalize a raw `host:port` or `http(s)://host:port` token into a valid HTTP(S) proxy URL, or `null`. */
export function normalizeHttpProxyUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)
  const candidate = hasScheme ? trimmed : `http://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

function mergeNoProxy(existing, extraEntries = []) {
  const tokens = [
    ...String(existing ?? '').split(/[,\s;]+/),
    ...extraEntries,
    ...DEFAULT_NO_PROXY.split(','),
  ]
    .map(item => item.trim())
    .filter(Boolean)
  const out = []
  const seen = new Set()
  for (const tok of tokens) {
    if (tok === '<local>') continue
    // undici EnvHttpProxyAgent matches hostname suffixes, not glob wildcards like `127.*` or `10.*`
    if (tok.includes('*') && !tok.startsWith('*.')) continue
    const clean = tok.startsWith('*.') ? tok.slice(1) : tok
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(clean)
  }
  return out.join(',')
}

/** Parse `reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output. */
export function parseWindowsRegistryProxy(output) {
  if (typeof output !== 'string' || !output.trim()) return null
  let enabled = false
  let proxyServer = ''
  let proxyOverride = ''
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    const match = /^(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_[A-Z0-9_]+\s+(.+)$/i.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (key === 'proxyenable') {
      const num = value.toLowerCase().startsWith('0x') ? Number.parseInt(value, 16) : Number.parseInt(value, 10)
      enabled = Number.isFinite(num) && num !== 0
    } else if (key === 'proxyserver') {
      proxyServer = value
    } else if (key === 'proxyoverride') {
      proxyOverride = value
    }
  }
  if (!enabled || !proxyServer) return null

  let httpProxy = null
  let httpsProxy = null
  if (PER_SCHEME_PROXY_RE.test(proxyServer)) {
    for (const part of proxyServer.split(/[;\s]+/)) {
      const eq = part.indexOf('=')
      if (eq <= 0) continue
      const scheme = part.slice(0, eq).trim().toLowerCase()
      const target = part.slice(eq + 1).trim()
      if (scheme === 'http') httpProxy = normalizeHttpProxyUrl(target)
      else if (scheme === 'https') httpsProxy = normalizeHttpProxyUrl(target)
    }
    httpsProxy = httpsProxy ?? httpProxy
    httpProxy = httpProxy ?? httpsProxy
  } else {
    const single = normalizeHttpProxyUrl(proxyServer)
    httpProxy = single
    httpsProxy = single
  }
  if (!httpProxy && !httpsProxy) return null
  const overrideEntries = proxyOverride ? proxyOverride.split(';').map(s => s.trim()).filter(Boolean) : []
  return {
    httpProxy: httpProxy ?? httpsProxy,
    httpsProxy: httpsProxy ?? httpProxy,
    noProxy: mergeNoProxy('', overrideEntries),
  }
}

/** Parse `/usr/sbin/scutil --proxy` dictionary output on macOS. */
export function parseMacScutilProxy(output) {
  if (typeof output !== 'string' || !output.trim()) return null
  const fields = {}
  const exceptions = []
  let inExceptions = false
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false
        continue
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(line)
      if (itemMatch) exceptions.push(itemMatch[1].trim())
      continue
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true
      continue
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line)
    if (kv) fields[kv[1]] = kv[2].trim()
  }

  const formatHostPort = (host, port) => {
    const clean = host.trim()
    const bracketed = clean.includes(':') && !clean.startsWith('[') ? `[${clean}]` : clean
    return `${bracketed}:${port}`
  }
  const httpEnabled = fields.HTTPEnable === '1' && fields.HTTPProxy && fields.HTTPPort
  const httpsEnabled = fields.HTTPSEnable === '1' && fields.HTTPSProxy && fields.HTTPSPort
  const httpProxy = httpEnabled ? normalizeHttpProxyUrl(formatHostPort(fields.HTTPProxy, fields.HTTPPort)) : null
  const httpsProxy = httpsEnabled ? normalizeHttpProxyUrl(formatHostPort(fields.HTTPSProxy, fields.HTTPSPort)) : null
  if (!httpProxy && !httpsProxy) return null
  return {
    httpProxy: httpProxy ?? httpsProxy,
    httpsProxy: httpsProxy ?? httpProxy,
    noProxy: mergeNoProxy('', exceptions),
  }
}

function queryOsSystemProxySync(platform = process.platform, reader) {
  if (typeof reader === 'function') return reader(platform)
  try {
    if (platform === 'win32') {
      const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
      const regExe = join(sysRoot, 'System32', 'reg.exe')
      const out = execFileSync(regExe, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
      return parseWindowsRegistryProxy(out)
    }
    if (platform === 'darwin') {
      const out = execFileSync('/usr/sbin/scutil', ['--proxy'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      return parseMacScutilProxy(out)
    }
  } catch {}
  return null
}

function isLoopbackProxyHost(hostname) {
  const clean = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase()
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1'
}

function probeSingleTcpHost(host, port, timeoutMs) {
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({
      host,
      port,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 100,
    })
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      resolvePromise(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export async function probeProxyEndpointReachable(proxyUrl, timeoutMs = LOOPBACK_PROBE_TIMEOUT_MS) {
  let parsed
  try {
    parsed = new URL(proxyUrl)
  } catch {
    return false
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!isLoopbackProxyHost(host)) {
    // Corporate / remote proxies are trusted without local loopback probing.
    return true
  }
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return false
  }
  // On Windows 10/11, `localhost` tries `::1` first (up to ~2s SYN wait when Clash binds 127.0.0.1 only).
  // Race IPv4 `127.0.0.1` alongside `localhost` so IPv4-only local proxies resolve in ~1ms.
  if (host.toLowerCase() === 'localhost') {
    const results = await Promise.all([
      probeSingleTcpHost('127.0.0.1', port, timeoutMs),
      probeSingleTcpHost('::1', port, timeoutMs),
    ])
    return results.some(Boolean)
  }
  return await probeSingleTcpHost(host, port, timeoutMs)
}

function buildProxyEnvOverlay({ httpProxy, httpsProxy, noProxy }, existingNoProxy) {
  const resolvedHttps = httpsProxy || httpProxy
  const resolvedHttp = httpProxy || httpsProxy
  if (!resolvedHttps && !resolvedHttp) return {}
  const mergedNoProxy = mergeNoProxy(existingNoProxy, noProxy ? noProxy.split(',') : [])
  return {
    ...(resolvedHttps ? { HTTPS_PROXY: resolvedHttps, https_proxy: resolvedHttps } : {}),
    ...(resolvedHttp ? { HTTP_PROXY: resolvedHttp, http_proxy: resolvedHttp } : {}),
    NO_PROXY: mergedNoProxy,
    no_proxy: mergedNoProxy,
    NODE_USE_ENV_PROXY: '1',
  }
}

/**
 * Resolve proxy environment variables for Tripo CLI child processes:
 * 1. If `HTTPS_PROXY` / `HTTP_PROXY` is already set in `baseEnv`, keep it untouched
 *    (only ensuring loopback `NO_PROXY` entries exist if `NO_PROXY` was empty).
 * 2. If only `ALL_PROXY` / `all_proxy` is set with an `http(s)://` URL, mirror it onto
 *    `HTTPS_PROXY` and `HTTP_PROXY` because `tripo-cli` reads only `HTTP(S)_PROXY`.
 * 3. Otherwise detect Windows Registry (`Internet Settings`) or macOS (`scutil --proxy`)
 *    system proxy settings and verify loopback proxy liveness before applying.
 */
export async function resolveSystemProxyEnv(baseEnv = process.env, options = {}) {
  const existingHttps = readFirstEnv(baseEnv, ['HTTPS_PROXY', 'https_proxy'])
  const existingHttp = readFirstEnv(baseEnv, ['HTTP_PROXY', 'http_proxy'])
  const existingNoProxy = readFirstEnv(baseEnv, ['NO_PROXY', 'no_proxy'])

  if (existingHttps || existingHttp) {
    if (existingNoProxy) return {}
    const merged = mergeNoProxy('')
    return { NO_PROXY: merged, no_proxy: merged }
  }

  const allProxy = normalizeHttpProxyUrl(readFirstEnv(baseEnv, ['ALL_PROXY', 'all_proxy']))
  if (allProxy) {
    return buildProxyEnvOverlay({ httpProxy: allProxy, httpsProxy: allProxy, noProxy: '' }, existingNoProxy)
  }

  const platform = options.platform ?? process.platform
  const useCache = options.reader === undefined && options.probe === undefined
  const now = Date.now()
  if (useCache && cached.platform === platform && now < cached.expiresAt) {
    return cached.result ? buildProxyEnvOverlay(cached.result, existingNoProxy) : {}
  }

  const detected = queryOsSystemProxySync(platform, options.reader)
  if (!detected) {
    if (useCache) cached = { expiresAt: now + CACHE_TTL_MS, platform, result: null }
    return {}
  }

  const probe = options.probe ?? probeProxyEndpointReachable
  const primaryUrl = detected.httpsProxy || detected.httpProxy
  const reachable = await probe(primaryUrl)
  if (!reachable) {
    if (useCache) cached = { expiresAt: now + 5_000, platform, result: null }
    return {}
  }

  if (useCache) cached = { expiresAt: now + CACHE_TTL_MS, platform, result: detected }
  return buildProxyEnvOverlay(detected, existingNoProxy)
}
