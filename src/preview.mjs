/** Identify raster preview bytes, including old CLI preview.png files that contain WebP. */
export function previewMediaType(bytes) {
  if (!(bytes instanceof Uint8Array)) return undefined
  const matches = (offset, signature) => signature.every((byte, index) => bytes[offset + index] === byte)
  if (matches(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (matches(0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (matches(0, [0x52, 0x49, 0x46, 0x46]) && matches(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp'
  return undefined
}

export function isPreviewImageName(name) {
  return typeof name === 'string' && /(?:^|[\\/])preview(?:-[0-9]+)?\.(?:png|jpe?g|webp)$/i.test(name)
}

/** Keep existing preview names if correct; use the real extension for old mislabeled attachments. */
export function previewAttachmentInfo(name, bytes) {
  const type = previewMediaType(bytes)
  if (!type || !isPreviewImageName(name)) return undefined
  const extension = name.split('.').at(-1).toLowerCase()
  const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
  const correct = extension === extensions[type] || (type === 'image/jpeg' && extension === 'jpeg')
  return { name: correct ? name : name.replace(/\.[^.]+$/, `.${extensions[type]}`), type }
}
