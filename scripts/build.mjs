// Builds the static site into dist/.
//   src/ and core/ are copied under assets/<hash>/ (the hash covers every source file, so a release never mixes versions);
//   the inference runtime comes from node_modules; the model files come from .models/ or, when absent, from Hugging Face
//   at a pinned revision, and are verified by SHA-256 either way.
//   The large files (the weights, the two WebAssembly runtimes) are published only as pieces, blobs/<sha256>/NNN.bin, which
//   the page keeps one at a time as they arrive (src/store.js says why).
import { readFile, writeFile, mkdir, rm, readdir, copyFile, stat, open } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), dist = path.join(root, 'dist');
const ORIGIN = 'https://tools.g3rry.com';
const MODEL = { id: 'onnx-community/depth-anything-v2-small', revision: '4472b7362082ad9968fee890ca0f1e5aca36b93d' };
// The network precisions the site ships. `file` is the name inside the model's onnx/ directory.
export const WEIGHTS = {
  fp16: { file: 'model_fp16.onnx', bytes: 49642442, sha256: '2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04' },
  q8: { file: 'model_quantized.onnx', bytes: 27258801, sha256: 'fcf51f1b230362b28690bb9d1809bf0431f29cad20534e3f589bd7285547f20d' }
};
// fp16 everywhere it fits; q8 only for devices where it does not (src/plans.js), fetched only by those.
const SHIP = (process.env.SHIP_WEIGHTS || 'fp16,q8').split(',');
// Piece size: small enough that a piece lost to a reload costs little, large enough that a 50 MB file is a dozen requests.
export const PIECE = 4 * 1048576;

const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]))).flat().sort();
const sha256 = file => new Promise((resolve, reject) => { const hash = createHash('sha256'); createReadStream(file).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject); });
const exists = async file => { try { return await stat(file); } catch { return null; } };
async function copy(from, to) { await mkdir(path.dirname(to), { recursive: true }); await copyFile(from, to); }
// Copies only when size or modification time differ: the runtime and the weights are tens of megabytes.
async function copyLarge(from, to) {
  const [a, b] = await Promise.all([stat(from), exists(to)]);
  if (!b || a.size !== b.size || a.mtimeMs > b.mtimeMs) await copy(from, to);
}

// Writes `from` as pieces under blobs/<first 16 hex of its SHA-256>/ (skipped when they are already there) and returns
// what the page needs to fetch them. The address changes whenever the content does, so a piece is never stale.
async function pieces(from, sha) {
  sha ||= await sha256(from);
  const { size } = await stat(from), path_ = 'blobs/' + sha.slice(0, 16) + '/', dir = path.join(dist, path_), count = Math.ceil(size / PIECE);
  const sizeOf = i => Math.min(PIECE, size - i * PIECE), name = i => String(i).padStart(3, '0') + '.bin';
  const present = await Promise.all(Array.from({ length: count }, async (_, i) => (await exists(path.join(dir, name(i))))?.size === sizeOf(i)));
  if (!present.every(Boolean)) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const handle = await open(from, 'r');
    try {
      for (let i = 0; i < count; i++) {
        const buffer = Buffer.alloc(sizeOf(i));
        await handle.read(buffer, 0, buffer.length, i * PIECE);
        await writeFile(path.join(dir, name(i)), buffer);
      }
    } finally { await handle.close(); }
  }
  return { path: '/' + path_, bytes: size, piece: PIECE, sha256: sha };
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
  // blobs/ survives a rebuild (pieces are rewritten only when their content changes); everything else is written afresh.
  if (clean) for (const entry of await readdir(dist).catch(() => [])) if (entry !== 'blobs') await rm(path.join(dist, entry), { recursive: true, force: true });
  await mkdir(dist, { recursive: true });

  // Runtime: transformers.js (bundles the ONNX Runtime JavaScript) and the two WebAssembly builds it can load. The page
  // hands the WebAssembly to the runtime itself, so the .wasm files are published as pieces only.
  const transformers = JSON.parse(await readFile(path.join(root, 'node_modules/@huggingface/transformers/package.json'), 'utf8')).version;
  const ort = JSON.parse(await readFile(path.join(root, 'node_modules/onnxruntime-web/package.json'), 'utf8')).version;
  const vendor = 'vendor/t' + transformers + '-o' + createHash('sha256').update(ort).digest('hex').slice(0, 8) + '/';
  await copyLarge(path.join(root, 'node_modules/@huggingface/transformers/dist/transformers.min.js'), path.join(dist, vendor, 'transformers.min.js'));
  const wasm = {};
  for (const flavour of ['.asyncify', '']) {
    const base = path.join(root, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded' + flavour);
    await copyLarge(base + '.mjs', path.join(dist, vendor, 'ort-wasm-simd-threaded' + flavour + '.mjs'));
    wasm[flavour.slice(1) || 'plain'] = await pieces(base + '.wasm');
  }
  // Model: two small configuration files kept in this repository, and the weights.
  const modelRoot = 'models/' + MODEL.revision.slice(0, 8) + '/', modelDir = path.join(dist, modelRoot, MODEL.id);
  for (const file of ['config.json', 'preprocessor_config.json']) await copy(path.join(root, 'model', file), path.join(modelDir, file));
  const shipped = {};
  for (const name of SHIP) shipped[name] = { file: WEIGHTS[name].file, ...await pieces(await weights(name), WEIGHTS[name].sha256) };
  // Pieces of files this build no longer ships.
  const keep = new Set([...Object.values(wasm), ...Object.values(shipped)].map(blob => blob.path.split('/')[2]));
  for (const entry of await readdir(path.join(dist, 'blobs')).catch(() => [])) if (!keep.has(entry)) await rm(path.join(dist, 'blobs', entry), { recursive: true, force: true });

  // Sources, under one content hash.
  const sources = [...await walk(path.join(root, 'src')), ...await walk(path.join(root, 'core'))];
  const digest = createHash('sha256');
  for (const file of sources) digest.update(path.relative(root, file).replaceAll('\\', '/')).update(await readFile(file));
  digest.update(JSON.stringify({ vendor, shipped, wasm, MODEL }));
  const version = digest.digest('hex').slice(0, 12), assets = 'assets/' + version + '/';
  const config = { version, origin: ORIGIN, vendor: '/' + vendor, modelId: MODEL.id, modelRevision: MODEL.revision, modelPath: '/' + modelRoot, weights: shipped, wasm, transformers, ort };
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

if (import.meta.url === pathToFileURL(process.argv[1]).href) await build();
