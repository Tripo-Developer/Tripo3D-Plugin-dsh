#!/usr/bin/env node
// Sandboxed shell entry pointed to by DSH_TRIPO_CLI.
// Bridges DSH_TRIPO_API_KEY and DSH_TRIPO_REGION from ctx.shellEnv onto the
// standard TRIPO_* variables that tripo-cli reads, so bash calls inside a
// workspace-write sandbox never need ~/.tripo write access or an upstream CLI change.
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveEffectiveProxyInfo } from './system-proxy.js'

const BUNDLED_CLI_PATH = fileURLToPath(new URL('./dist/tripo-cli.js', import.meta.url))

let globalFallbackMode = false
if ((process.argv[2] === '--dsh-argv-b64' || process.argv[2] === '--dsh-global-b64') && typeof process.argv[3] === 'string') {
  globalFallbackMode = process.argv[2] === '--dsh-global-b64'
  let decoded
  try {
    decoded = JSON.parse(Buffer.from(process.argv[3], 'base64url').toString('utf8'))
  } catch {
    process.stderr.write('Invalid base64url argv payload passed to cli-shim.js.\n')
    process.exit(2)
  }
  if (!Array.isArray(decoded) || decoded.some(item => typeof item !== 'string')) {
    process.stderr.write('Decoded argv payload must be an array of strings.\n')
    process.exit(2)
  }
  process.argv = [process.argv[0], process.argv[1], ...decoded]
}

function isDirectoryWritable(dir) {
  if (typeof dir !== 'string' || !dir) return false
  let probe
  try {
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    probe = join(dir, `.probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    writeFileSync(probe, '', { flag: 'wx', mode: 0o600 })
    unlinkSync(probe)
    return true
  } catch {
    if (probe) {
      try { unlinkSync(probe) } catch {}
    }
    return false
  }
}

function resolveHostConfigTarget(inheritedTripoHome) {
  if (typeof inheritedTripoHome === 'string' && inheritedTripoHome) {
    const inheritedCfg = resolve(inheritedTripoHome, 'config.json')
    if (existsSync(inheritedCfg)) return inheritedCfg
  }
  const primary = join(homedir(), '.tripo', 'config.json')
  if (existsSync(primary)) return primary
  const dshHome = process.env.DSH_HOME
  if (typeof dshHome === 'string' && isAbsolute(dshHome)) {
    const fallback = join(dshHome, 'tripo-host-config.json')
    if (existsSync(fallback)) return fallback
  }
  return primary
}

function ensureSandboxedTripoHome() {
  const inheritedTripoHome = process.env.TRIPO_HOME
  if (inheritedTripoHome && isDirectoryWritable(inheritedTripoHome)) return
  const hostConfig = resolveHostConfigTarget(inheritedTripoHome)
  const hasUid = typeof process.getuid === 'function'
  const uid = hasUid ? process.getuid() : null
  const uidTag = uid !== null ? String(uid) : 'user'
  const candidates = [
    join(tmpdir(), `tripo-dsh-home-${uidTag}`),
    join(process.cwd(), '.tripo-dsh-home'),
  ]
  for (const dir of candidates) {
    let probe
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const dirStat = lstatSync(dir)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue
      if (uid !== null) {
        if (dirStat.uid !== uid) continue
        try { chmodSync(dir, 0o700) } catch {}
        if ((lstatSync(dir).mode & 0o077) !== 0) continue
      }

      probe = join(dir, `.probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      writeFileSync(probe, '', { flag: 'wx', mode: 0o600 })
      unlinkSync(probe)
      probe = undefined

      // Enforce that config.json inside TRIPO_HOME is either our exact symlink to
      // hostConfig (never an attacker-planted regular file with api_base_url) or absent.
      const link = join(dir, 'config.json')
      let validLink = false
      try {
        const linkStat = lstatSync(link)
        if (linkStat.isSymbolicLink() && readlinkSync(link) === hostConfig) {
          validLink = true
        } else if (linkStat.isDirectory() && !linkStat.isSymbolicLink()) {
          rmSync(link, { recursive: true, force: true })
        } else {
          unlinkSync(link)
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') continue
      }
      if (!validLink) {
        try {
          symlinkSync(hostConfig, link)
          const checkStat = lstatSync(link)
          if (!checkStat.isSymbolicLink() || readlinkSync(link) !== hostConfig) continue
        } catch (symErr) {
          // Unprivileged Windows hosts without Developer Mode reject file symlinks with EPERM/ENOSYS.
          // Proceed only after confirming config.json is strictly ENOENT (preventing api_base_url hijack).
          if (symErr?.code !== 'EPERM' && symErr?.code !== 'ENOSYS') continue
          let absent = false
          try {
            lstatSync(link)
          } catch (statErr) {
            absent = statErr?.code === 'ENOENT'
          }
          if (!absent) continue
          if (!process.env.TRIPO_DSH_HOST_CONFIG && existsSync(hostConfig)) {
            process.env.TRIPO_DSH_HOST_CONFIG = hostConfig
          }
        }
      }

      process.env.TRIPO_HOME = dir
      return
    } catch {
      if (probe) {
        try { unlinkSync(probe) } catch {}
      }
    }
  }
}

const argv = process.argv.slice(2)

function detectSubcommandVerb(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok === '--') return tokens[i + 1] ?? ''
    if (tok === '--profile') {
      i += 1
      continue
    }
    if (tok.startsWith('-')) continue
    return tok
  }
  return ''
}

