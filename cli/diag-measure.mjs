// Where the measuring tool's error comes from, on the five surveyed photographs.
// For each photograph the survey cells are compared with what a depth network says, through the ceilings in
// cli/oracle.mjs:
//   order      Spearman correlation between the network's depth and surveyed distance (1 = perfect ordering)
//   affine     the best possible two-parameter calibration over all survey cells: what two perfect anchors could reach
//   monotone   the best possible monotone curve: what any number of anchors could reach without a spatial correction
//   as-is, scale   (models that output depth) the map as it stands, and with the best single scale
// Errors are |predicted / surveyed - 1|, median and 80th percentile. A scatter of surveyed distance against the
// network's value is written to .cache/diag/<tag>-<id>.svg.
//   node cli/diag-measure.mjs [--dtype fp32] [--net 1022] [--depth DIR]   (--depth: maps written by cli/run-model.mjs)
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { root, site, loadSite, loadPhoto, network, develop } from './site.mjs';
import { resample, medianAt } from '../core/fit.js';
import { oracle, quantile, readMap } from './oracle.mjs';

const args = process.argv.slice(2), option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const dtype = option('dtype', 'fp32'), netLong = +option('net', 1022), depthDir = option('depth', null);
const data = await loadSite(), ids = ['p07', 'p12', 'p16', 'p17', 'p18'], tag = depthDir ? path.basename(path.dirname(path.resolve(depthDir))) : 'dav2s';
const pct = v => Number.isFinite(v) ? (v * 100).toFixed(0) + '%' : 'n/a';

await mkdir(path.join(root, '.cache/diag'), { recursive: true });
console.log(depthDir ? 'depth maps from ' + depthDir : 'Depth Anything V2 Small ' + dtype + ' at ' + netLong + ' px');
const METHODS = ['asis', 'scale', 'affine', 'monotone'], pooled = Object.fromEntries(METHODS.map(m => [m, []]));
for (const id of ids) {
  const photo = data.photos.find(item => item.id === id);
  const { bytes, width, height } = await loadPhoto(path.join(site, photo.source));
  let D, space = 'disparity';
  if (depthDir) { const map = await readMap(depthDir, id, width, height); D = map.D; space = map.space; }
  else { const { net, netW, netH } = await network(bytes, width, height, { dtype, netLong }); D = resample(net, netW, netH, width, height); }
  const all = (await develop(data, id)).used.filter(p => p.kind === 'lidar').map(p => ({ z: p.z, d: medianAt(D, width, height, p.x, p.y, 2) }));
  // Cells the model calls sky (no finite depth) cannot be calibrated; they are counted, and left out of the ceilings.
  const cells = all.filter(c => Number.isFinite(c.d)), result = oracle(cells, space), zs = cells.map(c => c.z), ds = cells.map(c => c.d);
  for (const m of METHODS) if (result[m]) pooled[m].push(...result[m]);
  console.log(id, cells.length + ' cells' + (all.length > cells.length ? ' (+' + (all.length - cells.length) + ' the model calls sky)' : ''), 'distance p5/p50/p95 ' + [.05, .5, .95].map(q => Math.round(quantile(zs, q))).join('/') + ' m', '| order ' + result.order.toFixed(3),
    METHODS.filter(m => result[m]).map(m => '| ' + m + ': median ' + pct(quantile(result[m], .5)) + ', p80 ' + pct(quantile(result[m], .8))).join(' '));

  // Scatter: surveyed distance (log) against the network's value, with the best two-parameter calibration.
  const W = 720, H = 420, m = 46, d0 = Math.min(...ds), d1 = Math.max(...ds), l0 = Math.log(Math.min(...zs)), l1 = Math.log(Math.max(...zs));
  const X = d => m + (d - d0) / (d1 - d0 || 1) * (W - 2 * m), Y = l => H - m - (l - l0) / (l1 - l0 || 1) * (H - 2 * m);
  const step = Math.max(1, Math.floor(cells.length / 1500));
  const dots = cells.filter((_, i) => i % step === 0).map(c => `<circle cx="${X(c.d).toFixed(1)}" cy="${Y(Math.log(c.z)).toFixed(1)}" r="1.6"/>`).join('');
  const curve = Array.from({ length: 80 }, (_, k) => { const d = d0 + (d1 - d0) * k / 79; return (k ? 'L' : 'M') + X(d).toFixed(1) + ' ' + Y(Math.min(l1, Math.max(l0, Math.log(result.curve(d))))).toFixed(1); }).join(' ');
  const ticks = [10, 30, 100, 300, 1000, 3000, 10000].filter(z => Math.log(z) > l0 && Math.log(z) < l1).map(z => `<text x="${m - 6}" y="${Y(Math.log(z)) + 4}" text-anchor="end">${z} m</text><line x1="${m}" x2="${W - m}" y1="${Y(Math.log(z))}" y2="${Y(Math.log(z))}" stroke="#ddd"/>`).join('');
  await writeFile(path.join(root, '.cache/diag', tag + '-' + id + '.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="sans-serif" font-size="11"><rect width="${W}" height="${H}" fill="#fff"/>${ticks}<g fill="#246" fill-opacity=".35">${dots}</g><path d="${curve}" fill="none" stroke="#c40" stroke-width="1.5"/><text x="${W / 2}" y="${H - 12}" text-anchor="middle">the network's value (${space === 'depth' ? 'depth: right = farther' : 'relative depth: right = nearer'})</text><text x="${m}" y="20">${tag} ${id}: surveyed distance (log) against the network; line = best two-parameter calibration</text></svg>`);
}
console.log('Pooled medians: ' + METHODS.filter(m => pooled[m].length).map(m => m + ' ' + pct(quantile(pooled[m], .5))).join(', '));
