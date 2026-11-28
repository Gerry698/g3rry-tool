// Metric depth for the photographs of the golden set, written in the site's .bin format.
//   node cli/depth.mjs                  every photograph with a scene model
//   node cli/depth.mjs p05 p07          only these
//   node cli/depth.mjs --out DIR ...    where the files go (default .cache/scenes; never the site's own checkout)
import { writeFile, mkdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, loadSite, develop } from './site.mjs';
import { residuals } from '../core/fit.js';
import { depthRange, pack } from '../core/codec.js';

export function encodeScene(result) {
  const { near, nearest, sorted } = depthRange(result.logZ);
  const packed = pack(result.logZ, result.width, result.height, near, result.far * 1.001, nearest, result.scene.subject);
  return { file: gzipSync(packed, { level: 9 }), packed, near, nearest, sorted };
}

export function report(result, encoded) {
  const after = residuals(result.logZ, result.used, result.width, result.height);
  const rms = list => Math.sqrt(list.reduce((s, r) => s + r * r, 0) / Math.max(1, list.length));
  const errors = result.used.slice(0, result.named).map((p, i) => (Math.exp(after[i]) * 100 - 100).toFixed(0) + '%');
  return [result.id, result.width + 'x' + result.height, (encoded.file.length / 1024).toFixed(0) + ' KiB', 'a ' + result.a.toPrecision(3) + ' b ' + result.b.toPrecision(3),
    'anchors ' + result.named + ' named, ' + (result.used.length - result.named) + ' dense',
    'error rms ' + (rms(after) * 100).toFixed(0) + '% named [' + errors.join(' ') + ']',
    'depth p5/p50/p95 ' + [.05, .5, .95].map(q => Math.exp(encoded.sorted[Math.floor(q * encoded.sorted.length)]).toFixed(1)).join('/') + ' m'].join(' ');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), at = args.indexOf('--out');
  const out = path.resolve(at >= 0 ? args.splice(at, 2)[1] : path.join(root, '.cache/scenes'));
  const data = await loadSite();
  await mkdir(out, { recursive: true });
  for (const id of args.length ? args : Object.keys(data.scenes)) {
    const started = performance.now(), result = await develop(data, id), encoded = encodeScene(result);
    await writeFile(path.join(out, id + '.bin'), encoded.file);
    console.log(report(result, encoded), Math.round(performance.now() - started) + ' ms');
  }
}
