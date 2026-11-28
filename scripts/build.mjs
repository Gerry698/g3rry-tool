// Builds the static site into dist/.
//   src/ and core/ are copied under assets/<hash>/ (the hash covers every source file, so a release never mixes versions);
//   the inference runtime comes from node_modules; the model files come from .models/ or, when absent, from Hugging Face
//   at a pinned revision, and are verified by SHA-256 either way.
import { readFile, writeFile, mkdir, rm, readdir, copyFile, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), dist = path.join(root, 'dist');
const ORIGIN = 'https://tool.g3rry.com';
const MODEL = { id: 'onnx-community/depth-anything-v2-small', revision: '4472b7362082ad9968fee890ca0f1e5aca36b93d' };
// The network precisions the site ships. `file` is the name inside the model's onnx/ directory.
export const WEIGHTS = {
  fp16: { file: 'model_fp16.onnx', bytes: 49642442, sha256: '2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04' },
  q8: { file: 'model_quantized.onnx', bytes: 27258801, sha256: 'fcf51f1b230362b28690bb9d1809bf0431f29cad20534e3f589bd7285547f20d' }
};
const SHIP = (process.env.SHIP_WEIGHTS || 'fp16').split(',');

const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]))).flat().sort();
const sha256 = file => new Promise((resolve, reject) => { const hash = createHash('sha256'); createReadStream(file).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject); });
const exists = async file => { try { return await stat(file); } catch { return null; } };
async function copy(from, to) { await mkdir(path.dirname(to), { recursive: true }); await copyFile(from, to); }
// Copies only when size or modification time differ: the runtime and the weights are tens of megabytes.
async function copyLarge(from, to) {
  const [a, b] = await Promise.all([stat(from), exists(to)]);
  if (!b || a.size !== b.size || a.mtimeMs > b.mtimeMs) await copy(from, to);
}

async function weights(name) {
  const spec = WEIGHTS[name], local = path.join(root, '.models', MODEL.id, 'onnx', spec.file);
  if (!(await exists(local))) {
    const url = 'https://huggingface.co/' + MODEL.id + '/resolve/' + MODEL.revision + '/onnx/' + spec.file;
    console.log('Fetching ' + url);
    await mkdir(path.dirname(local), { recursive: true });
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url, { headers: { 'user-agent': 'site-build' } });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(local + '.part'));
        break;
      } catch (error) {
        if (attempt === 5) throw new Error('Could not fetch ' + url + ': ' + error.message);
        await new Promise(resolve => setTimeout(resolve, attempt * 3000));
      }
    }
    const { rename } = await import('node:fs/promises');
    await rename(local + '.part', local);
  }
  const found = await sha256(local);
  if (found !== spec.sha256) throw new Error(spec.file + ' has SHA-256 ' + found + ', expected ' + spec.sha256);
  return local;
}

