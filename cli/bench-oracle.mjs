// How much metric information a depth network carries, measured on DIODE (laser ground truth), independent of any
// calibration method. For every image the truth is compared with the network's output through the ceilings in
// cli/oracle.mjs: the best affine calibration (what two perfect anchors could reach), the best monotone curve (what any
// number of anchors could reach without a spatial correction) and, for models that output depth, the map as it stands
// and with the best single scale (what one perfect anchor could reach).
// Errors are |predicted / true - 1|, pooled by true distance band.
//   node cli/bench-oracle.mjs [--kind outdoor] [--every 3] [--limit N] [--dtype fp32] [--net 1022] [--depth DIR]
//   --depth DIR  read the maps cli/run-model.mjs wrote instead of running Depth Anything V2 Small
import { network } from './site.mjs';
import { listDiode, loadDiode } from './diode.mjs';
import { resample } from '../core/fit.js';
import { oracle, quantile, readMap } from './oracle.mjs';

const args = process.argv.slice(2), option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const kind = option('kind', 'outdoor'), every = +option('every', 3), limit = +option('limit', 1e9), dtype = option('dtype', 'fp32'), netLong = +option('net', 1022), depthDir = option('depth', null);
const pct = v => Number.isFinite(v) ? (v * 100).toFixed(1) + '%' : 'n/a';
const BANDS = [[0, 5], [5, 15], [15, 40], [40, 100], [100, 400]], METHODS = ['asis', 'scale', 'affine', 'monotone'];
const pooled = Object.fromEntries(METHODS.map(m => [m, BANDS.map(() => [])])), perImage = Object.fromEntries(['order', ...METHODS].map(m => [m, []]));
let images = 0, space = 'disparity';
const items = (await listDiode(kind)).filter((_, i) => i % every === 0).slice(0, limit);
for (const item of items) {
  const { bytes, width, height, truth } = await loadDiode(item);
  let D;
  if (depthDir) { const map = await readMap(depthDir, item.id, width, height); D = map.D; space = map.space; }
  else { const { net, netW, netH } = await network(bytes, width, height, { dtype, netLong }); D = resample(net, netW, netH, width, height); }
  const cells = [];
  for (let y = 4; y < height; y += 8) for (let x = 4; x < width; x += 8) { const z = truth[y * width + x], d = D[y * width + x]; if (z > 0 && Number.isFinite(d)) cells.push({ z, d }); }
  if (cells.length < 200) continue;
  images++;
  const result = oracle(cells, space);
  perImage.order.push(result.order);
  for (const m of METHODS) if (result[m]) {
    perImage[m].push(quantile(result[m], .5));
    cells.forEach((c, i) => { const k = BANDS.findIndex(([lo, hi]) => c.z >= lo && c.z < hi); if (k >= 0) pooled[m][k].push(result[m][i]); });
  }
}
const used = METHODS.filter(m => perImage[m].length);
console.log((depthDir ? 'maps from ' + depthDir + ' (' + space + ')' : 'Depth Anything V2 Small ' + dtype + ' at ' + netLong + ' px') + ', DIODE ' + kind + ', ' + images + ' images');
console.log('median over images: ordering ' + quantile(perImage.order, .5).toFixed(3) + ', ' + used.map(m => m + ' ' + pct(quantile(perImage[m], .5))).join(', '));
console.log('by true distance, median error:  ' + used.map(m => m.padStart(8)).join(' ') + '   cells');
BANDS.forEach(([lo, hi], k) => console.log('  ' + (lo + '-' + hi + ' m').padEnd(30) + used.map(m => pct(quantile(pooled[m][k], .5)).padStart(8)).join(' ') + '   ' + pooled[used[0]][k].length));
