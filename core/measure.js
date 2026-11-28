// Distances from one photograph, with a range.
// A visitor says a few things they know (this is a standing person; the horizon is here and I held the camera at chest
// height; that point is 5 m away; this is sky). Those become the anchors of the fit in fit.js. Leaving each one out in
// turn and seeing how well the others predict it gives the range that goes with every reading.
import { lens } from './camera.js';
import { fitScene, medianAt, edgeAwareField, balance } from './fit.js';
import { groundAnchors } from './scene.js';

// How high the lens usually is above the ground, in metres. Rounded working values, not measurements: eye level of an
// adult of average stature is about 1.5 to 1.65 m; a camera held at the chest sits about 0.3 m lower.
export const LENS_HEIGHTS = { standing: 1.6, chest: 1.3, seated: 1.1, low: .3 };

// Things whose size most people can name, in metres. Working values the visitor sees and can change, not measurements:
// doors are 1.98 to 2.04 m in the common UK and US standards; the others are round figures for a typical case.
export const PRESETS = { adult: 1.7, door: 2, carLength: 4.5, carHeight: 1.5, storey: 3 };

// Depth along the optical axis of something `size` metres long that spans from a to b (fractions of the frame),
// assumed to lie parallel to the sensor (a standing person, a door seen roughly square-on).
export function distanceFromSize(camera, a, b, size) {
  return size / Math.hypot((a[0] - b[0]) * 2 * camera.tanX, (a[1] - b[1]) * 2 * camera.tanY);
}

// The 3-D position (metres; x right, y up, z toward the viewer) of the pixel at fractions (u, v) and axial depth z.
export function position(camera, u, v, z) {
  return [(u * 2 - 1) * camera.tanX * z, (1 - v * 2) * camera.tanY * z, -z];
}

// actions -> the anchors fit.js consumes, each tagged with the index of the action it came from.
//   { type: 'size', a: [u, v], b: [u, v], size }       a thing of known length between two points
//   { type: 'distance', at: [u, v], z }                a point at a known distance
//   { type: 'ground', horizon: [left, right], height } the horizon and the lens height above level ground
//   { type: 'sky', at: [u, v] }                        sky, or anything at the far limit
export function buildAnchors(actions, camera, width, height, far) {
  const anchors = [];
  let ground = null;
  actions.forEach((action, group) => {
    if (action.type === 'size') {
      const z = distanceFromSize(camera, action.a, action.b, action.size);
      // Three samples along the thing, away from its ends where the background shows.
      for (const t of [.3, .5, .7]) anchors.push({ x: (action.a[0] + (action.b[0] - action.a[0]) * t) * width, y: (action.a[1] + (action.b[1] - action.a[1]) * t) * height, z, kind: 'point', group });
    } else if (action.type === 'distance') anchors.push({ x: action.at[0] * width, y: action.at[1] * height, z: action.z, kind: 'point', group });
    else if (action.type === 'sky') anchors.push({ x: action.at[0] * width, y: action.at[1] * height, z: far, kind: 'box', group });
    else if (action.type === 'ground') ground = (groundAnchors({ ground: action, far }, camera, width, height) || []).map(p => ({ ...p, group }));
  });
  return { anchors, ground: ground && ground.length ? ground : null };
}

// The far limit when the visitor gives none: well beyond the farthest thing they named.
export function defaultFar(actions, camera) {
  const known = actions.map(a => a.type === 'size' ? distanceFromSize(camera, a.a, a.b, a.size) : a.type === 'distance' ? a.z : 0).filter(Boolean);
  return Math.min(30000, Math.max(300, 40 * Math.max(0, ...known)));
}

function reduce(D, rgb, width, height, s) {
  const w = Math.ceil(width / s), h = Math.ceil(height / s), d = new Float32Array(w * h), c = new Float32Array(w * h * 3), n = new Float32Array(w * h);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = Math.floor(y / s) * w + Math.floor(x / s), j = y * width + x;
    d[i] += D[j]; c[i * 3] += rgb[j * 3]; c[i * 3 + 1] += rgb[j * 3 + 1]; c[i * 3 + 2] += rgb[j * 3 + 2]; n[i]++;
  }
  for (let i = 0; i < w * h; i++) { d[i] /= n[i]; c[i * 3] /= n[i]; c[i * 3 + 1] /= n[i]; c[i * 3 + 2] /= n[i]; }
  return { D: d, rgb: c, width: w, height: h };
}

