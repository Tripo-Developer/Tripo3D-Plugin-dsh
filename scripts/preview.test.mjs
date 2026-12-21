import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isPreviewImageName, previewAttachmentInfo, previewMediaType } from '../src/preview.mjs'

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const jpeg = Buffer.from('ffd8ffe000104a464946', 'hex')
const webp = Buffer.from('52494646100000005745425056503820', 'hex')

test('preview MIME follows PNG, JPEG and WebP signatures', () => {
  assert.equal(previewMediaType(png), 'image/png')
  assert.equal(previewMediaType(jpeg), 'image/jpeg')
  assert.equal(previewMediaType(webp), 'image/webp')
  assert.equal(new Blob([webp], { type: previewMediaType(webp) }).type, 'image/webp')
})

test('unknown, truncated and non-image data cannot become a preview blob', () => {
  for (const data of [null, new Uint8Array(), png.subarray(0, 7), jpeg.subarray(0, 2), webp.subarray(0, 11),
    Buffer.from('glTF'), Buffer.from('RIFF0000WAVE'), Buffer.from('<svg />'), Buffer.from('ordinary text')]) {
    assert.equal(previewMediaType(data), undefined)
    assert.equal(previewAttachmentInfo('preview.png', data), undefined)
  }
})

test('generation from an old WebP-in-PNG preview sends a correctly named WebP image', () => {
  assert.deepEqual(previewAttachmentInfo('preview.png', webp), { name: 'preview.webp', type: 'image/webp' })
  assert.deepEqual(previewAttachmentInfo('preview-2.PNG', jpeg), { name: 'preview-2.jpg', type: 'image/jpeg' })
})

test('correct preview names and unrelated image attachment handling are preserved', () => {
  assert.deepEqual(previewAttachmentInfo('preview.png', png), { name: 'preview.png', type: 'image/png' })
  assert.deepEqual(previewAttachmentInfo('preview-3.webp', webp), { name: 'preview-3.webp', type: 'image/webp' })
  assert.deepEqual(previewAttachmentInfo('preview.jpeg', jpeg), { name: 'preview.jpeg', type: 'image/jpeg' })
  assert.deepEqual(previewAttachmentInfo('preview.jpg', jpeg), { name: 'preview.jpg', type: 'image/jpeg' })
  assert.equal(isPreviewImageName('workspace/tripo-task-example/preview.png'), true)
  assert.equal(isPreviewImageName('workspace\\tripo-task-example\\preview-2.webp'), true)
  for (const name of ['front.png', 'my-preview.webp', 'preview.svg', 'preview.jpg.txt']) {
    assert.equal(isPreviewImageName(name), false)
    assert.equal(previewAttachmentInfo(name, jpeg), undefined)
  }
})
