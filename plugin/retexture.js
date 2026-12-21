import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { batchLedger } from './batch.js'
import { approvePaidQuote, dispatchPaidQuote, preparePaidQuote } from './paid.js'
import { recordSubmittedTask } from './resume.js'
import { createTripoQuery, resolveTripoProfile, runTripo } from './task.js'
import { confirmWorkspaceReceipt, findTextureSource, readTextureVersions, recordTextureVersion, recoverTextureSubmission } from './versions.js'
import { generationModels, isImagePath, isTaskId, isTaskProfile, nextStepAction, taskRegions, textureEndpoints, textureRemotePackage, workspaceApprovalId } from './workspace.js'

const maxQuotes = 64
const preparationTimeout = 120_000
const panelOperations = ['texture', 'rig', 'retarget', 'generate', 'decimate', 'segment', 'convert']
const failure = (status, error) => ({ status, error })

function assetNotice(receipt) {
  const body = {
    taskId: receipt.taskId, region: receipt.region, status: receipt.status,
    ...(receipt.profile ? { profile: receipt.profile } : {}),
    ...(receipt.modelPath ? { modelPath: receipt.modelPath } : {}),
    ...(receipt.previewPath ? { previewPath: receipt.previewPath } : {}),
    ...(receipt.exportPath ? { exportPath: receipt.exportPath } : {}),
    ...(receipt.operation ? { operation: receipt.operation } : {}),
    ...(receipt.prompt ? { prompt: receipt.prompt } : {}),
  }
  return `tripo-asset ${JSON.stringify(body)}`
}

function notifyPanelSubmission(agent, operation, taskId) {
  try {
    agent.inject({
      id: randomUUID(), role: 'user',
      content: [{ type: 'text', text: `The user submitted Tripo ${operation} task ${taskId} from the Tripo 3D panel. It is already paid for; do not submit it again.` }],
      source: { kind: 'tripo-studio', form: 'notice', summary: `Tripo ${operation} task submitted from the panel` },
    })
  } catch {
    // A failed notice must not change the receipt of a paid task.
  }
}

export function snapshotExtension(bytes) {
  const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end))
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  return undefined
}

async function saveSnapshot(root, modelPath, image) {
  if (typeof modelPath !== 'string' || !/^tripo-task-[a-f0-9]{8}-[A-Za-z0-9]{6}\/[A-Za-z0-9_.-]+\.glb$/i.test(modelPath)) {
    throw new Error('Choose a downloaded Tripo model before saving a snapshot.')
  }
  const base = await realpath(root)
  const model = join(base, modelPath)
  if (!(await lstat(model)).isFile() || await realpath(model) !== model) throw new Error('The Tripo model is not in this workspace.')
  const bytes = await readFile(image)
  // The attachment store may re-encode large images, so the name follows the stored bytes.
  const extension = snapshotExtension(bytes)
  if (!extension) throw new Error('The snapshot is not a PNG, JPEG or WebP image.')
  const path = `${dirname(modelPath)}/snapshot-${Date.now()}.${extension}`
  await writeFile(join(base, path), bytes, { flag: 'wx' })
  return path
}

async function workspaceRegion(ctx, query, config, requested) {
  const preference = typeof config?.defaultRegion?.get === 'function' ? config.defaultRegion.get() : 'auto'
  const { result, data } = await runTripo(ctx, query, ['whoami'], requested?.profile)
  if (result.exitCode !== 0 || !taskRegions.includes(data?.region)) throw new Error('Could not verify the Tripo account for this workspace.')
  const region = requested?.region ?? (preference === 'auto' ? data.region : preference)
  if (region !== data.region) throw new Error('The Tripo preference region does not match the active account.')
  const resolved = resolveTripoProfile(data, region, requested?.profile)
  if (!resolved) throw new Error('Could not verify the Tripo CLI profile for this workspace.')
  return { region, ...resolved }
}

