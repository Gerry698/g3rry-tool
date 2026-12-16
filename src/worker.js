// The heavy work, off the main thread: the depth network (WebGPU when the browser has it, WebAssembly otherwise) and
// the fits from core/. The photograph arrives as pixels from the page and never goes anywhere else: this worker makes
// requests only for the runtime and the model, both on this site's own origin.
import config from './config.js';
import { fetchPieces, tidy, STORE, LEGACY } from './store.js';
import { choosePlans, planId } from './plans.js';
import { resample, snapEdges } from '../core/fit.js';
import { measure } from '../core/measure.js';
import { lens } from '../core/camera.js';
import { mapRange, findZero } from '../core/zero.js';

let estimator = null, RawImage = null, engine = null, loading = null;
const photos = new Map();
const post = (message, transfer) => self.postMessage(message, transfer || []);

async function openStore() { try { return await caches.open(STORE); } catch { return null; /* no Cache Storage here */ } }
// Whole files kept by earlier versions of this page (before pieces), so a returning visitor does not download again.
async function legacyCopies(url) {
  const found = [];
  try { for (const name of await caches.keys()) if (LEGACY(name)) found.push({ cache: await caches.open(name), url }); } catch { /* none */ }
  return found;
}

// transformers.js reads model files through a cache it is given. This one answers for the weights with the file this
// worker assembled (at its exact size, so it is read in one pass), and keeps the two small configuration files next to
// the pieces so the tools also start without a connection. Everything else it asks for is fetched as usual.
function modelCache(store, weights) {
  return {
    async match(key) {
      const name = String(key).split('/').pop();
      if (weights.has(name)) { const blob = weights.get(name); return new Response(blob, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(blob.size) } }); }
      return store ? await store.match(key) || undefined : undefined;
    },
    async put(key, response) { if (store) try { await store.put(key, response); } catch { /* storage full: fetched again next time */ } }
  };
}

async function webgpu() {
  try {
    if (!navigator.gpu) return null;
    const adapter = await navigator.gpu.requestAdapter();
    return adapter ? { f16: adapter.features.has('shader-f16') } : null;
  } catch { return null; }
}

// `want`: what the page knows (ios, plans that closed the page here before) and diagnostic overrides from its address
// (?device=wasm&dtype=fp16), for comparing engines.
async function load(want = {}) {
  const gpu = want.device === 'wasm' ? null : await webgpu(), weights = config.weights;
  // What to try, best first (plans.js). On the processor the network takes about 1.8 s at 518 px, on a GPU 0.1 s.
  const plans = choosePlans(gpu, weights, want);
  if (!plans.length) throw new Error('crashes');
  const flavour = plans[0].device === 'webgpu' ? 'asyncify' : 'plain', runtime = config.wasm[flavour];
  const legacyWasm = config.vendor + 'ort-wasm-simd-threaded' + (flavour === 'plain' ? '' : '.' + flavour) + '.wasm';
  const legacyModel = dtype => config.modelPath + config.modelId + '/onnx/' + weights[dtype].file;

  // Both files arrive in pieces, each kept on this device as soon as it is complete (store.js). The page shows one
  // figure for the two; `found` is what an earlier visit had already kept.
  const store = await openStore(), files = [runtime, weights[plans[0].dtype]];
  const progress = new Map(), found = new Map();
  let kept = !!store;
  const report = () => {
    // Nothing is said until both files know what this device already has, so a stored model never shows as a download.
    if (files.some(file => !found.has(file))) return;
    let loaded = 0, total = 0, before = 0;
    for (const file of files) { loaded += progress.get(file) || 0; total += file.bytes; before += found.get(file) || 0; }
    post({ type: 'progress', phase: 'download', loaded, total, found: before, kept });
  };
  const bring = async (file, legacyUrl) => {
    const result = await fetchPieces(file, { store, legacy: await legacyCopies(legacyUrl), onProgress: ({ loaded, kept: still }) => {
      if (!found.has(file)) found.set(file, loaded);
      progress.set(file, loaded); kept &&= still; report();
    } });
    kept &&= result.kept;
    return result.blob;
  };
  const [T, wasmBlob, firstWeights] = await Promise.all([import(config.vendor + 'transformers.min.js'), bring(runtime, legacyWasm), bring(files[1], legacyModel(plans[0].dtype))]);
  report();
  const { env, pipeline } = T;
  RawImage = T.RawImage;
  env.allowRemoteModels = false; env.allowLocalModels = true; env.localModelPath = config.modelPath;
  env.useWasmCache = false; env.useBrowserCache = false;
  const assembled = new Map([[weights[plans[0].dtype].file, firstWeights]]);
  env.useCustomCache = true; env.customCache = modelCache(store, assembled);
  const wasm = env.backends.onnx.wasm;
  wasm.wasmPaths = { mjs: config.vendor + 'ort-wasm-simd-threaded' + (flavour === 'plain' ? '' : '.' + flavour) + '.mjs', wasm: legacyWasm };
  wasm.wasmBinary = await wasmBlob.arrayBuffer(); wasm.numThreads = 1; wasm.proxy = false;
  let failure = null;
  for (const plan of plans) {
    try {
      // A fallback with other weights fetches them the same way.
      if (!assembled.has(weights[plan.dtype].file)) { files[1] = weights[plan.dtype]; assembled.set(weights[plan.dtype].file, await bring(files[1], legacyModel(plan.dtype))); }
      // From here until the first photograph's depth is back, the page keeps a note of the plan (depth.js): if the
      // browser closes the page meanwhile, the next visit does not try this plan again.
      post({ type: 'progress', phase: 'start', kept, plan: planId(plan) });
      estimator = await pipeline('depth-estimation', config.modelId, { ...plan });
      estimator.processor.image_processor.keep_aspect_ratio = false;
      // One tiny run proves the session really works on this device before a photograph depends on it.
      estimator.processor.image_processor.size = { width: 56, height: 56 };
      const { predicted_depth: probe } = await estimator(new RawImage(new Uint8ClampedArray(56 * 56 * 3).fill(128), 56, 56, 3));
      if (!Number.isFinite(probe.data[0])) throw new Error('The network returned no numbers.');
      // The runtime is compiled and the weights are in the session: nothing else needs the copies.
      engine = plan; assembled.clear(); wasm.wasmBinary = undefined;
      post({ type: 'progress', phase: 'ready', kept, plan: planId(plan) });
      // Everything is kept in pieces now: drop pieces of earlier models and runtimes, and the earlier whole-file caches.
      if (kept) tidy([config.modelPath, ...[...Object.values(config.wasm), ...Object.values(weights)].map(file => file.path)], { store, cacheStorage: caches }).catch(() => {});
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
