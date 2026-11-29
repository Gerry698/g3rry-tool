// Ceilings for a depth map against ground truth: how small the error can get with the best possible calibration of a
// given family, fitted on all the truth at once. Shared by cli/diag-measure.mjs and cli/bench-oracle.mjs.
//   cells   [{ z (true metres), d (the map's value there) }]
//   space   'disparity': larger d is nearer, metric inverse depth is taken as a*d + b
//           'depth':     larger d is farther; the map is depth up to a scale (and, for some models, a shift)
// Returns per-cell errors |predicted / true - 1| for each method that applies, and the Spearman ordering.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fitAffine, isotonicDecreasing, resample } from '../core/fit.js';

export const quantile = (list, q) => { const s = Float64Array.from(list).sort(); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };
const rank = values => { const order = Array.from(values, (v, i) => [v, i]).sort((a, b) => a[0] - b[0]), r = new Float64Array(values.length); order.forEach(([, i], k) => { r[i] = k; }); return r; };
const pearson = (a, b) => { const n = a.length; let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n; let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; } return sab / Math.sqrt(saa * sbb || 1); };

export function oracle(cells, space = 'disparity') {
  const zs = cells.map(c => c.z), ds = cells.map(c => c.d), nearness = space === 'depth' ? ds.map(d => -d) : ds;
  const out = { order: -pearson(rank(nearness), rank(zs)) };
  const sorted = cells.map((c, i) => i).sort((i, j) => nearness[i] - nearness[j]), iso = isotonicDecreasing(sorted.map(i => Math.log(zs[i])));
  out.monotone = new Array(cells.length); sorted.forEach((i, k) => { out.monotone[i] = Math.abs(Math.exp(iso[k]) / zs[i] - 1); });
  if (space === 'disparity') {
    const { a, b } = fitAffine(cells.map(c => ({ ...c, weight: 1 })));
    out.affine = cells.map(c => Math.abs(1 / Math.max(1e-9, a * c.d + b) / c.z - 1));
    out.curve = d => 1 / Math.max(1e-9, a * d + b);
  } else {
    // As the map stands (meaningful when it claims metres), with the best single scale, and with the best scale and shift.
    out.asis = cells.map(c => Math.abs(c.d / c.z - 1));
    const scaleFor = t => Math.exp(quantile(cells.map(c => Math.log(c.z) - Math.log(Math.max(1e-9, c.d + t))), .5));
    const errorsFor = t => { const s = scaleFor(t); return cells.map(c => Math.abs(s * Math.max(1e-9, c.d + t) / c.z - 1)); };
    out.scale = errorsFor(0);
    const unit = quantile(ds, .5), low = -Math.min(...ds) * .98;
    let best = 0, bestError = quantile(out.scale, .5);
    for (let span = 2 * unit, centre = 0, round = 0; round < 4; round++, span /= 6) {
      for (let k = -8; k <= 8; k++) { const t = Math.max(low, centre + span * k / 8), e = quantile(errorsFor(t), .5); if (e < bestError) { bestError = e; best = t; } }
      centre = best;
    }
    out.affine = errorsFor(best); out.shift = best / unit;
    const s = scaleFor(best); out.curve = d => s * Math.max(1e-9, d + best);
  }
  return out;
}

// A depth map written by cli/run-model.mjs: { D resampled to width x height, space, metric }.
export async function readMap(dir, id, width, height) {
  const meta = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8'));
  const raw = await readFile(path.join(dir, id + '.f32')), w = raw.readUInt32LE(0), h = raw.readUInt32LE(4);
  return { D: resample(new Float32Array(raw.buffer, raw.byteOffset + 8, w * h).slice(), w, h, width, height), ...meta };
}
