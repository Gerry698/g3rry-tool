// Runs a candidate depth model over a set of photographs and writes its depth maps for the benchmarks to read.
// Offline comparison only: nothing here ships. Weights are expected under .models/<repo>/ (see MODELS).
//   node cli/run-model.mjs --model moge|da3|metric3d --set golden|diode-outdoor|diode-indoors [--every 3] [--limit N] [--tokens 3000] [--long 1008]
// Output: .cache/depth/<model>/<set>/<id>.f32 (8-byte header: width, height; then float32 depth, larger = farther,
// in metres where the model claims metres) and meta.json { space: 'depth', metric }.
import { writeFile, mkdir, access, readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import * as ort from 'onnxruntime-node';
import { root, site, loadSite, loadPhoto } from './site.mjs';
import { listDiode, DIODE_FX } from './diode.mjs';
import { lens } from '../core/camera.js';

const args = process.argv.slice(2), option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const model = option('model'), set = option('set', 'golden'), every = +option('every', 1), limit = +option('limit', 1e9);
const MODELS = {
  // MoGe-2 ViT-S (Microsoft, MIT): an affine-invariant point map, a validity mask and a metric scale.
  moge: { file: 'Ruicheng/moge-2-vits-normal-onnx/model.onnx', metric: true },
  // Depth Anything 3 Small (Apache-2.0): depth up to scale.
  da3: { file: 'onnx-community/depth-anything-v3-small/onnx/model.onnx', metric: false },
  // Metric3D v2 ViT-S: metric depth for a canonical camera of focal length 1000 px.
  metric3d: { file: 'onnx-community/metric3d-vit-small/onnx/model.onnx', metric: true }
};
if (!MODELS[model]) throw new Error('--model must be one of ' + Object.keys(MODELS).join(', '));
const tag = model + (option('tokens') ? '-t' + option('tokens') : '') + (option('long') ? '-l' + option('long') : '');
const out = path.join(root, '.cache/depth', tag, set);
await mkdir(out, { recursive: true });
const session = await ort.InferenceSession.create(path.join(root, '.models', MODELS[model].file));

// Photographs of the set: { id, file, fx(width, height) -> focal length in pixels }.
let items;
if (set === 'golden') {
  const data = await loadSite();
  items = Object.keys(data.scenes).map(id => ({ id, file: path.join(site, data.photos.find(p => p.id === id).source), fx: (w, h) => w / 2 / lens(data.lab.photos[id].focal, w, h).tanX }));
} else if (set === 'realbokeh') {
  // The aperture gate's f/11 frames (see cli/gate-aperture.mjs). Full-frame camera; the 4:3 frames are taken to be the
  // 3:2 frame with its sides cropped, so the focal length in pixels follows from the frame's height (24 mm).
  const plan = JSON.parse(await readFile(path.join(root, '.cache/realbokeh/plan.json'), 'utf8'));
  items = plan.map(entry => ({ id: String(entry.id), file: path.join(root, '.cache/fixtures', entry.fixture), fx: (w, h) => entry.settings.focal35 / 24 * Math.min(w, h) }));
} else items = (await listDiode(set.replace('diode-', ''))).filter((_, i) => i % every === 0).map(item => ({ id: item.id, file: item.image, fx: w => DIODE_FX * w / 1024 }));
items = items.slice(0, limit);

// The photograph resized to w x h as planar float RGB, scaled and normalised as the model wants.
async function planar(bytes, width, height, w, h, scale, mean = [0, 0, 0], std = [1, 1, 1]) {
  const data = w === width && h === height ? bytes : await sharp(Buffer.from(bytes), { raw: { width, height, channels: 3 } }).resize(w, h, { fit: 'fill', kernel: 'cubic' }).raw().toBuffer();
  const plane = new Float32Array(3 * w * h);
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) plane[c * w * h + i] = (data[i * 3 + c] * scale - mean[c]) / std[c];
  return plane;
}
const snap14 = (value, long, size) => Math.max(14, Math.round(value * long / size / 14) * 14);

