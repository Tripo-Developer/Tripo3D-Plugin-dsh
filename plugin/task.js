import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { lstat, mkdtemp, realpath, rename, rmdir } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as sleepMs } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { resolveHostTripoProxyInfo, tripoCliEnv } from './shell-env.js'
import { isTaskId, isTaskModelPath, isTaskPreviewImagePath, isTaskProfile, taskErrorCodes, taskRecoveryKey, taskRegions, taskStatuses, taskToolName } from './workspace.js'

const SHIM_CLI_PATH = fileURLToPath(new URL('./cli-shim.js', import.meta.url))
const BUNDLED_RAW_CLI_PATH = fileURLToPath(new URL('./dist/tripo-cli.js', import.meta.url))

const commandTimeoutMs = 120_000
const dshHostMaxTimeoutMs = 600_000
export const longCommandTimeoutMs = 30 * 60_000
const downloadTimeoutMs = 10 * 60_000

function parseCommandOutput(output) {
  if (output?.truncated) return undefined
  try {
    return JSON.parse(output.text)
  } catch {
    return undefined
  }
}

export function redactInlineKeys(text) {
  return String(text ?? '')
    .replace(/tsk_[A-Za-z0-9_-]+/g, (token) => (
      token.length <= 8 ? 'tsk_****' : `tsk_****${token.slice(-4)}`
    ))
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, (token) => (
      token.length <= 8 ? 'sk-****' : `sk-****${token.slice(-4)}`
    ))
    .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)(?!\*{4}:\*{4}@(?![^/?#\s]*@))([^/?#\s]+)@/gi, '$1****:****@')
}

/**
 * Atomic file rename with bounded backoff for transient Windows Defender / AV `EPERM` or `EACCES` locks.
 */
export async function atomicRenameWithRetry(fromPath, toPath, retries = 3, renameFn = rename) {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFn(fromPath, toPath)
      return
    } catch (err) {
      const transient = err?.code === 'EPERM' || err?.code === 'EACCES'
      if (!transient || attempt >= retries) throw err
      await sleepMs(25 * (attempt + 1))
    }
  }
}

/**
 * Verify `candidatePath` is an existing regular file strictly inside `canonicalRoot`
 * with zero symlinks or Windows NTFS junctions along its relative path.
 * Immune to Windows drive-letter case (`c:\` vs `C:\`), 8.3 short paths (`ROG~1`),
 * and drive-root workspaces (`D:\`). Returns `/`-normalized relative path or `null`.
 */
export async function verifyWorkspaceRegularFile(canonicalRoot, candidatePath, platform = process.platform) {
  try {
    const leafStat = await lstat(candidatePath)
    if (!leafStat.isFile()) return null
    const realTarget = await realpath(candidatePath)
    const relNative = relative(canonicalRoot, realTarget)
    if (!relNative || relNative.startsWith('..') || isAbsolute(relNative)) return null
    const parts = relNative.split(/[\\/]+/).filter(Boolean)
    if (parts.length === 0) return null
    const resolvedTail = resolve(candidatePath).split(/[\\/]+/).filter(Boolean).slice(-parts.length)
    if (resolvedTail.length !== parts.length) return null
    const isWin = platform === 'win32'
    for (let i = 0; i < parts.length; i++) {
      const same = isWin ? resolvedTail[i].toLowerCase() === parts[i].toLowerCase() : resolvedTail[i] === parts[i]
      if (!same) return null
    }
    let cur = canonicalRoot
    for (const part of parts) {
      cur = join(cur, part)
      const segStat = await lstat(cur)
      if (segStat.isSymbolicLink()) return null
    }
    return parts.join('/')
  } catch {
    return null
  }
}

function summarizeStderrTail(stderrText, maxChars = 360) {
  if (typeof stderrText !== 'string') return ''
  const lines = stderrText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  const joined = lines.slice(-6).join(' | ')
  return joined.length > maxChars ? `...${joined.slice(-maxChars)}` : joined
}

