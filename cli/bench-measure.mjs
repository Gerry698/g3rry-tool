// The measuring tool against independent ground truth (DIODE, laser depth), used the way a visitor would use it.
// For every image a few anchors are placed where a person could tap: on smooth surfaces, spread from near to far, each
// with the true distance spoiled by 5% (nobody knows a distance exactly). The tool is then read at 1500 random pixels
// on surfaces: places where the laser depth is complete and agrees within 10% over a 5 x 5 window. Depth edges and thin
// things (twigs against the sky) are left out because the truth itself is unreliable there: the scanner's returns are
// wider than the twig in the photograph, so "truth at 2 m" often sits on a sky pixel. Per reading:
//   firm       share of readings the tool gives with a central figure, their median / 80th-percentile error, and how
//              often the truth lies inside the range it reports (it is meant to, four times in five)
//   all        the same over every reading, firm or not
//   claims     how often "farther than X" / "nearer than X" is true
// Nothing here is used to pass the gate on the surveyed photographs; it is where constants are chosen instead.
//   node cli/bench-measure.mjs [--kind outdoor] [--every 6] [--limit N] [--anchors 3] [--depth DIR] [--seed 1] [--dump FILE]
import { writeFile } from 'node:fs/promises';
import { network } from './site.mjs';
import { listDiode, loadDiode, DIODE_FOCAL35 } from './diode.mjs';
import { resample } from '../core/fit.js';
import { measure, readAt } from '../core/measure.js';
import { quantile, readMap } from './oracle.mjs';

const args = process.argv.slice(2), option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const kind = option('kind', 'outdoor'), every = +option('every', 6), limit = +option('limit', 1e9), count = +option('anchors', 3), depthDir = option('depth', null), seed = +option('seed', 1), dump = option('dump', null);
const pct = (a, b = 1) => b ? (a / b * 100).toFixed(1) + '%' : 'n/a';
const random = state => () => { state = state + 0x6D2B79F5 | 0; let t = Math.imul(state ^ state >>> 15, 1 | state); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const QUANTILES = { 1: [.5], 2: [.15, .85], 3: [.1, .5, .9], 4: [.1, .35, .65, .9] };

// Places a visitor could tap: every pixel of a 9 x 9 window has ground truth and the depth there varies by under 5%.
function smoothSpots(truth, width, height) {
  const spots = [];
  for (let y = 24; y < height - 24; y += 12) for (let x = 24; x < width - 24; x += 12) {
    let lo = Infinity, hi = 0;
    for (let dy = -4; dy <= 4 && lo > 0; dy += 2) for (let dx = -4; dx <= 4; dx += 2) { const z = truth[(y + dy) * width + x + dx]; lo = Math.min(lo, z); hi = Math.max(hi, z); }
    if (lo > 0 && hi / lo < 1.05) spots.push({ x, y, z: truth[y * width + x] });
  }
  return spots.sort((a, b) => a.z - b.z);
}

const BANDS = [[0, 5], [5, 15], [15, 40], [40, 100], [100, 400]], rows = [];
const items = (await listDiode(kind)).filter((_, i) => i % every === 0).slice(0, limit);
let images = 0, skipped = 0, ms = 0;
for (const [index, item] of items.entries()) {
  const { bytes, rgb, width, height, truth } = await loadDiode(item), rnd = random(seed * 7919 + index);
  const spots = smoothSpots(truth, width, height);
  if (spots.length < 40) { skipped++; continue; }
  let D, space = 'disparity';
  if (depthDir) { const map = await readMap(depthDir, item.id, width, height); D = map.D; space = map.space; }
  else { const { net, netW, netH } = await network(bytes, width, height, {}); D = resample(net, netW, netH, width, height); }
  // Anchors at set quantiles of the tappable depths, each jittered within its tenth so repeated seeds differ.
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const actions = QUANTILES[count].map(q => { const spot = spots[Math.min(spots.length - 1, Math.floor((q + (rnd() - .5) * .08) * spots.length))]; return { type: 'distance', at: [(spot.x + .5) / width, (spot.y + .5) / height], z: spot.z * Math.exp(.05 * gauss()), truth: spot.z }; });
  const started = performance.now(), result = measure({ D, rgb, width, height, focal35: DIODE_FOCAL35, actions, space });
  ms += performance.now() - started; images++;
  for (let n = 0, tries = 0; n < 1500 && tries < 60000; tries++) {
    const x = Math.floor(rnd() * width), y = Math.floor(rnd() * height), z = truth[y * width + x];
    if (!(z > 0) || x < 2 || y < 2 || x >= width - 2 || y >= height - 2) continue;
    let lo = z, hi = z;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const v = truth[(y + dy) * width + x + dx]; lo = Math.min(lo, v); hi = Math.max(hi, v); }
    if (!(lo > 0) || hi / lo > 1.1) continue;
    n++;
    const r = readAt(result, (x + .5) / width, (y + .5) / height);
    rows.push({ image: index, z, est: r.z, lo: r.lo, hi: r.hi, firm: r.firm ? 1 : 0, where: r.where, bound: r.bound, half: r.half, parts: r.parts || null });
  }
}

const summary = list => {
  const firm = list.filter(r => r.firm), error = r => Math.abs(r.est / r.z - 1), inside = r => r.z >= r.lo && r.z <= r.hi;
  const ranged = list.filter(r => Number.isFinite(r.lo));
  return 'firm ' + pct(firm.length, list.length).padStart(6) + ': error ' + pct(quantile(firm.map(error), .5)).padStart(6) + ' (p80 ' + pct(quantile(firm.map(error), .8)).padStart(6) + '), covered ' + pct(firm.filter(inside).length, firm.length).padStart(6)
    + ' | all: error ' + pct(quantile(list.map(error), .5)).padStart(6) + ', covered ' + pct(ranged.filter(inside).length, ranged.length).padStart(6);
};
console.log((depthDir || 'Depth Anything V2 Small 1022 px') + ', DIODE ' + kind + ': ' + images + ' images (' + skipped + ' skipped: too little tappable truth), ' + count + ' anchors, ' + rows.length + ' readings, ' + Math.round(ms / images) + ' ms per fit');
console.log('everything      ' + summary(rows));
BANDS.forEach(([lo, hi]) => { const list = rows.filter(r => r.z >= lo && r.z < hi); if (list.length > 50) console.log((lo + '-' + hi + ' m').padEnd(16) + summary(list) + ' | ' + list.length); });
const beyond = rows.filter(r => r.where === 'beyond' && !r.firm), before = rows.filter(r => r.where === 'before' && !r.firm);
console.log('claims: "farther than" on ' + pct(beyond.length, rows.length) + ' of readings, true for ' + pct(beyond.filter(r => r.z >= r.bound * .9).length, beyond.length) + '; "nearer than" on ' + pct(before.length, rows.length) + ', true for ' + pct(before.filter(r => r.z <= r.bound * 1.1).length, before.length));
if (dump) await writeFile(dump, JSON.stringify(rows));
