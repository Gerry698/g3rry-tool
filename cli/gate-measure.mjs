// Gate for the measuring tool: the five photographs of the golden set that a LiDAR survey covers.
// Each is measured the way a visitor would: at most four anchors, none of them the survey, the tool's own default far
// limit and default ground region. The survey is then used only as the reference:
//   error     |predicted / surveyed distance - 1| over the surveyed cells (median, 80th percentile)
//   coverage  share of surveyed cells whose distance falls inside the range the tool reports
// The anchors are the first four of each photograph's hand-written scene model (ground plane first). Caveat, stated in
// the output: for p12, p16, p17 and p18 the first named anchor's distance came from a camera station that was itself
// solved against the survey, so those four are not fully independent of it.
//   node cli/gate-measure.mjs [--dtype fp16] [--net 518]
import path from 'node:path';
import { site, loadSite, loadPhoto, network, develop } from './site.mjs';
import { resample, medianAt } from '../core/fit.js';
import { measure, readAt, FIRM } from '../core/measure.js';

const args = process.argv.slice(2), option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const dtype = option('dtype', 'fp32'), netLong = +option('net', 1022), limit = +option('anchors', 4);
const data = await loadSite(), ids = ['p07', 'p12', 'p16', 'p17', 'p18'];
const quantile = (list, q) => { const s = Float64Array.from(list).sort(); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

export function actionsFor(scene, limit) {
  const actions = [];
  // A horizon outside the frame cannot be dragged into place in the tool, so such a ground plane is not used.
  if (scene.ground && scene.ground.horizon.every(v => v >= 0 && v <= 1)) actions.push({ type: 'ground', horizon: scene.ground.horizon, height: scene.ground.height });
  for (const anchor of scene.anchors || []) {
    // p17's tower anchor sits in the opening of the tower, on sky (the site relies on the survey there). A visitor would
    // tap the tower itself, so that one anchor is moved onto its right leg.
    const at = anchor.box ? [(anchor.box[0] + anchor.box[2]) / 2, (anchor.box[1] + anchor.box[3]) / 2] : /north tower/.test(anchor.what || '') ? [.55, .45] : anchor.at;
    actions.push(/sky/i.test(anchor.what || '') ? { type: 'sky', at } : { type: 'distance', at, z: anchor.z, what: anchor.what });
  }
  return actions.slice(0, limit);
}

const all = { errors: [], covered: 0, cells: 0, firm: 0, firmCovered: 0 };
console.log('network ' + dtype + ' at ' + netLong + ' px, at most ' + limit + ' anchors');
for (const id of ids) {
  const scene = data.scenes[id], meta = data.lab.photos[id], photo = data.photos.find(item => item.id === id);
  const { bytes, rgb, width, height } = await loadPhoto(path.join(site, photo.source));
  const { net, netW, netH } = await network(bytes, width, height, { dtype, netLong });
  const D = resample(net, netW, netH, width, height), actions = actionsFor(scene, limit);
  const started = performance.now(), result = measure({ D, rgb, width, height, focal35: meta.focal, actions }), ms = performance.now() - started;
  // The reference: the survey cells the site's own pipeline kept for this photograph, i.e. those the photograph really
  // shows (it drops cells that something newer than the survey, or a passer-by, stands in front of).
  const survey = (await develop(data, id)).used.filter(p => p.kind === 'lidar');
  const errors = [], firmErrors = [];
  let firm = 0, firmCovered = 0, covered = 0, cells = 0, beyond = 0, beyondTrue = 0, before = 0;
  for (const cell of survey) {
    const reading = readAt(result, cell.x / width, cell.y / height), error = Math.abs(reading.z / cell.z - 1), inside = cell.z >= reading.lo && cell.z <= reading.hi;
    cells++; errors.push(error);
    if (inside) covered++;
    if (reading.firm) { firm++; firmErrors.push(error); if (inside) firmCovered++; }
    // "Farther than the farthest anchor" is itself a claim: count how often it holds (within 10%).
    if (reading.where === 'beyond') { beyond++; if (cell.z >= reading.bound * .9) beyondTrue++; }
    if (reading.where === 'before') before++;
  }
  all.firm += firm; all.firmCovered += firmCovered; all.cells += cells; all.covered += covered; all.errors.push(...firmErrors);
  const pct = (a, b) => b ? (a / b * 100).toFixed(1) + '%' : 'n/a';
  console.log(id, result.status, 'anchors [' + actions.map(a => a.type === 'ground' ? 'ground ' + a.height + ' m' : a.type === 'sky' ? 'sky' : a.type === 'size' ? a.size + ' m thing' : a.z + ' m').join(', ') + ']', 'far ' + Math.round(result.far),
    '| sigma ' + (Math.expm1(result.sigma) * 100).toFixed(0) + '%', 'loo [' + result.groups.map(g => Number.isFinite(g.loo) ? (Math.expm1(g.loo) * 100).toFixed(0) + '%' : '-').join(' ') + ']',
    '| ' + cells + ' cells, firm ' + pct(firm, cells) + ': error median ' + (firm ? (quantile(firmErrors, .5) * 100).toFixed(1) + '%' : 'n/a') + ', coverage ' + pct(firmCovered, firm),
    '| beyond the farthest anchor ' + pct(beyond, cells) + (beyond ? ' ("farther than" holds for ' + pct(beyondTrue, beyond) + ')' : '') + (before ? ', before the nearest ' + pct(before, cells) : ''),
    '| all cells: error median ' + (quantile(errors, .5) * 100).toFixed(1) + '%, coverage ' + pct(covered, cells), '| ' + Math.round(ms) + ' ms');
}
console.log('Pooled: ' + all.cells + ' cells, firm readings on ' + (all.firm / all.cells * 100).toFixed(1) + '%: error median ' + (quantile(all.errors, .5) * 100).toFixed(1) + '%, coverage ' + (all.firmCovered / all.firm * 100).toFixed(1) + '%; all cells coverage ' + (all.covered / all.cells * 100).toFixed(1) + '%');
console.log('Suggested bar: median error at most 20% and coverage at least 80%, per photograph. "firm" = readings the tool shows with a central figure (range within x/÷ ' + FIRM + ').');