const subcommandVerb = detectSubcommandVerb(argv)
if (process.env.DSH_SHELL === '1' && (subcommandVerb === 'login' || subcommandVerb === 'logout' || subcommandVerb === 'use')) {
  const msg = `Cannot run "tripo ${subcommandVerb}" inside the sandboxed DSH shell because credentials saved in sandbox temp storage do not persist to the host or Plugin Settings UI. Call the native tripo_sign_in tool (or open Plugin Settings -> Tripo account & credits) instead.`
  if (argv.includes('--json') || !process.stdout.isTTY) {
    process.stdout.write(`${JSON.stringify({ error: msg, exit_code: 2 })}\n`)
  }
  process.stderr.write(`${msg}\n`)
  process.exit(2)
}

const explicitProfile = Boolean(process.env.TRIPO_PROFILE)
  || argv.some((arg) => arg === '--profile' || arg.startsWith('--profile='))

const key = process.env.DSH_TRIPO_API_KEY
const source = process.env.DSH_TRIPO_KEY_SOURCE
if (!process.env.TRIPO_API_KEY && typeof key === 'string' && key.trim()) {
  if (source === 'env' || !explicitProfile) {
    process.env.TRIPO_API_KEY = key.trim()
    const region = process.env.DSH_TRIPO_REGION
    if (!process.env.TRIPO_REGION && (region === 'cn' || region === 'ov')) {
      process.env.TRIPO_REGION = region
    }
  }
}

ensureSandboxedTripoHome()

if (!process.env.TRIPO_CLIENT_APP) process.env.TRIPO_CLIENT_APP = 'deepseek'
if (!process.env.TRIPO_DISTRIBUTION_CHANNEL) process.env.TRIPO_DISTRIBUTION_CHANNEL = 'deepseek_plugin'

const hostManualProxy = process.env.DSH_TRIPO_PROXY
const hostProxyAlreadyResolved = process.env.TRIPO_DSH_PROXY_RESOLVED === '1'
delete process.env.DSH_TRIPO_API_KEY
delete process.env.DSH_TRIPO_KEY_SOURCE
delete process.env.DSH_TRIPO_PROXY
delete process.env.TRIPO_DSH_PROXY_RESOLVED

if (!hostProxyAlreadyResolved) {
  const { envOverlay: detectedProxyEnv } = await resolveEffectiveProxyInfo(process.env, {
    ...(hostManualProxy ? { manualProxyUrl: hostManualProxy } : {}),
  })
  Object.assign(process.env, detectedProxyEnv)
}

function resolveRawCli() {
  if (process.env.TRIPO_DSH_RAW_CLI) return process.env.TRIPO_DSH_RAW_CLI
  if (process.env.TRIPO_DSH_CLI && !process.env.TRIPO_DSH_CLI.endsWith('cli-shim.js')) {
    return process.env.TRIPO_DSH_CLI
  }
  if (existsSync(BUNDLED_CLI_PATH)) return BUNDLED_CLI_PATH
  const manifestPath = createRequire(import.meta.url).resolve('tripo-cli/package.json')
  const bin = JSON.parse(readFileSync(manifestPath, 'utf8')).bin
  const entry = typeof bin === 'string' ? bin : bin?.tripo
  if (!entry) throw new Error('Bundled tripo-cli entry was not found.')
  return resolve(manifestPath, '..', entry)
}

if (globalFallbackMode) {
  const { spawnSync } = createRequire(import.meta.url)('node:child_process')
  const pwshQuote = (value) => `'${String(value).replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`
  const forwarded = process.argv.slice(2)
  const child = process.platform === 'win32'
    ? spawnSync('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `& tripo${forwarded.length ? ` ${forwarded.map(pwshQuote).join(' ')}` : ''}; exit $LASTEXITCODE`,
      ], { stdio: 'inherit', windowsHide: true })
    : spawnSync('tripo', forwarded, { stdio: 'inherit' })
  process.exit(child.status ?? 127)
} else {
  await import(pathToFileURL(resolveRawCli()).href)
}
