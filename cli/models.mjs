// Which precision of the network to ship: each candidate against fp32 on the golden set.
// For every photograph and every network input size, the candidate's relative depth is compared with fp32's, and the
// whole fit is run on it with the same scene model, so the numbers say what a visitor would see change:
//   corr       Pearson correlation of relative depth with fp32 (same input size)
//   depth      |difference in metric depth| after the full fit, median and 95th percentile, as % of distance
//   blur       |difference in blur-circle diameter| for the photograph's own lens focused on its subject, px at 1024 wide
//   node ms    CPU inference time in Node (onnxruntime-node), a relative figure only
//   node cli/models.mjs [fp16 q8 ...]      writes .cache/models.json
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { root, site, loadSite, loadPhoto, network, surveyAnchors } from './site.mjs';
import { lens } from '../core/camera.js';
import { resample, fitScene } from '../core/fit.js';
import { namedAnchors, groundAnchors } from '../core/scene.js';

const candidates = process.argv.slice(2).length ? process.argv.slice(2) : ['fp16', 'q8'];
const sizes = [1022, 518];
const data = await loadSite(), ids = Object.keys(data.scenes).sort();
const quantile = (list, q) => { const s = Float64Array.from(list).sort(); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const median = list => quantile(list, .5);

const rows = [];
for (const id of ids) {
  const scene = data.scenes[id], meta = data.lab.photos[id], photo = data.photos.find(item => item.id === id);
  const { bytes, rgb, width, height } = await loadPhoto(path.join(site, photo.source));
  const camera = lens(meta.focal, width, height), far = scene.far || 2000;
  const survey = await surveyAnchors(data, scene, camera, width, height);
  const fitWith = D => fitScene({ D, rgb, width, height, far, anchors: namedAnchors(scene, width, height).concat(survey.map(p => ({ ...p }))), ground: groundAnchors(scene, camera, width, height) }).logZ;
  // Blur-circle diameter in pixels of the working image, for the photograph's own lens focused at the subject.
  const f = meta.focal / 1000, s = scene.subject, sensor = (width >= height ? 36 : 24) / 1000;
  const blur = logZ => { const z = Math.exp(logZ); return f * f / (meta.aperture * (s - f)) * Math.abs(z - s) / z / sensor * width; };
  for (const netLong of sizes) {
    const base = await network(bytes, width, height, { dtype: 'fp32', netLong });
    const baseD = resample(base.net, base.netW, base.netH, width, height), baseZ = fitWith(baseD);
    for (const dtype of candidates) {
      const run = await network(bytes, width, height, { dtype, netLong });
      const D = resample(run.net, run.netW, run.netH, width, height), logZ = fitWith(D);
      let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, n = 0;
      const depth = [], blurs = [];
      for (let i = 0; i < D.length; i += 7) {
        const a = baseD[i], b = D[i];
        sx += a; sy += b; sxx += a * a; syy += b * b; sxy += a * b; n++;
        if (Math.exp(baseZ[i]) < far * .9) { depth.push(Math.abs(logZ[i] - baseZ[i])); blurs.push(Math.abs(blur(logZ[i]) - blur(baseZ[i]))); }
      }
      const row = { id, netLong, dtype, corr: (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy)),
        depthMedianPct: Math.expm1(median(depth)) * 100, depthP95Pct: Math.expm1(quantile(depth, .95)) * 100,
        blurMedianPx: median(blurs), blurP95Px: quantile(blurs, .95), ms: run.cached ? null : Math.round(run.ms), baseMs: base.cached ? null : Math.round(base.ms), finite: D.every(Number.isFinite) };
      rows.push(row);
      console.log(id, netLong, dtype, 'corr ' + row.corr.toFixed(5), 'depth ' + row.depthMedianPct.toFixed(2) + '% / p95 ' + row.depthP95Pct.toFixed(1) + '%',
        'blur ' + row.blurMedianPx.toFixed(3) + ' / p95 ' + row.blurP95Px.toFixed(2) + ' px', row.ms == null ? '' : row.ms + ' ms (fp32 ' + (row.baseMs ?? 'cached') + ')');
    }
  }
}
await writeFile(path.join(root, '.cache/models.json'), JSON.stringify(rows, null, 1));
console.log('\nSummary over ' + ids.length + ' photographs (median, worst)');
for (const netLong of sizes) for (const dtype of candidates) {
  const mine = rows.filter(r => r.netLong === netLong && r.dtype === dtype), col = key => mine.map(r => r[key]);
  const times = col('ms').filter(v => v != null);
  console.log(String(netLong).padEnd(5), dtype.padEnd(5), 'corr ' + median(col('corr')).toFixed(5) + ' (min ' + Math.min(...col('corr')).toFixed(5) + ')',
    'depth median ' + median(col('depthMedianPct')).toFixed(2) + '% (max ' + Math.max(...col('depthMedianPct')).toFixed(2) + '%)',
    'depth p95 ' + median(col('depthP95Pct')).toFixed(1) + '% (max ' + Math.max(...col('depthP95Pct')).toFixed(1) + '%)',
    'blur median ' + median(col('blurMedianPx')).toFixed(3) + ' px (max ' + Math.max(...col('blurMedianPx')).toFixed(2) + ')',
    times.length ? 'node ms median ' + median(times) : '', mine.every(r => r.finite) ? '' : 'NON-FINITE OUTPUT');
}
