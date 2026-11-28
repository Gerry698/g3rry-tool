// Opening a photograph: its bytes (for metadata), a decoded bitmap turned upright, and a working copy about a thousand
// pixels on the long side for the depth network and the fits. Everything stays in this tab's memory.
import { readMetadata } from '../core/exif.js';

export const WORK = 1024;
let counter = 0;

export async function openPhoto(file) {
  const buffer = await file.arrayBuffer();
  const meta = readMetadata(buffer);
  let bitmap;
  try { bitmap = await createImageBitmap(new Blob([buffer], { type: file.type }), { imageOrientation: 'from-image' }); }
  catch { const error = new Error('decode'); error.meta = meta; throw error; }
  const { width, height } = bitmap, k = Math.min(1, WORK / Math.max(width, height));
  const w = Math.max(1, Math.round(width * k)), h = Math.max(1, Math.round(height * k));
  const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  return { key: 'photo-' + (++counter), file, name: file.name || 'photo', type: file.type, buffer, meta, bitmap, width, height, work: { width: w, height: h, rgba: ctx.getImageData(0, 0, w, h).data } };
}

// Only the metadata of a file: for batches where the pixels are never needed.
export async function openMetadata(file) {
  const buffer = await file.arrayBuffer();
  return { file, name: file.name || 'photo', buffer, meta: readMetadata(buffer) };
}

// The bitmap re-encoded from pixels alone, for formats whose container cannot be cleaned in place.
export async function reencode(photo, type = 'image/jpeg', quality = .92) {
  const canvas = Object.assign(document.createElement('canvas'), { width: photo.width, height: photo.height });
  canvas.getContext('2d').drawImage(photo.bitmap, 0, 0);
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}
