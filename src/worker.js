// The heavy work, off the main thread: the depth network (WebGPU when the browser has it, WebAssembly otherwise) and
// the fits from core/. The photograph arrives as pixels from the page and never goes anywhere else: this worker makes
// requests only for the runtime and the model, both on this site's own origin.
import config from './config.js';
import { resample, snapEdges } from '../core/fit.js';
import { measure } from '../core/measure.js';
import { lens } from '../core/camera.js';
import { mapRange, findZero } from '../core/zero.js';

let estimator = null, RawImage = null, engine = null, loading = null;
const photos = new Map();
const post = (message, transfer) => self.postMessage(message, transfer || []);

// A large file with progress, kept in Cache Storage so a second visit (or a visit without a connection) does not fetch it.
async function fetchCached(url, onProgress) {
  let cache = null;
  try { cache = await caches.open('runtime-' + config.vendor); } catch { /* private mode or no Cache Storage */ }
  const hit = cache && await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const response = await fetch(url);
  if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + url);
  const total = +response.headers.get('content-length') || 0, reader = response.body.getReader(), chunks = [];
  let loaded = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); loaded += value.length; onProgress?.(loaded, total); }
  const blob = new Blob(chunks, { type: 'application/wasm' });
  if (cache) try { await cache.put(url, new Response(blob, { headers: { 'content-type': 'application/wasm', 'content-length': String(blob.size) } })); } catch { /* quota */ }
  return blob.arrayBuffer();
}

async function webgpu() {
  try {
    if (!navigator.gpu) return null;
    const adapter = await navigator.gpu.requestAdapter();
    return adapter ? { f16: adapter.features.has('shader-f16') } : null;
  } catch { return null; }
}

// `want` is a diagnostic override from the page's address (?device=wasm&dtype=fp16), for comparing engines.
async function load(want = {}) {
  const gpu = want.device === 'wasm' ? null : await webgpu(), weights = config.weights;
  // What to try, best first. On the GPU, half-precision weights need the shader-f16 feature; without it, or without
  // WebGPU, the same weights run in WebAssembly on the processor (measured: about 1.8 s at 518 px, against 0.1 s on a GPU).
  const plans = [];
  if (gpu && gpu.f16 && weights.fp16) plans.push({ device: 'webgpu', dtype: 'fp16' });
  plans.push({ device: 'wasm', dtype: weights.fp16 ? 'fp16' : 'q8' });
  if (want.dtype && weights[want.dtype]) for (const plan of plans) plan.dtype = want.dtype;
  const flavour = plans[0].device === 'webgpu' ? '.asyncify' : '', wasmUrl = config.vendor + 'ort-wasm-simd-threaded' + flavour + '.wasm';
  const sizes = { runtime: config.wasmBytes[flavour || 'plain'], model: weights[plans[0].dtype].bytes };
  const progress = { runtime: 0, model: 0 }, report = () => post({ type: 'progress', loaded: progress.runtime + progress.model, total: sizes.runtime + sizes.model });
  const [T, wasmBinary] = await Promise.all([import(config.vendor + 'transformers.min.js'), fetchCached(wasmUrl, loaded => { progress.runtime = loaded; report(); })]);
  progress.runtime = sizes.runtime; report();
  const { env, pipeline } = T;
  RawImage = T.RawImage;
  env.allowRemoteModels = false; env.allowLocalModels = true; env.localModelPath = config.modelPath;
  env.useWasmCache = false;
  const wasm = env.backends.onnx.wasm;
  wasm.wasmPaths = { mjs: config.vendor + 'ort-wasm-simd-threaded' + flavour + '.mjs', wasm: wasmUrl };
  wasm.wasmBinary = wasmBinary; wasm.numThreads = 1; wasm.proxy = false;
  let failure = null;
  for (const plan of plans) {
    try {
      sizes.model = weights[plan.dtype].bytes;
      estimator = await pipeline('depth-estimation', config.modelId, { ...plan, progress_callback: event => {
        if (event.status === 'progress' && /\.onnx$/.test(event.file || '')) { progress.model = event.loaded || 0; report(); }
      } });
      estimator.processor.image_processor.keep_aspect_ratio = false;
      // One tiny run proves the session really works on this device before a photograph depends on it.
      estimator.processor.image_processor.size = { width: 56, height: 56 };
      const { predicted_depth: probe } = await estimator(new RawImage(new Uint8ClampedArray(56 * 56 * 3).fill(128), 56, 56, 3));
      if (!Number.isFinite(probe.data[0])) throw new Error('The network returned no numbers.');
      engine = plan;
      progress.model = sizes.model; report();
      return plan;
    } catch (error) {
      failure = error; estimator = null;
      post({ type: 'note', text: plan.device + ' ' + plan.dtype + ' failed: ' + String(error && error.message || error).slice(0, 300) });
    }
  }
  throw failure || new Error('No way to run the network on this device.');
}

