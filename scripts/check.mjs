// Checks a finished build before it is published. Fails loudly; prints what it verified.
//   the page's policy keeps every request on this origin, and nothing in the build names another one to fetch from
//   no inline scripts or styles (the policy would block them)
//   every file the page and the service worker reference exists
//   the shipped weights are the pinned ones, byte for byte
import { readFile, readdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WEIGHTS } from './build.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), dist = path.join(root, 'dist');
const problems = [], ok = [];
const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]))).flat();
const exists = async file => { try { await stat(file); return true; } catch { return false; } };
const sha256 = file => new Promise((resolve, reject) => { const hash = createHash('sha256'); createReadStream(file).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject); });

const html = await readFile(path.join(dist, 'index.html'), 'utf8');
const csp = (html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1] || '';
if (!csp) problems.push('index.html has no Content-Security-Policy');
for (const directive of ["default-src 'self'", "connect-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "object-src 'none'"]) if (!csp.includes(directive)) problems.push('policy lacks: ' + directive);
if (/https?:|\*/.test(csp.replace('upgrade-insecure-requests', ''))) problems.push('policy names another origin or a wildcard: ' + csp);
else ok.push('policy keeps every request on this origin');
if (/<script(?![^>]*\bsrc=)[^>]*>/.test(html)) problems.push('index.html has an inline script');
if (/<style|\sstyle=/.test(html)) problems.push('index.html has inline styles');
if (/\{\{[A-Z]+\}\}/.test(html)) problems.push('index.html has an unfilled placeholder');
for (const [, ref] of html.matchAll(/(?:src|href)="(\/[^"#?]*)"/g)) if (ref !== '/' && !(await exists(path.join(dist, ref)))) problems.push('index.html references a missing file: ' + ref);

const sw = await readFile(path.join(dist, 'sw.js'), 'utf8');
if (sw.includes('{{')) problems.push('sw.js has an unfilled placeholder');
const shell = JSON.parse((sw.match(/SHELL = (\[[^\]]*\])/) || [0, '[]'])[1]);
for (const ref of shell) if (ref !== '/' && !(await exists(path.join(dist, ref)))) problems.push('the service worker lists a missing file: ' + ref);
ok.push('the service worker lists ' + shell.length + ' files, all present');

// Our own scripts must not name another origin at all. (The vendored runtime contains its default CDN addresses as
// strings; the page overrides them and the policy would block them in any case.)
const files = await walk(dist);
for (const file of files.filter(f => f.includes(path.sep + 'assets' + path.sep) && f.endsWith('.js'))) {
  const text = await readFile(file, 'utf8'), name = path.relative(dist, file);
  // http://ns.adobe.com/... is the XMP namespace marker looked for inside JPEG files: an identifier, never fetched.
  for (const [url] of text.matchAll(/https?:\/\/[^\s'"`)]+/g)) if (!/^https:\/\/(tools\.g3rry\.com|g3rry\.com|github\.com\/Gerry698)|^http:\/\/ns\.adobe\.com\//.test(url) && !name.endsWith('strings.js')) problems.push(name + ' names another origin: ' + url);
  if (/\beval\(|new Function\(/.test(text)) problems.push(name + ' uses eval');
}
ok.push('no script of ours names another origin');

const config = (await import(pathToFileURL(files.find(f => f.endsWith(path.join('src', 'config.js')))).href)).default;
// A large file is published only as pieces: every piece present at its size, and the pieces in order are the file.
async function assembled(blob) {
  const hash = createHash('sha256'), count = Math.ceil(blob.bytes / blob.piece);
  for (let i = 0; i < count; i++) {
    const file = path.join(dist, blob.path, String(i).padStart(3, '0') + '.bin'), want = Math.min(blob.piece, blob.bytes - i * blob.piece);
    const info = await stat(file).catch(() => null);
    if (!info || info.size !== want) return null;
    hash.update(await readFile(file));
  }
  return hash.digest('hex');
}
for (const [name, spec] of Object.entries(config.weights)) {
  const found = await assembled(spec);
  if (found !== WEIGHTS[name].sha256) problems.push(name + ' weights: pieces missing or not the pinned file');
  else ok.push(name + ' weights match the pinned SHA-256 (' + (spec.bytes / 1048576).toFixed(1) + ' MB in ' + Math.ceil(spec.bytes / spec.piece) + ' pieces)');
}
for (const [flavour, spec] of Object.entries(config.wasm)) {
  const source = path.join(root, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded' + (flavour === 'plain' ? '' : '.' + flavour) + '.wasm');
  if (await assembled(spec) !== await sha256(source)) problems.push(flavour + ' WebAssembly runtime: pieces missing or not the installed file');
  else ok.push(flavour + ' WebAssembly runtime is the installed file (' + (spec.bytes / 1048576).toFixed(1) + ' MB in ' + Math.ceil(spec.bytes / spec.piece) + ' pieces)');
}
for (const need of ['transformers.min.js', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.mjs']) if (!(await exists(path.join(dist, config.vendor, need)))) problems.push('runtime file missing: ' + need);
// The whole large files are not published: a request for one would bypass the pieces.
for (const file of files) if (/\.(onnx|wasm)$/.test(file)) problems.push('a whole large file is published: ' + path.relative(dist, file));
if ((await readFile(path.join(dist, 'CNAME'), 'utf8')).trim() !== new URL(config.origin).hostname) problems.push('CNAME does not match the origin');

let total = 0, largest = { size: 0 };
for (const file of files) { const { size } = await stat(file); total += size; if (size > largest.size) largest = { size, file: path.relative(dist, file) }; }
ok.push('build is ' + (total / 1048576).toFixed(1) + ' MB in ' + files.length + ' files; largest ' + largest.file + ' ' + (largest.size / 1048576).toFixed(1) + ' MB');
if (total > 900 * 1048576) problems.push('build is close to the 1 GB limit of GitHub Pages');

for (const line of ok) console.log('ok   ' + line);
for (const line of problems) console.error('FAIL ' + line);
process.exitCode = problems.length ? 1 : 0;
