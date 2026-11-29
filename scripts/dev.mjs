// Local preview: builds into dist/, serves it on http://127.0.0.1:4173/, and rebuilds when a source file changes.
// The server sets no headers a static host could not, so what works here works on GitHub Pages.
import http from 'node:http';
import { createReadStream, statSync, watch } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.DEV = '1';
// The preview ships both precisions so the engines can be compared (?device=wasm&dtype=q8).
process.env.SHIP_WEIGHTS ||= 'fp16,q8';
const { build } = await import('./build.mjs');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), dist = path.join(root, 'dist');
const port = +(process.env.PORT || 4173);
process.env.TEST_PHOTOS ||= path.join(root, '.cache/fixtures');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.wasm': 'application/wasm', '.onnx': 'application/octet-stream', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8', '.bin': 'application/octet-stream', '.webmanifest': 'application/manifest+json' };

await build();
let pending = null;
for (const dir of ['src', 'core', 'static']) {
  try { watch(path.join(root, dir), { recursive: true }, () => { clearTimeout(pending); pending = setTimeout(() => build().catch(error => console.error(error.message)), 150); }); } catch { /* optional directory */ }
}

http.createServer((request, response) => {
  let pathname = decodeURIComponent(new URL(request.url, 'http://x').pathname);
  // Development only: the page can hand a rendered picture back (PUT /__save/<name>), so results made by the real
  // renderer can be compared with real photographs on disk. Files land in .cache/renders, nowhere else.
  if (request.method === 'PUT' && pathname.startsWith('/__save/')) {
    const chunks = []; let size = 0;
    request.on('data', chunk => { size += chunk.length; if (size > 64 * 1048576) request.destroy(); else chunks.push(chunk); });
    request.on('end', async () => {
      const target = path.join(root, '.cache/renders', path.basename(pathname));
      await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, Buffer.concat(chunks));
      response.writeHead(204); response.end();
    });
    return;
  }
  if (pathname.endsWith('/')) pathname += 'index.html';
  // Development only: test photographs from outside the site (TEST_PHOTOS is a directory), so the page can be driven
  // with real files without putting any in the build.
  const outside = pathname.startsWith('/__photo/') && process.env.TEST_PHOTOS;
  const file = outside ? path.join(path.resolve(process.env.TEST_PHOTOS), path.basename(pathname)) : path.join(dist, pathname);
  if (!outside && !file.startsWith(dist)) { response.writeHead(403); return response.end(); }
  try {
    const info = statSync(file);
    if (info.isDirectory()) { response.writeHead(302, { location: pathname + '/' }); return response.end(); }
    response.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'content-length': info.size, 'cache-control': /^\/(models|vendor)\//.test(pathname) ? 'max-age=600' : 'no-cache' });
    if (request.method === 'HEAD') return response.end();
    createReadStream(file).pipe(response);
  } catch {
    response.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    createReadStream(path.join(dist, '404.html')).on('error', () => response.end('Not found')).pipe(response);
  }
}).listen(port, '127.0.0.1', () => console.log('Serving http://127.0.0.1:' + port + '/'));