export async function build({ clean = true } = {}) {
  const started = performance.now();
  if (clean) for (const entry of await readdir(dist).catch(() => [])) if (!['models', 'vendor'].includes(entry)) await rm(path.join(dist, entry), { recursive: true, force: true });
  await mkdir(dist, { recursive: true });

  // Runtime: transformers.js (bundles the ONNX Runtime JavaScript) and the two WebAssembly builds it can load.
  const transformers = JSON.parse(await readFile(path.join(root, 'node_modules/@huggingface/transformers/package.json'), 'utf8')).version;
  const ort = JSON.parse(await readFile(path.join(root, 'node_modules/onnxruntime-web/package.json'), 'utf8')).version;
  const vendor = 'vendor/t' + transformers + '-o' + createHash('sha256').update(ort).digest('hex').slice(0, 8) + '/';
  await copyLarge(path.join(root, 'node_modules/@huggingface/transformers/dist/transformers.min.js'), path.join(dist, vendor, 'transformers.min.js'));
  for (const flavour of ['.asyncify', '']) for (const ext of ['.mjs', '.wasm'])
    await copyLarge(path.join(root, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded' + flavour + ext), path.join(dist, vendor, 'ort-wasm-simd-threaded' + flavour + ext));
  // Model: two small configuration files kept in this repository, and the weights.
  const modelRoot = 'models/' + MODEL.revision.slice(0, 8) + '/', modelDir = path.join(dist, modelRoot, MODEL.id);
  for (const file of ['config.json', 'preprocessor_config.json']) await copy(path.join(root, 'model', file), path.join(modelDir, file));
  const shipped = {};
  for (const name of SHIP) {
    await copyLarge(await weights(name), path.join(modelDir, 'onnx', WEIGHTS[name].file));
    shipped[name] = { url: '/' + modelRoot + MODEL.id + '/onnx/' + WEIGHTS[name].file, bytes: WEIGHTS[name].bytes };
  }
  const wasmBytes = {};
  for (const flavour of ['.asyncify', '']) wasmBytes[flavour || 'plain'] = (await stat(path.join(dist, vendor, 'ort-wasm-simd-threaded' + flavour + '.wasm'))).size;

  // Sources, under one content hash.
  const sources = [...await walk(path.join(root, 'src')), ...await walk(path.join(root, 'core'))];
  const digest = createHash('sha256');
  for (const file of sources) digest.update(path.relative(root, file).replaceAll('\\', '/')).update(await readFile(file));
  digest.update(JSON.stringify({ vendor, shipped, MODEL }));
  const version = digest.digest('hex').slice(0, 12), assets = 'assets/' + version + '/';
  const config = { version, origin: ORIGIN, vendor: '/' + vendor, modelId: MODEL.id, modelRevision: MODEL.revision, modelPath: '/' + modelRoot, weights: shipped, wasmBytes, transformers, ort };
  const pages = [];
  for (const file of sources) {
    const relative = path.relative(root, file).replaceAll('\\', '/');
    if (relative === 'src/sw.js' || relative.endsWith('.html')) continue;
    await copy(file, path.join(dist, assets, relative));
  }
  await writeFile(path.join(dist, assets, 'src/config.js'), '// Written by the build.\nexport default ' + JSON.stringify(config, null, 2) + ';\n');

  // Everything a visit can need is same-origin; 'wasm-unsafe-eval' lets the inference runtime compile WebAssembly.
  // connect-src 'self' is the privacy promise in a form the browser enforces: the page cannot send anything elsewhere.
  const csp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' blob: data:; style-src 'self'; worker-src 'self'; "
    + "object-src 'none'; base-uri 'self'; form-action 'none'" + (process.env.DEV ? '' : '; upgrade-insecure-requests');
  const fill = text => text.replaceAll('{{ASSETS}}', '/' + assets + 'src/').replaceAll('{{CSP}}', csp).replaceAll('{{VERSION}}', version).replaceAll('{{ORIGIN}}', ORIGIN);
  for (const file of sources.filter(file => file.endsWith('.html'))) {
    const name = path.basename(file);
    await writeFile(path.join(dist, name), fill(await readFile(file, 'utf8')));
    pages.push(name);
  }
  // The service worker lists the application shell so the tools open without a connection.
  const shell = ['/', '/land.bin', '/icon.svg', ...['transformers.min.js', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.mjs'].map(file => '/' + vendor + file), ...(await walk(path.join(dist, assets))).map(file => '/' + path.relative(dist, file).replaceAll('\\', '/'))];
  await writeFile(path.join(dist, 'sw.js'), fill(await readFile(path.join(root, 'src/sw.js'), 'utf8')).replace('"{{SHELL}}"', JSON.stringify(shell)));
  for (const file of await readdir(path.join(root, 'static')).catch(() => [])) await copy(path.join(root, 'static', file), path.join(dist, file));
  await writeFile(path.join(dist, 'CNAME'), new URL(ORIGIN).hostname + '\n');
  await writeFile(path.join(dist, '.nojekyll'), '');
  console.log('Built ' + version + ' (' + pages.join(', ') + '; weights ' + SHIP.join(', ') + ') in ' + Math.round(performance.now() - started) + ' ms');
  return config;
}

if (import.meta.url === new URL('file:///' + process.argv[1].replaceAll('\\', '/')).href) await build();