// The whole measurement.
//   D, rgb, width, height   relative depth and the photograph at the working resolution
//   focal35                 35 mm-equivalent focal length
//   actions                 what the visitor marked (see buildAnchors)
//   far                     optional far limit in metres
// Returns
//   status      'ok' | 'shape' (fewer than two anchors: the model has a shape but no trustworthy scale) | 'conflict'
//   logZ        log depth per pixel (metres along the optical axis)
//   groups      per action: { z (what it claims, median), residual (model - claim, log), loo (prediction error with it left out, log) }
//   span        the range of relative depth, and of distance, the anchors cover
//   sigma       RMS of the leave-one-out errors: how well the anchors predict one another (a fixed prior with two anchors)
//   spread      per pixel of a reduced grid: how much the model moves there when an anchor is dropped or the far limit moved
//   worst       index of the action that disagrees most with the rest, when status is 'conflict'
export function measure({ D, rgb, width, height, focal35, actions, far, looScale = 2, farFactor }) {
  // A far limit the visitor gave is taken to be good within a factor of two; the default guess, within a factor of five.
  farFactor = farFactor || (far ? 2 : 5);
  const camera = lens(focal35, width, height);
  far = far || defaultFar(actions, camera);
  const built = buildAnchors(actions, camera, width, height, far);
  const count = new Set([...built.anchors, ...(built.ground || [])].map(p => p.group)).size;
  if (!count) return { status: 'empty', camera, far };
  const fit = fitScene({ D, rgb, width, height, anchors: built.anchors, ground: built.ground, far });
  const samplesOf = group => [...built.anchors, ...(built.ground || [])].filter(p => p.group === group);
  const median = list => { const s = list.slice().sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };
  const groups = actions.map((action, group) => {
    const samples = samplesOf(group);
    if (!samples.length) return { z: NaN, residual: NaN, loo: NaN, samples: 0 };
    return { z: median(samples.map(p => p.z)), samples: samples.length, loo: NaN,
      residual: median(samples.map(p => medianAt(fit.logZ, width, height, p.x, p.y, 2) - Math.log(p.z))) };
  });
  // The span of relative depth the anchors cover. Between the nearest and the farthest anchor the model interpolates;
  // outside it extrapolates, and a depth network's relative depth says little about how far "farther" is. So readings
  // outside the span are given as "nearer than" or "farther than" the anchor at that end, not as a figure.
  const kept = fit.used.filter(p => p.kind !== 'box'), ds = kept.map(p => p.d);
  const span = kept.length ? { dFar: Math.min(...ds), dNear: Math.max(...ds), zFar: Math.max(...kept.map(p => p.z)), zNear: Math.min(...kept.map(p => p.z)) } : null;
  if (span) span.tolerance = .05 * (span.dNear - span.dFar);
  const result = { status: count < 2 ? 'shape' : 'ok', camera, far, D, logZ: fit.logZ, groups, span, sigma: NaN, spread: null, reduced: null, worst: -1, width, height, focal35 };
  if (count < 2) return result;

  // How much the model can be trusted, on a grid `looScale` times coarser (a range does not need the fine detail).
  // Every assumption is removed or moved in turn and the model refitted: each anchor is left out, and the far limit,
  // which nobody measured, is moved by a factor of `farFactor` both ways. Where the refits agree the reading is firm;
  // where they scatter (typically beyond the farthest anchor) it is not, and the range says so.
  const small = reduce(D, rgb, width, height, looScale), scaled = list => list && list.map(p => ({ ...p, x: p.x / looScale, y: p.y / looScale }));
  const run = (skip, limit = far) => fitScene({ ...small, far: limit, snap: false,
    anchors: scaled(built.anchors.filter(p => p.group !== skip)).map(p => p.kind === 'box' ? { ...p, z: limit } : p), ground: scaled(built.ground && built.ground.filter(p => p.group !== skip)) }).logZ;
  const whole = run(-1), spread = new Float32Array(small.width * small.height);
  const widen = other => { for (let i = 0; i < spread.length; i++) { const d = Math.abs(other[i] - whole[i]); if (d > spread[i]) spread[i] = d; } };
  widen(run(-1, far * farFactor)); widen(run(-1, Math.max(far / farFactor, 50)));
  // Leaving one of only two anchors out would test a one-anchor model, which is not the model in use. So with two
  // anchors the overall figure is a fixed prior instead (see PRIOR_SIGMA).
  const measured = groups.map((g, i) => g.samples && actions[i].type !== 'sky' ? i : -1).filter(i => i >= 0);
  if (measured.length >= 3) {
    for (const group of measured) {
      const without = run(group);
      groups[group].loo = median(samplesOf(group).map(p => medianAt(without, small.width, small.height, p.x / looScale, p.y / looScale, 1) - Math.log(p.z)));
      widen(without);
    }
    // Only an anchor that lies between the others (in relative depth) is a fair test of them: predicting the nearest or
    // the farthest one from the rest is the extrapolation this tool does not claim to do.
    const errors = measured.filter(group => {
      const mine = samplesOf(group).map(p => p.d), others = kept.filter(p => p.group !== group).map(p => p.d), at = median(mine);
      return others.length && at >= Math.min(...others) && at <= Math.max(...others);
    }).map(group => groups[group].loo).filter(Number.isFinite);
    for (const group of measured) groups[group].tested = false;
    result.sigma = errors.length ? Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / errors.length) : PRIOR_SIGMA;
    result.tested = errors.length;
  } else result.sigma = PRIOR_SIGMA;
  // How far each anchor's word carries: 1 at an anchor and across the smooth surface it sits on, falling toward 0 across
  // edges in colour or relative depth and with distance. Where nothing reaches, the model is the bare curve, and the
  // network's relative depth is known to stray from any single curve (see BEND).
  const carry = edgeAwareField(small.rgb, small.D, small.width, small.height)(balance(scaled(fit.used)), fit.used.map(() => 1));
  const reach = new Float32Array(small.width * small.height);
  for (let y = 0; y < small.height; y++) for (let x = 0; x < small.width; x++) reach[y * small.width + x] = Math.max(0, Math.min(1, carry(x, y)));
  result.spread = spread; result.reach = reach; result.reduced = { width: small.width, height: small.height, scale: looScale };
  // Anchors that contradict one another by more than a factor of two cannot support a number.
  if (result.sigma > Math.log(2)) { result.status = 'conflict'; result.worst = groups.reduce((best, g, i) => Number.isFinite(g.loo) && (best < 0 || Math.abs(g.loo) > Math.abs(groups[best].loo)) ? i : best, -1); }
  return result;
}

