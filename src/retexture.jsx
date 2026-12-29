import { useEffect, useRef, useState } from 'react'
import { Button, Checkbox, IconUploadOutlineRegular, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { convertFormats, generationModels, retargetPresets, rigBodyTypes, rigSpecs, textureQualities } from '../plugin/workspace.js'
import { MenuSelect } from './select.jsx'

export function motionLabel(preset, t) {
  return t(`motion_${preset.split(':').at(-1)}`)
}

function NoChatHistory() { return null }

export function FullscreenApproval({ sessionId, questionIds, useSessionStatus, renderFactorySlot, t }) {
  const pending = useSessionStatus(state => state.get(sessionId)?.pendingInteraction)
  const matches = pending?.kind === 'question' && pending.sessionId === sessionId
    && pending.questions?.length === 1 && questionIds.includes(pending.questions[0].id)

  if (!matches) return null
  // DSH owns the request. Keep its controls available if its answer channel is still opening.
  return <Modal open headless title={t('textureReview')} className="tripo-dsh-approval" onClose={() => void pending.dismiss().catch(() => {})}>
    {renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false },
      { slots: { views: NoChatHistory } })}
  </Modal>
}

export async function encodeImage(file) {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return { type: 'image', mediaType: file.type || 'image/png', data: btoa(binary), name: file.name }
}

function commandReceipt(reply) {
  const text = reply?.value?.result?.text ?? ''
  const line = text.split('\n').find(item => item.startsWith('tripo-asset '))
  if (!line) return null
  return JSON.parse(line.slice('tripo-asset '.length))
}

const imageTypes = ['image/png', 'image/jpeg', 'image/webp']

function ImageList({ files, t, onClear }) {
  const [urls, setUrls] = useState([])
  useEffect(() => {
    const next = files.map(file => URL.createObjectURL(file))
    setUrls(next)
    return () => next.forEach(url => URL.revokeObjectURL(url))
  }, [files])
  if (!files.length) return null
  return <div className="tripo-dsh-images">
    {urls.map((url, index) => <img key={url} src={url} alt={files[index]?.name ?? ''} />)}
    <Button type="button" variant="ghost" size="sm" onClick={onClear}>{t('clearImages')}</Button>
  </div>
}