/** Extract a clean, secret-redacted diagnostic from tripo-cli `--json` outputs (falling back to stderr tail when stdout is empty). */
export function extractCliError(data, fallback = '', stderrText = '') {
  const direct = typeof data?.error === 'string'
    ? data.error
    : typeof data?.error?.message === 'string'
      ? data.error.message
      : Array.isArray(data?.errors) && data.errors.length > 0
        ? data.errors.filter(Boolean).join('; ')
        : ''
  if (direct.trim()) return redactInlineKeys(direct.trim())
  const errTail = summarizeStderrTail(stderrText)
  const base = String(fallback ?? '').trim()
  const chosen = base && errTail ? `${base} (${errTail})` : (errTail || base)
  return chosen ? redactInlineKeys(chosen) : ''
}

// The CLI ships as a plugin dependency, so DSH never has to install anything globally:
// a `workspace-write` sandbox blocks both `npm install -g` and `~/.tripo`. TRIPO_DSH_CLI
// overrides it; a global `tripo` on PATH stays the last resort for non-DSH hosts.
export const bundledCli = () => {
  if (process.env.TRIPO_DSH_CLI) return process.env.TRIPO_DSH_CLI
  if (existsSync(BUNDLED_RAW_CLI_PATH)) return BUNDLED_RAW_CLI_PATH
  try {
    const manifestPath = createRequire(import.meta.url).resolve('tripo-cli/package.json')
    const bin = JSON.parse(readFileSync(manifestPath, 'utf8')).bin
    const entry = typeof bin === 'string' ? bin : bin?.tripo
    if (entry) return resolve(manifestPath, '..', entry)
  } catch {}
  return null
}

