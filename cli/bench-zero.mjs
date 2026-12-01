// How well the blur renderer's zero (core/zero.js) matches the laser truth on DIODE.
// For every image the true zero d0 comes from the best affine fit of 1/z on the network's disparity. With a focus point
// at the image's median depth, a zero estimate d0' makes the renderer draw the blur F = (d_f - d0) / (d_f - d0') times
// its true size, the same factor everywhere in the frame. Reported: F for three rules (the farthest thing taken as
// infinitely far, the prior alone, the plane votes with the prior as fallback), and the medians the prior is built from.
//   node cli/bench-zero.mjs [--every-outdoor 6] [--every-indoors 8] [--focal-scale 1]
import { network } from './site.mjs';
import { listDiode, loadDiode, DIODE_FX } from './diode.mjs';
import { resample, fitAffine } from '../core/fit.js';
import { mapRange, findZero, ZERO_PRIOR } from '../core/zero.js';
import { quantile } from './oracle.mjs';

const args = process.argv.slice(2), option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const rows = [];
for (const [kind, every] of [['outdoor', +option('every-outdoor', 6)], ['indoors', +option('every-indoors', 8)]]) {
  for (const item of (await listDiode(kind)).filter((_, i) => i % every === 0)) {
    const { bytes, width, height, truth } = await loadDiode(item);
    const { net, netW, netH } = await network(bytes, width, height, { netLong: 1022 }), D = resample(net, netW, netH, width, height), range = mapRange(D);
    const cells = [];
    for (let y = 2; y < height; y += 4) for (let x = 2; x < width; x += 4) { const i = y * width + x; if (truth[i] > 0) cells.push({ z: truth[i], d: D[i], weight: 1 }); }
    if (cells.length < 300) continue;
    const { a, b } = fitAffine(cells), d0 = -b / a, fitError = quantile(cells.map(c => Math.abs(1 / Math.max(1e-9, a * c.d + b) / c.z - 1)), .5);
    // Images where the affine law itself fails say nothing about the zero.
    if (fitError > .25) continue;
    const span = range.hi - range.lo, df = quantile(cells.map(c => c.d), .5), zero = findZero(D, width, height, DIODE_FX * +option('focal-scale', 1), range);
    const F = t => (df - d0) / (df - (range.lo + t * span));
    rows.push({ kind, sky: range.sky, t: (d0 - range.lo) / span, now: F(0), prior: F(range.sky ? ZERO_PRIOR.sky : ZERO_PRIOR.open), planes: F(zero.t), from: zero.from });
  }
}
const median = list => quantile(list, .5);
console.log('Laser-fitted zero t, median: maps with sky ' + median(rows.filter(r => r.sky).map(r => r.t)).toFixed(2) + ' (' + rows.filter(r => r.sky).length + '), without ' + median(rows.filter(r => !r.sky).map(r => r.t)).toFixed(2) + ' (' + rows.filter(r => !r.sky).length + ')');
console.log('Blur drawn / true blur, focus at the median depth          p10    p50    p90   within x/÷1.5');
for (const kind of ['outdoor', 'indoors']) {
  const set = rows.filter(r => r.kind === kind);
  for (const rule of ['now', 'prior', 'planes']) {
    const values = set.map(r => r[rule]), within = values.filter(v => v < 1.5 && v > 1 / 1.5).length / values.length;
    console.log('  ' + (kind + ' (' + set.length + ')').padEnd(16) + { now: 'farthest = infinitely far', prior: 'prior only', planes: 'plane votes, else prior' }[rule].padEnd(30) + [.1, .5, .9].map(q => quantile(values, q).toFixed(2).padStart(7)).join('') + (Math.round(within * 100) + '%').padStart(10));
  }
  console.log('  ' + ''.padEnd(16) + 'votes decided ' + set.filter(r => r.from === 'planes').length + ' of ' + set.length);
}