async function moge(bytes, width, height, fx) {
  const feeds = { image: new ort.Tensor('float32', await planar(bytes, width, height, width, height, 1 / 255), [1, 3, height, width]), num_tokens: new ort.Tensor('int64', BigInt64Array.from([BigInt(+option('tokens', 3000))]), []) };
  const { points, mask, scale } = await session.run(feeds), P = points.data, depth = new Float32Array(width * height);
  // The point map is right up to a scale and a shift along the optical axis. With the focal length known, the shift is
  // the one that makes the points project back onto their own pixels: fx * X = u * (Z + t), fx * Y = v * (Z + t),
  // a least-squares problem linear in t (valid pixels only, on a coarse grid).
  let num = 0, den = 0;
  for (let y = 8; y < height; y += 16) for (let x = 8; x < width; x += 16) {
    const i = y * width + x;
    if (mask.data[i] < .5) continue;
    const u = x + .5 - width / 2, v = y + .5 - height / 2, X = P[i * 3], Y = P[i * 3 + 1], Z = P[i * 3 + 2];
    num += u * (fx * X - u * Z) + v * (fx * Y - v * Z); den += u * u + v * v;
  }
  const shift = den ? num / den : 0, s = scale.data[0];
  for (let i = 0; i < width * height; i++) depth[i] = mask.data[i] < .5 ? Infinity : s * Math.max(1e-6, P[i * 3 + 2] + shift);
  return { depth, width, height, note: { shift, scale: s } };
}

async function da3(bytes, width, height) {
  const long = +option('long', 1008), size = Math.max(width, height), w = snap14(width, long, size), h = snap14(height, long, size);
  const input = await planar(bytes, width, height, w, h, 1 / 255, [.485, .456, .406], [.229, .224, .225]);
  const { predicted_depth: map } = await session.run({ pixel_values: new ort.Tensor('float32', input, [1, 1, 3, h, w]) });
  const [mh, mw] = map.dims.slice(-2);
  return { depth: Float32Array.from(map.data), width: mw, height: mh };
}

async function metric3d(bytes, width, height, fx) {
  const long = +option('long', 1022), size = Math.max(width, height), w = snap14(width, long, size), h = snap14(height, long, size);
  const { predicted_depth: map } = await session.run({ pixel_values: new ort.Tensor('float32', await planar(bytes, width, height, w, h, 1), [1, 3, h, w]) });
  const [mh, mw] = map.dims.slice(-2), k = fx * w / width / 1000;
  return { depth: Float32Array.from(map.data, v => v * k), width: mw, height: mh };
}

const runners = { moge, da3, metric3d }, times = [];
for (const item of items) {
  const target = path.join(out, item.id + '.f32');
  try { await access(target); continue; } catch { /* not there yet */ }
  const { bytes, width, height } = await loadPhoto(item.file), started = performance.now();
  const result = await runners[model](bytes, width, height, item.fx(width, height));
  times.push(performance.now() - started);
  const head = Buffer.alloc(8); head.writeUInt32LE(result.width, 0); head.writeUInt32LE(result.height, 4);
  await writeFile(target, Buffer.concat([head, Buffer.from(result.depth.buffer)]));
  if (times.length <= 2) console.log(item.id, result.width + 'x' + result.height, Math.round(times.at(-1)) + ' ms', result.note ? JSON.stringify(result.note) : '');
}
await writeFile(path.join(out, 'meta.json'), JSON.stringify({ space: 'depth', metric: MODELS[model].metric, model, options: { tokens: option('tokens'), long: option('long') } }));
console.log(tag + ' on ' + set + ': ' + times.length + ' new maps' + (times.length ? ', median ' + Math.round(times.slice().sort((a, b) => a - b)[times.length >> 1]) + ' ms each' : '') + ' -> ' + path.relative(root, out));