// With two anchors there is nothing to cross-check them against, so the overall uncertainty is taken as 30% (in log
// distance): about twice the median error two-point calibration showed against hand-built models of 18 photographs.
export const PRIOR_SIGMA = .3;
// How far the network's relative depth strays from one curve per photograph, in log distance (a factor of 2.6): the RMS of
// the correction that the five golden photographs with a dense survey needed. Applied in full where no anchor reaches.
// It was measured on the same five photographs the gate uses, so the gate's coverage figure is not independent of it.
export const BEND = .96;
// A reading whose range is wider than this factor either way is shown as a range only, without a central figure.
export const FIRM = 2.5;

// A reading at fractions (u, v): the distance and the range that goes with it.
// The half-width (in log distance) joins what the anchors disagree about overall with how much this particular spot
// moves when an anchor is dropped and with how little of any anchor reaches it, times 1.3: the range is meant to hold four times in five, not always.
export function readAt(result, u, v) {
  const { width, height, logZ, reduced, spread, sigma } = result;
  const x = Math.min(width - 1, Math.max(0, u * width)), y = Math.min(height - 1, Math.max(0, v * height));
  const z = Math.exp(medianAt(logZ, width, height, x, y, 2));
  if (!(result.status === 'ok')) return { z, lo: NaN, hi: NaN, half: NaN, where: 'unknown', firm: false, atFar: z >= result.far * .98 };
  const local = spread ? spread[Math.min(reduced.height - 1, Math.floor(y / reduced.scale)) * reduced.width + Math.min(reduced.width - 1, Math.floor(x / reduced.scale))] : 0;
  const cell = Math.min(reduced.height - 1, Math.floor(y / reduced.scale)) * reduced.width + Math.min(reduced.width - 1, Math.floor(x / reduced.scale));
  const half = Math.max(.1, 1.3 * Math.hypot(sigma, local, BEND * (1 - (result.reach ? result.reach[cell] : 1))));
  // Where the spot sits relative to the anchors: 'beyond' the farthest, 'before' the nearest, or 'inside' their span.
  const d = medianAt(result.D, width, height, x, y, 2), { span } = result;
  const where = !span ? 'unknown' : d < span.dFar - span.tolerance ? 'beyond' : d > span.dNear + span.tolerance ? 'before' : 'inside';
  return { z, lo: z * Math.exp(-half), hi: z * Math.exp(half), half, where, firm: where === 'inside' && half <= Math.log(FIRM), bound: where === 'beyond' ? span.zFar : where === 'before' ? span.zNear : NaN, atFar: z >= result.far * .98 };
}

// The straight-line distance between two readings, with the range their own ranges imply.
// sameDepth: treat both ends as lying at the depth of the first point (the size of one upright thing, measured from
// where it stands), instead of each at its own depth (the gap between two things).
export function between(result, a, b, sameDepth = false) {
  const { camera } = result, ra = readAt(result, a[0], a[1]), rb = sameDepth ? ra : readAt(result, b[0], b[1]);
  const length = (za, zb) => { const p = position(camera, a[0], a[1], za), q = position(camera, b[0], b[1], zb); return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); };
  const value = length(ra.z, rb.z);
  const firm = ra.firm && rb.firm;
  if (!Number.isFinite(ra.lo)) return { value, lo: NaN, hi: NaN, firm: false, ends: [ra, rb] };
  // The two ends share most of their error (the scale of the whole model), so they move together.
  const candidates = sameDepth ? [length(ra.lo, rb.lo), length(ra.hi, rb.hi)] : [length(ra.lo, rb.lo), length(ra.hi, rb.hi), length(ra.lo, rb.hi), length(ra.hi, rb.lo)];
  return { value, lo: Math.min(value, ...candidates), hi: Math.max(value, ...candidates), firm, ends: [ra, rb] };
}

// Round distances for contour lines: 1, 2, 5, 10, 20, 50, ... covering the model's range.
export function contourLevels(near, far) {
  const levels = [];
  for (let decade = Math.pow(10, Math.floor(Math.log10(Math.max(near, .01)))); decade <= far; decade *= 10) for (const m of [1, 2, 5]) { const level = m * decade; if (level > near && level < far) levels.push(+level.toPrecision(1)); }
  return levels;
}