async function sessionExecution(ctx, sessionId, signal) {
  signal.throwIfAborted()
  const { agent } = await ctx.sessionController.resolveAgent(sessionId)
  signal.throwIfAborted()
  if (!agent || agent.session.id !== sessionId || agent.session.header.origin === 'subagent') {
    throw new Error('Open the original main DSH conversation to work on this model.')
  }
  return { agent, signal }
}

async function runTripoCommand(ctx, scope, handler, invocation) {
  const sessionId = invocation.agent?.session?.id
  if (typeof sessionId !== 'string') return { kind: 'error', text: 'Open a DSH conversation before using /tripo.' }
  const line = invocation.rawInput.trim()
  const finish = receipt => ({
    kind: receipt.status === 'queued' || receipt.status === 'success' ? 'success' : 'error',
    text: `${receipt.error || `Tripo ${receipt.operation ?? 'task'} ${receipt.taskId ?? ''} is ${receipt.status}.`}\n${assetNotice(receipt)}`,
  })
  try {
    if (line.startsWith('submit ')) {
      return finish(await handler.submit(sessionId, line.slice('submit '.length).trim(), invocation.signal))
    }
    if (line.startsWith('generate ')) {
      const options = JSON.parse(line.slice('generate '.length))
      if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Describe the model to generate.')
      const images = []
      for (const block of invocation.attachments ?? []) {
        if (block?.type !== 'image') continue
        const path = scope.attachments?.imageHostPath?.(block.attachment)
        if (!isImagePath(path)) return { kind: 'error', text: 'An image attachment could not be read in this workspace.' }
        images.push(path)
      }
      const quote = await handler.quote(sessionId, {
        ...options, operation: 'generate', ...(images.length ? { images, prompt: undefined } : {}),
      }, invocation.signal)
      return finish(await handler.submit(sessionId, quote.quoteId, invocation.signal))
    }
    if (line.startsWith('ready ')) {
      const payload = JSON.parse(line.slice('ready '.length))
      const exec = await sessionExecution(ctx, sessionId, invocation.signal)
      const checked = await confirmWorkspaceReceipt(createTripoQuery(ctx, exec), payload)
      if (!checked) return { kind: 'error', text: 'This Tripo download is not in the conversation workspace.' }
      return finish({ ...checked, status: 'success' })
    }
    if (line.startsWith('snapshot ')) {
      const { modelPath } = JSON.parse(line.slice('snapshot '.length))
      const block = invocation.attachments?.find(item => item?.type === 'image')
      const image = block && scope.attachments?.imageHostPath?.(block.attachment)
      if (!isImagePath(image)) return { kind: 'error', text: 'Attach the snapshot image.' }
      const exec = await sessionExecution(ctx, sessionId, invocation.signal)
      const path = await saveSnapshot(createTripoQuery(ctx, exec).root, modelPath, image)
      return { kind: 'success', text: `Saved the Tripo model snapshot to \`${path}\`.\ntripo-snapshot ${JSON.stringify({ path, modelPath })}` }
    }
  } catch (error) {
    return { kind: 'error', text: error instanceof Error && error.message ? error.message : 'The Tripo command failed. No new task was submitted.' }
  }
  return { kind: 'error', text: 'Use /tripo submit, /tripo generate, /tripo ready, or /tripo snapshot.' }
}

export function parseNextStep(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !panelOperations.includes(value.operation)) return null
  const text = key => typeof value[key] === 'string' && value[key].trim() ? { [key]: value[key].trim() } : {}
  if (value.operation === 'generate') {
    if (!text('prompt').prompt) return null
    return { operation: 'generate', ...text('prompt'), ...(generationModels.includes(value.model) ? { model: value.model } : {}) }
  }
  if (!isTaskId(value.taskId) || !taskRegions.includes(value.region) || (value.profile !== undefined && !isTaskProfile(value.profile))) return null
  return { operation: value.operation, taskId: value.taskId, region: value.region, ...(value.profile ? { profile: value.profile } : {}),
    ...text('prompt'), ...text('bodyType'), ...text('preset'), ...text('format'), ...text('quality'),
    ...(Number.isInteger(value.faceLimit) ? { faceLimit: value.faceLimit } : {}) }
}

