// The DIODE validation set as independent ground truth for the measuring tool: photographs with dense laser depth
// (outdoor scans reach 350 m), one fixed camera. https://diode-dataset.org (MIT licence). Not part of this repository:
// the archive is unpacked under .cache/diode/val (see README, "Benchmark").
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { root, loadPhoto } from './site.mjs';

// The camera is the same for every image: fx = fy = 886.81 px on frames of 1024 x 768 px. As a 35 mm-equivalent focal
// length (by the diagonal, see core/camera.js) that is 29.98 mm.
export const DIODE_FX = 886.81;
export const DIODE_FOCAL35 = DIODE_FX / Math.hypot(1024, 768) * Math.hypot(36, 24);
export const diodeRoot = path.resolve(process.env.DIODE || path.join(root, '.cache/diode/val'));

// A NumPy .npy file with a little-endian float or byte array, as a Float32Array (shape ignored beyond its length).
export function npy(buffer) {
  if (buffer.toString('latin1', 0, 6) !== '\x93NUMPY') throw new Error('not an .npy file');
  const major = buffer[6], headerLength = major >= 2 ? buffer.readUInt32LE(8) : buffer.readUInt16LE(8), start = (major >= 2 ? 12 : 10) + headerLength;
  const header = buffer.toString('latin1', major >= 2 ? 12 : 10, start), descr = (header.match(/'descr':\s*'([^']+)'/) || [])[1];
  if (/'fortran_order':\s*True/.test(header)) throw new Error('Fortran-ordered .npy is not handled');
  const bytes = buffer.subarray(start), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (descr === '<f4') return Float32Array.from({ length: bytes.byteLength / 4 }, (_, i) => view.getFloat32(i * 4, true));
  if (descr === '<f8') return Float32Array.from({ length: bytes.byteLength / 8 }, (_, i) => view.getFloat64(i * 8, true));
  if (descr === '|u1' || descr === '|b1') return Float32Array.from(bytes);
  throw new Error('unhandled .npy dtype ' + descr);
}

// Every image of one kind ('outdoor' or 'indoors'), sorted, as { id, image, depth, mask }.
export async function listDiode(kind = 'outdoor') {
  const items = [], base = path.join(diodeRoot, kind);
  for (const scene of (await readdir(base)).sort()) for (const scan of (await readdir(path.join(base, scene))).sort()) {
    const dir = path.join(base, scene, scan);
    for (const file of (await readdir(dir)).sort()) if (file.endsWith('.png')) {
      const stem = file.slice(0, -4);
      items.push({ id: stem, image: path.join(dir, file), depth: path.join(dir, stem + '_depth.npy'), mask: path.join(dir, stem + '_depth_mask.npy') });
    }
  }
  return items;
}

// One image at the working resolution with its laser depth (metres along the optical axis; 0 where there is none).
export async function loadDiode(item) {
  const photo = await loadPhoto(item.image), depth = npy(await readFile(item.depth)), mask = npy(await readFile(item.mask));
  if (depth.length !== photo.width * photo.height) throw new Error('depth and photograph differ in size: ' + item.id);
  for (let i = 0; i < depth.length; i++) if (!(mask[i] > 0) || !(depth[i] > 0)) depth[i] = 0;
  return { ...photo, truth: depth };
}
