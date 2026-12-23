#!/usr/bin/env node
// Sandboxed shell entry pointed to by DSH_TRIPO_CLI.
// Bridges DSH_TRIPO_API_KEY and DSH_TRIPO_REGION from ctx.shellEnv onto the
// standard TRIPO_* variables that tripo-cli reads, so bash calls inside a
// workspace-write sandbox never need ~/.tripo write access or an upstream CLI change.
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const BUNDLED_CLI_PATH = fileURLToPath(new URL('./dist/tripo-cli.js', import.meta.url))

function ensureSandboxedTripoHome() {
  if (process.env.TRIPO_HOME) return
  const hostConfig = join(homedir(), '.tripo', 'config.json')
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
  const candidates = [
    join(tmpdir(), `tripo-dsh-home-${uid}`),
    join(process.cwd(), '.tripo-dsh-home'),
  ]
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const probe = join(dir, `.probe-${process.pid}-${Date.now()}`)
      writeFileSync(probe, '')
      unlinkSync(probe)
      const link = join(dir, 'config.json')
      let hasLink = false
      try {
        lstatSync(link)
        hasLink = true
      } catch {}
      if (!hasLink) {
        try { symlinkSync(hostConfig, link) } catch {}
      }
      process.env.TRIPO_HOME = dir
      return
    } catch {}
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