function registerNextStepCard(ctx, handler) {
  const record = (agent, proposal, phase, data) => {
    const decision = { cardId: proposal.cardId, action: nextStepAction, phase, data }
    ctx.actionCards.record(agent, decision)
    return { status: 'settled', decision }
  }
  ctx.effect(() => ctx.actionCards.register({
    action: nextStepAction,
    details: { safeParse(value) {
      const data = parseNextStep(value)
      return data ? { success: true, data } : { success: false, error: new TypeError('Invalid Tripo next step.') }
    } },
    verbs: { run: { writes: true } },
    openPhases: ['declined', 'failed'],
    statusGuidance: 'Tripo next-step cards: submitted means the user approved the price and the step is running as taskId; '
      + 'do not submit it again. unknown means submission may have succeeded. Check usage and task history, never replay it. '
      + 'declined means the user turned down the price. failed means nothing was submitted and the card can retry it.',
    async act(agent, proposal) {
      // DSH dispatches the run verb even for a settled card. Older releases
      // recorded an uncertain create as "failed" with status "unknown".
      const previous = ctx.actionCards.view?.(agent.session)?.decisions?.[proposal.cardId]
      if (previous?.phase === 'failed' && ['unknown', 'alreadyUsed'].includes(previous.data?.status)) {
        return record(agent, proposal, 'unknown', { status: 'unknown' })
      }
      if (previous && !['declined', 'failed'].includes(previous.phase)) return { status: 'settled', decision: previous }
      const step = proposal.details
      const sessionId = agent.session.id
      const signal = AbortSignal.timeout(10 * 60_000)
      let unconfirmed
      try {
        const quote = await handler.quote(sessionId, step.operation === 'generate'
          ? { operation: 'generate', prompt: step.prompt, model: step.model ?? 'tripo-p2', texture: true }
          : { operation: step.operation, sourceTaskId: step.taskId, region: step.region, ...(step.profile ? { profile: step.profile } : {}),
            prompt: step.prompt, bodyType: step.bodyType, preset: step.preset, faceLimit: step.faceLimit, format: step.format, quality: step.quality }, signal)
        // Submission asks the user to approve this price before anything is paid.
        const receipt = await handler.submit(sessionId, quote.quoteId, signal, () => {
          // Close the card after approval, before dispatch. A restart must
          // never issue a new quote for a possibly charged attempt.
          unconfirmed = record(agent, proposal, 'unknown', { status: 'unknown' })
        })
        if (receipt.status === 'queued' && receipt.taskId) {
          return record(agent, proposal, 'submitted', { taskId: receipt.taskId, region: receipt.region, ...(receipt.profile ? { profile: receipt.profile } : {}),
            operation: step.operation, credits: quote.estimatedCredits })
        }
        if (receipt.status === 'cancelled') return record(agent, proposal, 'declined', { status: receipt.status })
        if (['unavailable', 'expired'].includes(receipt.status)) return record(agent, proposal, 'failed', { status: receipt.status })
        return unconfirmed ?? record(agent, proposal, 'unknown', { status: 'unknown' })
      } catch {
        if (unconfirmed) return unconfirmed
        return record(agent, proposal, 'failed', { status: 'unavailable' })
      }
    },
  }), 'tripo: next-step card')
}

function openQuote(active, quotes, sessionId, root, key, order, signal, agent) {
  for (const [activeKey, entry] of active) {
    if (entry.expiresAt > Date.now()) continue
    entry.controller.abort()
    active.delete(activeKey)
    quotes.delete(entry.pending?.quote.quoteId)
  }
  const previous = active.get(key)
  if (previous?.order > order) throw new Error('A newer estimate superseded this Tripo request.')
  if (!previous && active.size >= maxQuotes) throw new Error('Too many active Tripo model quotes. Wait for a quote to expire.')
  previous?.controller.abort()
  quotes.delete(previous?.pending?.quote.quoteId)
  const entry = { order, key, controller: new AbortController(), expiresAt: Date.now() + preparationTimeout, root }
  active.set(key, entry)
  return { entry, preparing: { agent, signal: AbortSignal.any([signal, entry.controller.signal, AbortSignal.timeout(preparationTimeout)]) } }
}

