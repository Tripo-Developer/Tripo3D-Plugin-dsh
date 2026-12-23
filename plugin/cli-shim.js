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

const BUNDLED_CLI_PATH = fileURLToPath(new URL('./dist/tripo-cli.js', import.meta.url))

function resolveHostConfigTarget() {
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
  if (process.env.TRIPO_HOME) return
  const hostConfig = resolveHostConfigTarget()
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

delete process.env.DSH_TRIPO_API_KEY
delete process.env.DSH_TRIPO_KEY_SOURCE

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

await import(pathToFileURL(resolveRawCli()).href)