export function ModelOperationForm({ api, submitQuote, commands, sessionId, source, operation = 'texture', onSubmitted, incoming, onIncoming, t }) {
  const rig = operation === 'rig'
  const motion = operation === 'retarget'
  const generate = operation === 'generate'
  const labelPrefix = motion ? 'motion' : operation === 'texture' ? 'texture' : operation
  const [value, setValue] = useState('')
  const [model, setModel] = useState('tripo-p2')
  const [textured, setTextured] = useState(true)
  const [quality, setQuality] = useState('standard')
  const [spec, setSpec] = useState('')
  const [faceLimit, setFaceLimit] = useState('5000')
  const [format, setFormat] = useState('FBX')
  const [files, setFiles] = useState([])
  const [quote, setQuote] = useState(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState(null)
  const [submittedId, setSubmittedId] = useState('')
  const request = useRef(null)
  const fileInput = useRef(null)
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    if (!quote) return
    const timer = setTimeout(() => { setQuote(null); setNotice('submit_expired') }, Math.max(0, quote.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [quote])

  function resetQuote() {
    setQuote(null)
    setNotice(null)
  }

  const [dragging, setDragging] = useState(false)
  const acceptsImages = generate && Boolean(commands) && !busy
  function addImages(list) {
    const images = [...list].filter(file => imageTypes.includes(file.type))
    if (!images.length) return false
    setFiles(current => [...current, ...images].slice(0, 4))
    setValue('')
    resetQuote()
    return true
  }
  useEffect(() => {
    if (!incoming || !generate || !commands) return
    setFiles(incoming.files.filter(file => imageTypes.includes(file.type)).slice(0, 4))
    setValue('')
    resetQuote()
    onIncoming?.()
  }, [incoming?.id])

  const ready = operation === 'segment' || operation === 'convert'
    || (operation === 'decimate' && Number.isInteger(Number(faceLimit)) && Number(faceLimit) >= 500)
    || (generate && files.length > 0)
    || Boolean(value.trim())

  function quoteInput() {
    if (generate) return { operation, prompt: value.trim(), model, texture: textured }
    const base = { sourceTaskId: source.taskId, region: source.region,
      ...(source.profile ? { profile: source.profile } : {}), ...(source.seq !== undefined ? { sourceSeq: source.seq } : {}) }
    if (operation === 'texture') return { ...base, prompt: value.trim(), ...(quality !== 'standard' ? { quality } : {}) }
    if (rig) return { ...base, operation, bodyType: value, ...(spec ? { spec } : {}) }
    if (motion) return { ...base, operation, preset: value }
    if (operation === 'decimate') return { ...base, operation, faceLimit: Number(faceLimit) }
    if (operation === 'segment') return { ...base, operation }
    return { ...base, operation, format }
  }

  function acceptQuote(quoted) {
    const quotedOperation = quoted.operation ?? 'texture'
    if (quotedOperation !== operation) return false
    if (generate) return quoted.prompt === value.trim()
    if (!source || quoted.sourceTaskId?.toLowerCase() !== source.taskId.toLowerCase() || quoted.region !== source.region) return false
    if (source.profile && quoted.profile !== source.profile) return false
    if (rig && (quoted.bodyType !== value || (spec && quoted.spec !== spec))) return false
    if (motion && quoted.preset !== value) return false
    if (operation === 'decimate' && quoted.faceLimit !== Number(faceLimit)) return false
    if (operation === 'convert' && quoted.format !== format) return false
    if (operation === 'texture' && quality !== 'standard' && quoted.quality !== quality) return false
    return true
  }

  async function run(submit) {
    if (request.current || !ready || (submit && !quote && !(generate && files.length))) return
    const controller = new AbortController()
    request.current = controller
    setBusy(submit ? 'submit' : 'estimate')
    setNotice(null)
    try {
      let reply
      if (generate && files.length) {
        if (!commands) throw new Error('Tripo image upload is unavailable')
        const attachments = []
        for (const file of files.slice(0, 4)) attachments.push(await encodeImage(file))
        reply = await commands.execute(sessionId, `/tripo generate ${JSON.stringify({ model, texture: textured })}`, attachments)
        if (controller.signal.aborted) return
        if (!reply?.ok) throw new Error('Tripo request unavailable')
        const result = commandReceipt(reply)
        if (result?.status === 'queued' && result.taskId) {
          setSubmittedId(result.taskId)
          setNotice('generateSubmitted')
          onSubmitted(result.taskId, result)
        } else setNotice('submit_unknown')
        return
      }
      reply = submit
        ? await submitQuote(quote.quoteId, controller.signal)
        : await api.quote(sessionId, quoteInput(), controller.signal)
      if (controller.signal.aborted) return
      if (!reply.ok) throw new Error('Tripo request unavailable')
      if (!submit) {
        if (!acceptQuote(reply.value)) throw new Error('Unexpected Tripo workspace quote')
        setQuote(reply.value)
      } else {
        setQuote(null)
        const result = reply.value
        if (result.status === 'queued' && result.taskId) {
          setSubmittedId(result.taskId)
          setNotice(result.error ? 'textureVersionUnsaved' : `${labelPrefix}Submitted`)
          if (!result.error) onSubmitted(result.taskId, result)
        } else {
          const known = ['cancelled', 'alreadyUsed', 'expired', 'unavailable']
          setNotice(known.includes(result.status) ? `submit_${result.status}` : 'submit_unknown')
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        setQuote(null)
        setNotice(submit || (generate && files.length) ? 'submit_unknown' : `${labelPrefix}QuoteFailed`)
      }
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy('')
    }
  }

  return <form className="tripo-dsh-texture" data-dragging={dragging || undefined}
    onSubmit={event => { event.preventDefault(); void run(Boolean(quote) || (generate && files.length > 0)) }}
    onDragEnter={event => { if (acceptsImages && event.dataTransfer.types.includes('Files')) event.stopPropagation() }}
    onDragOver={event => {
      if (!acceptsImages || !event.dataTransfer.types.includes('Files')) return
      // The chat composer attaches files dropped anywhere in the document.
      event.preventDefault()
      event.stopPropagation()
      setDragging(true)
    }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false) }}
    onDrop={event => {
      setDragging(false)
      if (!acceptsImages) return
      event.preventDefault()
      event.stopPropagation()
      addImages(event.dataTransfer.files)
    }}
    onPaste={event => { if (acceptsImages && addImages(event.clipboardData.files)) event.preventDefault() }}>
    {generate ? <>
      <h3>{t('stage_generate')}</h3>
      <label>{t('generatePrompt')}
        <textarea value={value} maxLength={1000} rows={3} disabled={Boolean(busy) || files.length > 0} onChange={event => { setValue(event.target.value); resetQuote() }} />
      </label>
      <div className="tripo-dsh-model-options">
        <label>{t('generateModel')}
          <MenuSelect label={t('generateModel')} size="md" className="tripo-dsh-wide" value={model} disabled={Boolean(busy)}
            options={generationModels.map(item => ({ id: item, label: item }))} onChange={next => { setModel(next); resetQuote() }} />
        </label>
        <Checkbox checked={textured} disabled={Boolean(busy)} label={t('generateTexture')} onChange={next => { setTextured(next); resetQuote() }} />
      </div>
      <div className="tripo-dsh-references">
        <label>{t('imageFiles')}
          <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden disabled={Boolean(busy) || !commands}
            onChange={event => { addImages(event.target.files); event.target.value = '' }} />
          <Button variant="outline" size="sm" icon={<IconUploadOutlineRegular />} disabled={Boolean(busy) || !commands}
            onClick={() => fileInput.current?.click()}>{t('chooseImages')}</Button>
        </label>
        <ImageList files={files} t={t} onClear={() => { setFiles([]); resetQuote() }} />
        <p>{t(commands ? 'imageDropHint' : 'imageNeedsChat')}</p>
      </div>
    </> : rig || motion ? <label>{t(rig ? 'rigBodyType' : 'motionPreset')}
      <MenuSelect label={t(rig ? 'rigBodyType' : 'motionPreset')} size="md" className="tripo-dsh-wide" value={value} disabled={Boolean(busy)}
        placeholder={t(rig ? 'rigChooseBodyType' : 'motionChoose')} onChange={next => { setValue(next); resetQuote() }}
        options={rig ? rigBodyTypes.map(type => ({ id: type, label: t(`rigBody_${type}`) }))
          : retargetPresets[source.bodyType].map(preset => ({ id: preset, label: motionLabel(preset, t) }))} />
      {rig && value === 'biped' && <MenuSelect label={t('rigSpec')} size="md" className="tripo-dsh-wide" value={spec} disabled={Boolean(busy)}
        options={[{ id: '', label: t('rigSpecDefault') }, ...rigSpecs.map(item => ({ id: item, label: item }))]}
        onChange={next => { setSpec(next); resetQuote() }} />}
    </label> : operation === 'texture' ? <>
      <h3>{t('retexture')}</h3>
      <label>{t('textureMaterial')}
        <textarea value={value} maxLength={1000} rows={3} disabled={Boolean(busy)} onChange={event => { setValue(event.target.value); resetQuote() }} />
      </label>
      <label>{t('textureQuality')}
        <MenuSelect label={t('textureQuality')} size="md" className="tripo-dsh-wide" value={quality} disabled={Boolean(busy)}
          options={textureQualities.map(item => ({ id: item, label: t(`quality_${item}`) }))} onChange={next => { setQuality(next); resetQuote() }} />
      </label>
    </> : operation === 'decimate' ? <label>{t('faceLimit')}
      <Input value={faceLimit} inputMode="numeric" disabled={Boolean(busy)} onChange={event => { setFaceLimit(event.target.value); resetQuote() }} />
    </label> : operation === 'convert' ? <label>{t('exportFormat')}
      <MenuSelect label={t('exportFormat')} size="md" className="tripo-dsh-wide" value={format} disabled={Boolean(busy)}
        options={convertFormats.map(item => ({ id: item, label: item }))} onChange={next => { setFormat(next); resetQuote() }} />
    </label> : <h3>{t('stage_segment')}</h3>}
    {quote && <p className="tripo-dsh-price" role="status">
      <strong>{t('textureCost', { credits: quote.estimatedCredits })}</strong>
      <small>{t(generate ? 'generateAccount' : `${labelPrefix}Account`, { region: quote.region, profile: quote.profile || t('defaultProfile'),
        quality: t(`quality_${quote.quality || 'standard'}`),
        ...(motion ? { motion: motionLabel(quote.preset, t) } : {}),
        ...(rig ? { bodyType: t(`rigBody_${quote.bodyType}`) } : {}) })}</small>
      {quote.sourceTaskId && <small>{t('textureSource', { id: quote.sourceTaskId })}</small>}
    </p>}
    <Button type="submit" variant="primary" disabled={Boolean(busy) || !ready}>{t(busy === 'submit' ? 'textureAwaiting'
      : busy === 'estimate' ? 'textureEstimating' : quote || (generate && files.length) ? 'textureReview' : 'textureEstimate')}</Button>
    {notice && <p role="status">{t(notice, { id: submittedId })}</p>}
  </form>
}

// Only recorded versions can start automatic readback and GLB delivery.
export function useTextureVersions(api, sessionId, task, revision, targetId) {
  const [state, setState] = useState({ versions: [] })
  const sourceTaskId = task.taskId
  const { region, profile } = task
  const seq = useRef(task.seq)
  seq.current = task.seq
  useEffect(() => {
    if (!api) return
    const controller = new AbortController()
    const { signal } = controller
    const address = { sourceTaskId, region, ...(profile ? { profile } : {}),
      ...(seq.current !== undefined ? { sourceSeq: seq.current } : {}) }
    let timer
    let attempts = 0
    let nextTarget
    const refresh = async (initial = false) => {
      try {
        const input = !initial && nextTarget ? { ...address, targetTaskId: nextTarget } : address
        const reply = await (initial ? api.versions(sessionId, input, signal) : api.refresh(sessionId, input, signal))
        if (signal.aborted) return
        if (!reply.ok) throw new Error('Version lookup unavailable')
        const result = reply.value
        setState(result)
        const selected = result.versions.find(v => v.taskId === (targetId || sourceTaskId))
        if (targetId && !selected) {
          if (attempts++ < 3) timer = setTimeout(() => void refresh(true), 1500)
          else setState({ ...result, readFailed: true })
          return
        }
        const child = selected ?? result.versions.at(-1)
        const waiting = (item, needsFile) => item && !item.errorCode && (['queued', 'running', 'unknown'].includes(item.status) || (item.status === 'success' && needsFile))
        if (!child) {
          // shortcut: 80 polls at 4.5s, raise if a generation routinely outlasts six minutes
          if (waiting(result.source, !result.source?.modelPath && !result.source?.exportPath) && attempts++ < 80) {
            timer = setTimeout(() => void refresh(), initial ? 0 : 4500)
          }
          return
        }
        const missingSource = child.operation !== 'retarget' && result.source && !result.source.modelPath && !result.source.exportPath
        nextTarget = missingSource ? result.source.taskId : child.taskId
        if (!initial && (missingSource ? result.source : child).errorCode) return
        const pending = ['queued', 'running', 'unknown'].includes(child.status)
        if (missingSource || pending || child.status === 'success' && !child.modelPath && !child.exportPath) {
          if (attempts++ < 80) timer = setTimeout(() => void refresh(), initial ? 0 : 4500)
        }
      } catch {
        if (!signal.aborted) setState(previous => ({ ...previous, readFailed: true }))
      }
    }
    void refresh(true)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [api, sessionId, sourceTaskId, region, profile, revision, targetId])
  return state
}
