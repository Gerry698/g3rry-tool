// The Node shell around the core: files, the image library, the network, gzip.
// The golden set (photographs, scene models, stored depth) lives in a checkout of the g3rry.com repository, which this
// project only ever reads. By default it is looked for next to this repository (../g3rry.com); set G3RRY_SITE otherwise.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { lens } from '../core/camera.js';
import { resample, fitScene } from '../core/fit.js';
import { namedAnchors, groundAnchors, inRegion } from '../core/scene.js';
import { decodeCloud, lidarAnchors } from '../core/lidar.js';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const site = path.resolve(process.env.G3RRY_SITE || path.join(root, '../g3rry.com'));
export const MODEL = 'onnx-community/depth-anything-v2-small';
// Working resolution of a stored map (long side), and the network's input (long side, a multiple of its 14 px patches).
export const WORK = 1024, NET_LONG = 1022;

const json = async file => JSON.parse(await readFile(path.join(site, file), 'utf8'));
export async function loadSite() {
  const [lab, photos, scenes, frames] = await Promise.all([json('content/phantom.json'), json('content/photos.json'), json('content/phantom/scenes.json'), json('content/phantom/atlas/frames.json')]);
  return { lab, photos, scenes, frames };
}

// A photograph at the working resolution: bytes for the network, floats for the fit.
export async function loadPhoto(file, work = WORK) {
  const { data, info } = await sharp(file).rotate().removeAlpha().resize({ width: work, height: work, fit: 'inside' }).raw().toBuffer({ resolveWithObject: true });
  return { bytes: data, rgb: Float32Array.from(data, v => v / 255), width: info.width, height: info.height };
}

// Relative inverse depth from Depth Anything V2 Small. Runs are cached by image content, precision and input size, so
// repeated golden runs and model comparisons do not pay for the network again.
const estimators = new Map();
export async function network(bytes, width, height, { dtype = 'fp32', netLong = NET_LONG, cache = true } = {}) {
  const key = createHash('sha1').update(bytes).update([width, height, dtype, netLong].join(' ')).digest('hex');
  const file = path.join(root, '.cache/net', key + '.bin');
  if (cache) {
    try {
      const raw = await readFile(file), netW = raw.readUInt32LE(0), netH = raw.readUInt32LE(4);
      return { net: new Float32Array(raw.buffer, raw.byteOffset + 8, netW * netH).slice(), netW, netH, ms: 0, cached: true };
    } catch { /* not cached yet */ }
  }
  if (!estimators.has(dtype)) {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.cacheDir = path.join(root, '.models');
    env.allowRemoteModels = false;
    estimators.set(dtype, await pipeline('depth-estimation', MODEL, { dtype }));
  }
  const { RawImage } = await import('@huggingface/transformers');
  const estimator = estimators.get(dtype), processor = estimator.processor.image_processor;
  const fit = netLong / Math.max(width, height), snap = value => Math.max(14, Math.round(value * fit / 14) * 14);
  processor.size = { width: snap(width), height: snap(height) };
  processor.keep_aspect_ratio = false;
  const started = performance.now();
  const { predicted_depth: tensor } = await estimator(new RawImage(new Uint8ClampedArray(bytes), width, height, 3));
  const ms = performance.now() - started, [netH, netW] = tensor.dims.slice(-2), net = Float32Array.from(tensor.data);
  if (cache) {
    await mkdir(path.dirname(file), { recursive: true });
    const head = Buffer.alloc(8);
    head.writeUInt32LE(netW, 0); head.writeUInt32LE(netH, 4);
    await writeFile(file, Buffer.concat([head, Buffer.from(net.buffer)]));
  }
  return { net, netW, netH, ms, cached: false };
}

const clouds = new Map();
async function cloud(name) {
  if (!clouds.has(name)) clouds.set(name, decodeCloud(gunzipSync(await readFile(path.join(site, 'content/phantom/atlas', name + '.bin')))));
  return clouds.get(name);
}
// The survey as seen from a solved atlas station, limited to the scene's region.
export async function surveyAnchors(data, scene, camera, width, height) {
  if (!scene.lidar) return [];
  const stop = data.lab.atlas.stops.find(item => item.id === scene.lidar);
  return inRegion(lidarAnchors(await cloud(stop.cloud), data.frames.stops[scene.lidar], camera, width, height), scene.lidarRegion, width, height);
}

// One photograph of the golden set, through the whole pipeline as the site's own tool runs it.
export async function develop(data, id, { dtype = 'fp32', netLong = NET_LONG } = {}) {
  const scene = data.scenes[id], meta = data.lab.photos[id], photo = data.photos.find(item => item.id === id);
  if (!scene || !meta || !photo) throw new Error('Needs a scene model, lab metadata and a manifest entry: ' + id);
  const { bytes, rgb, width, height } = await loadPhoto(path.join(site, photo.source));
  const { net, netW, netH, ms } = await network(bytes, width, height, { dtype, netLong });
  const D = resample(net, netW, netH, width, height);
  const camera = lens(meta.focal, width, height), named = namedAnchors(scene, width, height);
  const anchors = named.concat(await surveyAnchors(data, scene, camera, width, height));
  const far = scene.far || 2000;
  const fit = fitScene({ D, rgb, width, height, anchors, ground: groundAnchors(scene, camera, width, height), far });
  return { id, scene, meta, width, height, rgb, D, far, named: named.length, camera, netMs: ms, ...fit };
}