async function depth({ key, width, height, rgba, netLong, want }) {
  if (!loading) loading = load(want);
  await loading;
  const n = width * height, rgbBytes = new Uint8ClampedArray(n * 3), rgb = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) { const v = rgba[i * 4 + c]; rgbBytes[i * 3 + c] = v; rgb[i * 3 + c] = v / 255; }
  // The network's input: a multiple of its 14-pixel patches. About a thousand pixels on the GPU, half that on the processor.
  const long = netLong || (engine.device === 'webgpu' ? 1022 : 518), fit = long / Math.max(width, height), snap = value => Math.max(14, Math.round(value * fit / 14) * 14);
  estimator.processor.image_processor.size = { width: snap(width), height: snap(height) };
  const started = performance.now();
  const { predicted_depth: tensor } = await estimator(new RawImage(rgbBytes, width, height, 3));
  const [netH, netW] = tensor.dims.slice(-2), D = resample(tensor.data, netW, netH, width, height);
  photos.clear();
  photos.set(key, { width, height, rgb, D });
  return { ms: Math.round(performance.now() - started), device: engine.device, dtype: engine.dtype, net: [netW, netH] };
}

// Timing only, for choosing what to ship: the network alone on the current photograph, several times.
async function bench({ key, netLong, runs = 3 }) {
  const { width, height, rgb } = photos.get(key), bytes = Uint8ClampedArray.from(rgb, v => Math.round(v * 255));
  const fit = netLong / Math.max(width, height), snap = value => Math.max(14, Math.round(value * fit / 14) * 14), times = [];
  estimator.processor.image_processor.size = { width: snap(width), height: snap(height) };
  for (let i = 0; i < runs; i++) { const started = performance.now(); const { predicted_depth: tensor } = await estimator(new RawImage(bytes, width, height, 3)); if (!Number.isFinite(tensor.data[0])) throw new Error('not finite'); times.push(Math.round(performance.now() - started)); }
  return { times, device: engine.device, dtype: engine.dtype, netLong };
}

// Relative inverse depth for the blur renderer: 1 at the nearest things, 0 only for the sky, with depth edges snapped to
// the photograph's colour edges. Where infinity lies in the network's disparity follows from the angles between the
// scene's flat surfaces at the photograph's focal length (core/zero.js), so a room's back wall is not taken as
// infinitely far. The snapped map is kept: a new focal length only moves the zero.
function inverse({ key, focal35 = 26 }) {
  const entry = photos.get(key), { width, height, rgb, D } = entry;
  if (!entry.near) {
    const range = mapRange(D), { lo, hi } = range, floor = 1 / 300, logZ = new Float32Array(D.length);
    for (let i = 0; i < D.length; i++) logZ[i] = -Math.log(Math.max(floor, Math.min(1, (D[i] - lo) / (hi - lo || 1))));
    const snapped = snapEdges(logZ, rgb, width, height), near = new Float32Array(D.length);
    for (let i = 0; i < D.length; i++) { const v = Math.exp(-snapped[i]); near[i] = v <= floor * 1.0001 ? 0 : v; }
    Object.assign(entry, { near, range });
  }
  const { near, range } = entry, zero = findZero(D, width, height, width / 2 / lens(focal35, width, height).tanX, range), t = zero.t, inv = new Float32Array(D.length);
  // Below the map's low end: the sky when the network shows some (infinitely far), else the farthest wall.
  for (let i = 0; i < D.length; i++) inv[i] = range.sky && near[i] === 0 ? 0 : (near[i] - t) / (1 - t);
  return [{ inv, width, height, zero }, [inv.buffer]];
}

function fit({ key, focal35, actions, far }) {
  const { width, height, rgb, D } = photos.get(key), started = performance.now();
  const result = measure({ D, rgb, width, height, focal35, actions, far });
  const { camera, D: _, ...plain } = result;
  return [{ ...plain, D: D.slice(), ms: Math.round(performance.now() - started) }, [result.logZ.buffer]];
}

const actions = { load: async want => { if (!loading) loading = load(want); return loading; }, depth, inverse, fit, bench };
self.onmessage = async ({ data }) => {
  try {
    const out = await actions[data.type](data.payload);
    if (Array.isArray(out)) post({ id: data.id, result: out[0] }, out[1]); else post({ id: data.id, result: out });
  } catch (error) { if (data.type === 'load' || data.type === 'depth') loading = null; post({ id: data.id, error: String(error && error.message || error) }); }
};
