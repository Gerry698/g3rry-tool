// Opening a photograph: its bytes (for metadata), a decoded bitmap turned upright, and a working copy about a thousand
// pixels on the long side for the depth network and the fits. Everything stays in this tab's memory.
import { readMetadata, embeddedPreview } from '../core/exif.js';

export const WORK = 1024, KEEP = 4096;
let counter = 0;

// A raw file's embedded JPEG preview, turned upright by the raw file's own orientation (the preview is stored as the
// sensor saw it).
async function previewBitmap(buffer, preview, orientation = 1) {
  const source = await createImageBitmap(new Blob([buffer.slice(preview.offset, preview.offset + preview.length)], { type: 'image/jpeg' }), { imageOrientation: 'none' });
  if (!(orientation > 1 && orientation <= 8)) return source;
  const { width: w, height: h } = source, side = orientation >= 5;
  const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(side ? h : w, side ? w : h) : Object.assign(document.createElement('canvas'), { width: side ? h : w, height: side ? w : h });
  const ctx = canvas.getContext('2d');
  ctx.transform(...{ 2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h], 5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w] }[orientation]);
  ctx.drawImage(source, 0, 0);
  source.close();
  return createImageBitmap(canvas);
}

export async function openPhoto(file) {
  const buffer = await file.arrayBuffer();
  const meta = readMetadata(buffer);
  let bitmap, preview = null;
  try { bitmap = await createImageBitmap(new Blob([buffer], { type: file.type }), { imageOrientation: 'from-image' }); }
  catch {
    // A camera raw file: the browser cannot decode it, but the camera stored a JPEG preview inside.
    const found = embeddedPreview(buffer);
    if (found) try { bitmap = await previewBitmap(buffer, found, meta.exif && meta.exif.orientation); preview = { from: found.from, width: bitmap.width, height: bitmap.height }; } catch { bitmap = null; }
    if (!bitmap) { const error = new Error('decode'); error.meta = meta; throw error; }
  }
  const { width, height } = bitmap, k = Math.min(1, WORK / Math.max(width, height));
  // Nothing draws the picture larger than KEEP on its long side (the viewer fits the screen; the blur renderer's texture
  // is at most 4096), so a larger photograph is kept at that size: a 48-megapixel iPhone photograph is 190 MB decoded,
  // 50 MB at 4096, and iOS closes a page that holds too much. `width` and `height` stay the original's.
  if (Math.max(width, height) > KEEP) {
    const s = KEEP / Math.max(width, height), sw = Math.round(width * s), sh = Math.round(height * s);
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(sw, sh) : Object.assign(document.createElement('canvas'), { width: sw, height: sh });
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, sw, sh);
    bitmap.close();
    bitmap = await createImageBitmap(canvas);
  }
  const w = Math.max(1, Math.round(width * k)), h = Math.max(1, Math.round(height * k));
  const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  return { key: 'photo-' + (++counter), file, name: file.name || 'photo', type: file.type, buffer, meta, bitmap, width, height, preview, work: { width: w, height: h, rgba: ctx.getImageData(0, 0, w, h).data } };
}

// Only the metadata of a file: for batches where the pixels are never needed.
export async function openMetadata(file) {
  const buffer = await file.arrayBuffer();
  return { file, name: file.name || 'photo', buffer, meta: readMetadata(buffer) };
}

// The bitmap re-encoded from pixels alone, for formats whose container cannot be cleaned in place.
// The kept bitmap can be smaller than the photograph (KEEP): the original is decoded again for this, at full size.
export async function reencode(photo, type = 'image/jpeg', quality = .92) {
  const smaller = !photo.preview && photo.bitmap.width < photo.width;
  const source = smaller ? await createImageBitmap(new Blob([photo.buffer], { type: photo.type }), { imageOrientation: 'from-image' }) : photo.bitmap;
  const canvas = Object.assign(document.createElement('canvas'), { width: photo.width, height: photo.height });
  canvas.getContext('2d').drawImage(source, 0, 0, photo.width, photo.height);
  if (smaller) source.close();
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}