export function registerRetextureRemote(ctx, config) {
  const active = new Map()
  const quotes = new Map()
  let sequence = 0

  const handler = {
    async quote(sessionId, input, signal) {
      const order = ++sequence
      const exec = await sessionExecution(ctx, sessionId, signal)
      const query = createTripoQuery(ctx, exec)
      const { operation = 'texture', prompt, bodyType, preset, model, texture, quality, spec, faceLimit, format, images, ...selection } = input
      if (!panelOperations.includes(operation)) throw new Error('Choose a Tripo model operation.')
      if (operation === 'texture' && (typeof prompt !== 'string' || !prompt.trim())) throw new Error('Enter a description for the new texture.')
      let source
      let account
      if (operation === 'generate') {
        if (selection.sourceTaskId !== undefined) throw new Error('Generation does not take a source task.')
        account = await workspaceRegion(ctx, query, config, selection)
      } else {
        const exact = operation !== 'texture'
        source = await findTextureSource(query, selection, { exact })
        if (!source || source.status !== 'success'
          || (exact && source.taskId.toLowerCase() !== selection.sourceTaskId.toLowerCase())) {
          throw new Error('This conversation does not have the selected successful Tripo model.')
        }
      }

      const key = operation === 'generate'
        ? JSON.stringify([sessionId, query.root, 'generate'])
        : JSON.stringify([sessionId, query.root, source.taskId, source.region, source.profile, operation])
      const { entry, preparing } = openQuote(active, quotes, sessionId, query.root, key, order, signal, exec.agent)
      const pending = await preparePaidQuote(ctx, operation === 'generate'
        ? { operation, region: account.region, profile: account.profile, prompt, model, texture, images }
        : { operation, taskId: source.taskId, region: source.region, profile: source.profile, prompt, bodyType, preset, quality, spec, faceLimit, format },
      preparing, source)
      preparing.signal.throwIfAborted()
      entry.pending = pending
      entry.expiresAt = pending.quote.expiresAt
      entry.sourceSeq = source?.seq
      quotes.set(pending.quote.quoteId, entry)
      const { taskId: sourceTaskId, operation: quotedOperation, ...quote } = pending.quote
      return { ...quote, ...(quotedOperation && quotedOperation !== 'texture' ? { operation: quotedOperation } : {}), ...(sourceTaskId ? { sourceTaskId } : {}) }
    },

    async submit(sessionId, quoteId, signal, beforeDispatch = undefined) {
      if (!isTaskId(quoteId)) throw new Error('Use the quote ID shown for this Tripo operation.')
      const exec = await sessionExecution(ctx, sessionId, signal)
      const query = createTripoQuery(ctx, exec)
      const ledger = batchLedger(query, quoteId, 'tripo-retexture-submissions-v1')
      let receipt
      let attempted = false
      try {
        const stored = await ledger.read()
        if (stored) {
          return stored.status === 'unknown' ? await recoverTextureSubmission(query, quoteId).catch(() => undefined) ?? stored : stored
        }
        const entry = quotes.get(quoteId)
        const pending = entry?.pending
        if (!pending || pending.sessionId !== sessionId || entry.root !== query.root || entry.expiresAt <= Date.now()
          || active.get(entry.key) !== entry) {
          return failure('expired', 'This Tripo quote is unavailable. Estimate the current request again.')
        }
        const used = failure('alreadyUsed', 'This quote has already been handled. Check its result before doing anything else.')
        if (pending.used) return used
        pending.used = true
        if (!await ledger.reserve()) return await ledger.read() ?? used
        await ledger.write(used)

        const approving = { agent: exec.agent, signal: AbortSignal.any([
          signal, entry.controller.signal, AbortSignal.timeout(Math.max(1, entry.expiresAt - Date.now())),
        ]) }
        const approved = await approvePaidQuote(ctx, pending, approving, workspaceApprovalId(quoteId))
        const { taskId: sourceTaskId, region, profile, operation, bodyType, preset, model, prompt, spec, faceLimit, format, quality } = pending.quote
        const source = operation === 'generate'
          ? { operation, region, ...(profile ? { profile } : {}), ...(prompt ? { prompt } : {}) }
          : { sourceTaskId, region, ...(profile ? { profile } : {}),
            ...(operation === 'rig' ? { operation, bodyType, ...(spec ? { spec } : {}) } : {}),
            ...(operation === 'retarget' ? { operation, preset } : {}),
            ...(operation === 'decimate' ? { operation, faceLimit } : {}),
            ...(operation === 'segment' ? { operation } : {}),
            ...(operation === 'convert' ? { operation, format } : {}),
            ...(quality && quality !== 'standard' ? { quality } : {}) }
        if (entry.expiresAt <= Date.now()) {
          receipt = { ...source, ...failure('expired', 'This Tripo quote has expired.') }
        } else if (entry.controller.signal.aborted) {
          receipt = { ...source, ...failure('cancelled', 'This Tripo request was replaced before submission.') }
        } else if (approved.status !== 'approved') {
          receipt = { ...source, ...approved }
        } else {
          // Record uncertainty before the first paid invocation so reopening cannot send it again.
          const unknown = { ...source, ...failure('unknown', 'Check Tripo usage and task history before submitting again.') }
          await ledger.write(unknown)
          if (entry.expiresAt <= Date.now()) {
            receipt = { ...source, ...failure('expired', 'This Tripo quote has expired.') }
          } else if (approving.signal.aborted) {
            receipt = { ...source, ...failure('cancelled', 'This Tripo request was cancelled before submission.') }
          } else {
            beforeDispatch?.()
            attempted = true
            // Replacing an estimate cannot cancel a request already dispatched to Tripo.
            approved.query.signal = signal
            const result = await dispatchPaidQuote(ctx, pending, approved)
            receipt = { ...source, ...result }
            if (result.status === 'queued') {
              if (operation !== 'generate') {
                try {
                  await recordTextureVersion(approved.query, { ...source, taskId: result.taskId, sourceSeq: entry.sourceSeq, quoteId,
                    ...(operation === 'rig' ? { rigModel: model } : {}) }, approved.account)
                } catch {
                  receipt.error = 'The task was submitted, but the model version could not be saved in this conversation.'
                }
              }
              await recordSubmittedTask(approved.query, { ...result, operation: operation ?? 'texture', ...(source.prompt ? { prompt: source.prompt } : {}) }, approved.account)
            }
          }
        }
        await ledger.write(receipt)
        if (receipt?.status === 'queued' && receipt.taskId) notifyPanelSubmission(exec.agent, operation ?? 'texture', receipt.taskId)
        return receipt
      } catch {
        if (receipt) return receipt
        return attempted ? failure('unknown', 'Check Tripo usage and task history before submitting again.')
          : failure('unavailable', 'Could not access this Tripo quote. No new task was submitted.')
      }
    },

    async versions(sessionId, input, signal) {
      return await readTextureVersions(ctx, await sessionExecution(ctx, sessionId, signal), input)
    },

    async refresh(sessionId, input, signal) {
      return await readTextureVersions(ctx, await sessionExecution(ctx, sessionId, signal), input, { refresh: true })
    },
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands', 'attachments'], scope => {
      scope.effect(() => scope.commands.register({
        name: 'tripo',
        description: 'Submit a Tripo panel quote, generate from attached images, record a finished download, or save a model snapshot.',
        input: { hint: 'submit <quoteId>', attachments: true },
        handler: invocation => runTripoCommand(ctx, scope, handler, invocation),
      }))
    })
    ctx.inject(['actionCards'], scope => registerNextStepCard(scope, handler))
  }
  const [{ service, namespace }] = textureEndpoints
  handler.typertRemote = { service: handler, serviceKey: service, namespace }
  ctx.provide(service, handler)
  ctx.typert.register({ package: textureRemotePackage, face: 'host', schemas: [], invocations: textureEndpoints })
  ctx.effect(() => () => {
    for (const entry of active.values()) entry.controller.abort()
  })
}