let cachedCliModels
/** Discover supported models and defaults from the bundled CLI at runtime (offline). */
export function discoverBundledCliModels() {
  if (cachedCliModels !== undefined) return cachedCliModels
  const cli = bundledCli()
  if (!cli) {
    cachedCliModels = null
    return null
  }
  try {
    const raw = execFileSync(process.execPath, [cli, 'models', '--json'], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      env: {
        ...process.env,
        ...(process.versions?.electron || process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
    })
    const parsed = JSON.parse(raw)
    cachedCliModels = Array.isArray(parsed) ? parsed : null
  } catch {
    cachedCliModels = null
  }
  return cachedCliModels
}

export function discoverCliDefaultModel(capabilityPrefix) {
  const catalog = discoverBundledCliModels()
  const entry = catalog?.find(item => typeof item?.capability === 'string' && item.capability.startsWith(capabilityPrefix))
  return typeof entry?.default === 'string' && entry.default ? entry.default : undefined
}

const posixQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`
// PowerShell 5.1+ treats ASCII ' and Unicode curly single quotes U+2018..U+201B as single-quote delimiters.
const pwshQuote = value => `'${String(value).replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`

function quoteShellArg(value, isWin32) {
  const str = String(value)
  if (/^[A-Za-z0-9._:/=+-]+$/.test(str)) return str
  return isWin32 ? pwshQuote(str) : posixQuote(str)
}

/**
 * Build a shell-safe command string for `ctx.shell` (`bash -c` on POSIX, `powershell -Command` on Windows).
 * Uses `cli-shim.js --dsh-argv-b64 <base64url>` instead of inline `node -e "..."` so Windows PowerShell 5.1
 * gets the mandatory `&` call operator and zero inner double quotes that Win32 CommandLineToArgvW could strip.
 */
export function formatTripoShellCommand({
  args,
  flags,
  literal = false,
  cliPath = SHIM_CLI_PATH,
  hasBundledCli = true,
  execPath = process.execPath,
  platform = process.platform,
  electronRunAsNode = Boolean(process.versions?.electron || process.env.ELECTRON_RUN_AS_NODE),
}) {
  const isWin32 = platform === 'win32'
  const quotePath = isWin32 ? pwshQuote : posixQuote
  const electronPrefix = electronRunAsNode
    ? (isWin32 ? "$env:ELECTRON_RUN_AS_NODE='1'; " : 'ELECTRON_RUN_AS_NODE=1 ')
    : ''
  const invokePrefix = `${electronPrefix}${isWin32 ? '& ' : ''}`
  if (literal) {
    const b64 = Buffer.from(JSON.stringify([...flags, ...args])).toString('base64url')
    const modeFlag = hasBundledCli ? '--dsh-argv-b64' : '--dsh-global-b64'
    return `${invokePrefix}${quotePath(execPath)} ${quotePath(cliPath)} ${modeFlag} ${b64}`
  }
  const tail = [...args, ...flags].map(tok => quoteShellArg(tok, isWin32)).join(' ')
  if (hasBundledCli) {
    return `${invokePrefix}${quotePath(execPath)} ${quotePath(cliPath)}${tail ? ` ${tail}` : ''}`
  }
  return `tripo${tail ? ` ${tail}` : ''}`
}

export async function runTripo(ctx, query, args, profile, literal = false, options = {}) {
  query.signal.throwIfAborted()
  const flags = ['--json', ...(profile ? ['--profile', profile] : [])]
  const rawCli = bundledCli()
  const command = formatTripoShellCommand({
    args,
    flags,
    literal,
    cliPath: SHIM_CLI_PATH,
    hasBundledCli: Boolean(rawCli),
  })
  const electronNodeEnv = process.versions?.electron || process.env.ELECTRON_RUN_AS_NODE
    ? { ELECTRON_RUN_AS_NODE: '1' }
    : {}
  const effectiveTimeoutMs = query.timeoutMs ?? commandTimeoutMs
  // DSH's bash/pwsh executors clamp `onExpiry: 'kill'` timeouts to `maxTimeoutMs` (default 600_000ms = 10 min).
  // Long 30-minute background `ctx.jobs` runs arm our own fused timeout signal with `onExpiry: 'none'`.
  const bypassHostClamp = effectiveTimeoutMs > dshHostMaxTimeoutMs
  const effectiveSignal = bypassHostClamp
    ? AbortSignal.any([query.signal, AbortSignal.timeout(effectiveTimeoutMs)])
    : query.signal
  // Resolve OS / Host proxy outside the sandbox so sandboxed shells inherit verified HTTP(S)_PROXY
  // even when macOS Seatbelt / Linux bwrap restricts scutil or registry inspection.
  const hostProxy = await resolveHostTripoProxyInfo(process.env)
  query.signal.throwIfAborted()
  const spec = ctx.shell.resolve({
    command,
    signal: effectiveSignal,
    workdir: query.root,
    sandboxPolicy: query.policy,
    dshEnv: query.dshEnv,
    // A key supplied by the host lets the CLI work without a `~/.tripo` login, which the
    // workspace-write sandbox cannot write.
    env: {
      ...electronNodeEnv,
      TRIPO_CLIENT_APP: 'deepseek',
      TRIPO_DISTRIBUTION_CHANNEL: 'deepseek_plugin',
      TRIPO_DSH_PROXY_RESOLVED: '1',
      ...hostProxy.envOverlay,
      ...tripoCliEnv(query.dshEnv, profile),
      ...(options?.extraEnv && typeof options.extraEnv === 'object' ? options.extraEnv : {}),
    },
    timeoutMs: effectiveTimeoutMs,
    ...(bypassHostClamp ? { onExpiry: 'none' } : {}),
    stdoutMaxBytes: 256 * 1024,
  })
  const proc = await ctx.shell.execute(spec)
  const onStderr = typeof options?.onStderr === 'function' ? options.onStderr : null
  const stderrReader = onStderr && typeof proc?.observed?.stderr?.readFrom === 'function'
    ? proc.observed.stderr
    : null
  let stderrOffset = 0
  let streamTimer
  const pumpStderr = () => {
    if (!stderrReader) return
    try {
      const chunk = stderrReader.readFrom(stderrOffset)
      if (typeof chunk?.nextOffset === 'number' && chunk.nextOffset > stderrOffset) {
        stderrOffset = chunk.nextOffset
        if (chunk.text) onStderr(chunk.text)
      }
    } catch {}
  }
  if (stderrReader) {
    const pollMs = Number.isFinite(options?.streamPollMs) && options.streamPollMs > 0 ? options.streamPollMs : 250
    streamTimer = setInterval(pumpStderr, pollMs)
    pumpStderr()
  }
  let result
  try {
    result = await proc.result()
  } finally {
    if (streamTimer !== undefined) clearInterval(streamTimer)
    pumpStderr()
  }
  if (onStderr && !stderrReader && result?.stderr?.text) {
    try { onStderr(result.stderr.text) } catch {}
  }
  if (!literal) query.signal.throwIfAborted()
  return { result, data: parseCommandOutput(result.stdout) }
}

export function createTripoQuery(ctx, exec) {
  const session = exec.agent?.session
  if (!session) throw new Error('Open a DSH conversation to use Tripo.')
  const policy = ctx.sandboxPolicy.resolve({ session })
  // Native workspace file reads use the immutable session header, even after the agent changes cwd.
  const root = session.header.cwd ?? policy.workspaceRoot
  if (typeof root !== 'string' || !isAbsolute(root)) throw new Error('Open a local DSH workspace to use Tripo.')
  return { root, policy, session, signal: exec.signal, dshEnv: ctx.shellEnv.collect(exec) }
}

export function resolveTripoProfile(identity, region, profile) {
  if (identity?.region !== region) return null
  const actual = isTaskProfile(identity.profile) && identity.source === `profile:${identity.profile}` ? identity.profile : undefined
  if ((profile && profile !== actual) || (!actual && identity.source !== 'env:TRIPO_API_KEY')) return null
  return { ...(actual ? { profile: actual } : {}) }
}

export function tripoAccountFingerprint(marker, base) {
  if (typeof marker !== 'string' || !marker || typeof base !== 'string' || !base) return undefined
  return createHash('sha256').update(JSON.stringify([marker, base])).digest('hex')
}

function accountError({ result, data }, errorCode, error) {
  if (result.exitCode === 3 || data?.exit_code === 3 || data?.http_status === 401 || data?.http_status === 403) {
    return { errorCode: 'accountMismatch', error: 'Tripo could not use this account. Restore the original CLI credentials and retry the same task.' }
  }
  if (result.exitCode === 8 || data?.exit_code === 8 || data?.http_status === 404) {
    return { errorCode: 'taskNotFound', error: 'Tripo could not find this task. Check the original account, region, and task ID.' }
  }
  if (result.exitCode === 127) return { errorCode, error: 'Tripo CLI was not found. Check that tripo is installed and available in the DSH shell.' }
  return { errorCode, error }
}

const downloadQueues = new Map()
const downloadedFiles = new Map()
const maxRememberedDownloads = 256

function rememberDownloadedFiles(key, value) {
  downloadedFiles.delete(key)
  downloadedFiles.set(key, value)
  while (downloadedFiles.size > maxRememberedDownloads) {
    const oldest = downloadedFiles.keys().next().value
    if (oldest === undefined) break
    downloadedFiles.delete(oldest)
  }
}

async function resolveCachedDownload(canonicalRoot, key, receipt) {
  const cached = downloadedFiles.get(key)
  if (!cached?.modelPath) return null
  const modelCandidate = resolve(canonicalRoot, cached.modelPath)
  if (await verifyWorkspaceRegularFile(canonicalRoot, modelCandidate).catch(() => null) !== cached.modelPath
    || !isTaskModelPath(cached.modelPath, receipt.taskId)) {
    downloadedFiles.delete(key)
    return null
  }
  let previewPath
  if (cached.previewPath) {
    const previewCandidate = resolve(canonicalRoot, cached.previewPath)
    if (await verifyWorkspaceRegularFile(canonicalRoot, previewCandidate).catch(() => null) === cached.previewPath
      && isTaskPreviewImagePath(cached.previewPath, receipt.taskId)) {
      previewPath = cached.previewPath
    }
  }
  return { ...receipt, modelPath: cached.modelPath, ...(previewPath ? { previewPath } : {}) }
}

async function downloadModel(ctx, query, receipt) {
  const failure = (errorCode, error) => ({ ...receipt, errorCode, error })
  try {
    const policy = ctx.sandboxPolicy.resolve({ session: query.session })
    if (policy.mode !== 'workspace-write' && policy.mode !== 'danger-full-access') {
      return failure('downloadFailed', 'The session is read-only. Use a writable workspace to download this task.')
    }
    const [canonicalRoot, policyRoot, currentRoot] = await Promise.all([
      realpath(query.root),
      realpath(policy.workspaceRoot),
      realpath(ctx.workingDirectory.get(query.session)),
    ])
    if (policyRoot !== canonicalRoot || currentRoot !== canonicalRoot) {
      return failure('downloadFailed', 'The download needs the conversation’s original writable workspace. Switch back and retry this task ID.')
    }
    query.signal.throwIfAborted()
    const lockKey = `${canonicalRoot}\0${taskRecoveryKey(receipt)}`
    const previous = downloadQueues.get(lockKey)
    const run = (previous ? previous.catch(() => {}) : Promise.resolve()).then(async () => {
      query.signal.throwIfAborted()
      const cached = await resolveCachedDownload(canonicalRoot, lockKey, receipt)
      if (cached) return cached
      let directory
      try {
        // Each attempt gets an empty directory, so a retry cannot overwrite an older model or follow an existing file link.
        directory = await mkdtemp(join(canonicalRoot, `tripo-task-${receipt.taskId.slice(0, 8).toLowerCase()}-`))
        const directoryName = basename(directory)
        const cliRun = await runTripo(ctx, { ...query, policy, timeoutMs: downloadTimeoutMs }, ['task', 'get', receipt.taskId, '--download', '--out', directoryName], receipt.profile)
        if (cliRun.result.exitCode !== 0) {
          return { ...receipt, ...accountError(cliRun, 'downloadFailed', 'The task succeeded, but the download failed. Retry downloading this task ID.') }
        }
        if (cliRun.data?.task_id !== receipt.taskId || cliRun.data?.status !== 'success') {
          return failure('invalidOutput', 'Tripo returned a different task or status during download. Query the original task again.')
        }
        const path = Array.isArray(cliRun.data.files)
          ? cliRun.data.files.find(file => typeof file === 'string' && /\.(?:glb|fbx|obj|stl)$/i.test(file))
          : undefined
        if (!path) return failure('invalidOutput', 'The task did not produce a supported 3D mesh (.glb, .fbx, .obj, or .stl). Check the task output format in Tripo.')
        const model = resolve(canonicalRoot, path)
        const modelPath = `${directoryName}/${basename(model)}`
        const verifiedRel = await verifyWorkspaceRegularFile(canonicalRoot, model)
        if (verifiedRel !== modelPath || !isTaskModelPath(modelPath, receipt.taskId)) {
          return failure('invalidOutput', 'The downloaded model is not an allowed workspace file. Retry downloading this task ID.')
        }
        let previewPath
        const rawPreview = Array.isArray(cliRun.data.files)
          ? cliRun.data.files.find(file => typeof file === 'string' && /\.(?:png|jpe?g|webp)$/i.test(file))
          : undefined
        if (rawPreview) {
          const previewFile = resolve(canonicalRoot, rawPreview)
          const candidatePreviewRel = `${directoryName}/${basename(previewFile)}`
          if (await verifyWorkspaceRegularFile(canonicalRoot, previewFile) === candidatePreviewRel
            && isTaskPreviewImagePath(candidatePreviewRel, receipt.taskId)) {
            previewPath = candidatePreviewRel
          }
        }
        query.signal.throwIfAborted()
        rememberDownloadedFiles(lockKey, { modelPath, ...(previewPath ? { previewPath } : {}) })
        return { ...receipt, modelPath, ...(previewPath ? { previewPath } : {}) }
      } finally {
        // Remove only the empty directory this call created, never a partial or completed download.
        if (directory !== undefined) await rmdir(directory).catch(() => {})
      }
    })
    downloadQueues.set(lockKey, run)
    try {
      return await run
    } finally {
      if (downloadQueues.get(lockKey) === run) downloadQueues.delete(lockKey)
    }
  } catch {
    query.signal.throwIfAborted()
    return failure('downloadFailed', 'The task succeeded, but its GLB could not be saved in this workspace. Retry downloading this task ID.')
  }
}

export async function inspectTask(ctx, args, exec, accountFingerprint) {
  const { taskId, region } = args ?? {}
  const profile = args?.profile === '' || args?.profile === null ? undefined : args?.profile
  const download = args?.download === null ? undefined : args?.download
  if (!isTaskId(taskId) || !taskRegions.includes(region)
    || (profile !== undefined && !isTaskProfile(profile)) || (download !== undefined && typeof download !== 'boolean')) {
    throw new Error('Use an explicit Tripo task UUID, its cn or ov region, and the original CLI profile if applicable.')
  }
  const pending = { taskId, region, ...(profile ? { profile } : {}), status: 'unknown' }
  exec.signal.throwIfAborted()
  const session = exec.agent?.session
  if (!session) return { ...pending, errorCode: 'statusUnavailable', error: 'Open a DSH conversation to query this task.' }

  try {
    const query = createTripoQuery(ctx, exec)
    const account = await runTripo(ctx, query, ['whoami'], profile)
    if (account.result.exitCode !== 0) {
      return { ...pending, ...accountError(account, 'statusUnavailable', 'Could not verify the Tripo CLI account. Check tripo whoami in the DSH shell.') }
    }
    const identity = account.data
    if (!taskRegions.includes(identity?.region)) {
      return { ...pending, errorCode: 'statusUnavailable', error: 'Tripo CLI did not report a region. Check tripo whoami in the DSH shell.' }
    }
    if (identity.region !== region) {
      return { ...pending, errorCode: 'accountMismatch', error: 'The active Tripo region is different from this task. Restore its original region and retry.' }
    }
    const accountProfile = resolveTripoProfile(identity, region, profile)
    if (!accountProfile) {
      return { ...pending, errorCode: 'accountMismatch', error: 'The Tripo CLI is not using the original profile. Restore that profile and check for environment overrides.' }
    }
    if (accountFingerprint && (accountProfile.profile !== profile
      || tripoAccountFingerprint(identity.key, identity.api_base_url) !== accountFingerprint)) {
      return { ...pending, errorCode: 'accountMismatch', error: 'Restore the Tripo account that submitted this task.' }
    }
    const verified = { ...pending, ...accountProfile }
    const lookup = await runTripo(ctx, query, ['task', 'get', taskId], accountProfile.profile)
    if (lookup.result.exitCode !== 0) {
      return { ...verified, ...accountError(lookup, 'statusUnavailable', 'Could not query this task. Retry the same task ID.') }
    }
    const task = lookup.data
    if (task?.task_id !== taskId || !taskStatuses.includes(task.status)) {
      return { ...verified, errorCode: 'invalidOutput', error: 'Tripo returned an invalid response for this task. Query the original task again.' }
    }
    const receipt = { ...verified, status: task.status }
    if (Number.isFinite(task.progress) && task.progress >= 0 && task.progress <= 100) receipt.progress = task.progress
    return download && receipt.status === 'success' ? await downloadModel(ctx, query, receipt) : receipt
  } catch {
    exec.signal.throwIfAborted()
    return { ...pending, errorCode: 'statusUnavailable', error: 'Could not query this task from the DSH workspace. Retry the same task ID.' }
  }
}

export function registerTaskTool(ctx) {
  // DSH 0.2.2-rc.5 accepts basic JSON schema types but not regex or numeric bounds.
  // The executor validates identifiers and progress before rendering the receipt.
  const taskId = { type: 'string' }
  const region = { type: 'string', enum: taskRegions }
  const profile = { type: 'string' }
  ctx.tools.register({
    name: taskToolName,
    description: 'Read one existing Tripo task and optionally download its GLB into the current DSH workspace. Pass the exact UUID and original Tripo region and CLI profile. Use after an approved Tripo CLI submission or when the user requests recovery. Never creates, retries, or charges for a generation.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['taskId', 'region'],
      properties: { taskId, region, profile, download: { type: 'boolean' } },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['taskId', 'region', 'status'],
        properties: {
          taskId, region, profile,
          status: { type: 'string', enum: taskStatuses },
          progress: { type: 'number' },
          modelPath: { type: 'string' },
          previewPath: { type: 'string' },
          error: { type: 'string' },
          errorCode: { type: 'string', enum: taskErrorCodes },
        },
      },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute(args, exec) {
      return await inspectTask(ctx, args, exec)
    },
  })
}
