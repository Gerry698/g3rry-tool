// Distances from one photograph, with a range.
// A visitor says a few things they know (this is a standing person; the horizon is here and I held the camera at chest
// height; that point is 5 m away; this is sky). Those become the anchors of the fit in fit.js. Leaving each one out in
// turn and seeing how well the others predict it gives the range that goes with every reading.
import { lens } from './camera.js';
import { fitScene, medianAt, edgeAwareField, balance } from './fit.js';
import { groundAnchors } from './scene.js';

// How high the lens usually is above the ground, in metres. Rounded working values, not measurements: standing eye
// height has a median of 1.64 m (men) and 1.52 m (women) in ANSUR II; a camera held at the chest sits about 0.3 m lower.
export const LENS_HEIGHTS = { standing: 1.6, chest: 1.3, seated: 1.1, low: .3 };

// Things whose size most people can name, in metres. Working values the visitor sees and can change, not measurements:
// doors are 1.98 to 2.04 m in the common UK and US standards; the others are round figures for a typical case, with
// their sources and spread in the README (a man rather than a woman, an EU-sized car, a dwelling's storey).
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

// How far along a ground plane its samples count as anchors, in lens heights (see buildAnchors).
export const GROUND_REACH = 30;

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
    // A ground plane is exact underfoot and worthless at the horizon: its distance is height / (angle below the
    // horizon), so a horizon set 0.25 degree off (five pixels in a thousand on a phone's main camera) is a 15% error
    // at 34 lens heights and grows in proportion beyond. Samples farther than GROUND_REACH lens heights are not used.
    else if (action.type === 'ground') ground = (groundAnchors({ ground: action, far }, camera, width, height) || []).filter(p => p.z <= GROUND_REACH * action.height).map(p => ({ ...p, group }));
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
//   worst       index of the action that disagrees most with the rest, when status is 'conflict'
//   on a grid `looScale` times coarser (result.reduced), what readAt needs to judge one reading:
//   steep       how fast the curve turns relative depth into distance there
//   hold, carried, carriedD   how strongly measured points reach the spot, the distance they carry, and their relative depth
//   anchorLogs  the distances the model was told (log metres, sorted)
export function measure({ D, rgb, width, height, focal35, actions, far, looScale = 2, space = 'disparity' }) {
  // A model that outputs depth (larger = farther) is read as inverse depth, so everything below sees one convention.
  if (space === 'depth') D = Float32Array.from(D, v => v > 0 && Number.isFinite(v) ? 1 / v : 0);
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
  const result = { status: count < 2 ? 'shape' : 'ok', camera, far, D, logZ: fit.logZ, groups, span, sigma: NaN, reduced: null, worst: -1, width, height, focal35 };
  if (count < 2) return result;

  // Do the anchors agree with one another? On a grid `looScale` times coarser each is left out in turn, the model
  // refitted, and the left-out anchor predicted from the rest. This is what catches a wrong anchor (a typo, a wrong
  // object); how far each single reading can be trusted is decided per spot in readAt.
  const small = reduce(D, rgb, width, height, looScale), scaled = list => list && list.map(p => ({ ...p, x: p.x / looScale, y: p.y / looScale }));
  const run = skip => fitScene({ ...small, far, snap: false, anchors: scaled(built.anchors.filter(p => p.group !== skip)), ground: scaled(built.ground && built.ground.filter(p => p.group !== skip)) }).logZ;
  // Leaving one of only two anchors out would test a one-anchor model, which is not the model in use. So with two
  // anchors the overall figure is a fixed prior instead (see PRIOR_SIGMA).
  const measured = groups.map((g, i) => g.samples && actions[i].type !== 'sky' ? i : -1).filter(i => i >= 0);
  if (measured.length >= 3) {
    for (const group of measured) {
      const without = run(group);
      groups[group].loo = median(samplesOf(group).map(p => medianAt(without, small.width, small.height, p.x / looScale, p.y / looScale, 1) - Math.log(p.z)));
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
  const interpolate = edgeAwareField(small.rgb, small.D, small.width, small.height), cells = small.width * small.height;
  result.reduced = { width: small.width, height: small.height, scale: looScale };

  // The second way to a distance: what the visitor said about a thing holds for the rest of that thing. Each measured
  // point's distance is carried along the surface it sits on (the same edge-aware interpolation, normalised, so the
  // value is a weighted mean of the anchors that reach a spot and `hold` says how strongly any of them does). The
  // relative depth of those anchors is carried the same way: a spot whose own relative depth is far from it is not on
  // the same thing, however well connected it looks. Ground samples are not carried: the plane's distance changes
  // along it, and a far island does not stand at the distance of the near water.
  const sortedD = Float32Array.from(small.D).sort(), dScale = Math.max(1e-9, sortedD[Math.floor(cells * .99)] - sortedD[Math.floor(cells * .01)]);
  const points = scaled(fit.used.filter(p => p.kind === 'point')).map(p => ({ ...p, weight: 1 }));
  const hold = new Float32Array(cells), carried = new Float32Array(cells).fill(NaN), carriedD = new Float32Array(cells).fill(NaN);
  if (points.length) {
    const meanLog = points.reduce((s, p) => s + Math.log(p.z), 0) / points.length, meanD = points.reduce((s, p) => s + p.d, 0) / points.length;
    const weight = interpolate(points, points.map(() => 1)), ofLog = interpolate(points, points.map(p => Math.log(p.z) - meanLog)), ofD = interpolate(points, points.map(p => (p.d - meanD) / dScale));
    for (let y = 0; y < small.height; y++) for (let x = 0; x < small.width; x++) {
      const i = y * small.width + x, w = weight(x, y);
      hold[i] = Math.max(0, Math.min(1, w));
      if (w > 1e-4) { carried[i] = meanLog + ofLog(x, y) / w; carriedD[i] = meanD + ofD(x, y) / w * dScale; }
    }
  }
  // How steep the curve is at each spot: half the change in log distance when relative depth moves by 1% of its range
  // either way. Where this is large, the network's own noise decides the reading (see readAt).
  const steep = new Float32Array(cells), logFar = Math.log(far), delta = .01 * dScale, at = d => Math.min(logFar, fit.curve(d));
  for (let i = 0; i < cells; i++) steep[i] = Math.abs(at(small.D[i] - delta) - at(small.D[i] + delta)) / 2;
  // What the curve makes of the difference in relative depth between a spot and the anchors carried to it: how many
  // times farther or nearer than them the spot is, in log distance.
  const apart = new Float32Array(cells);
  for (let i = 0; i < cells; i++) apart[i] = Number.isFinite(carriedD[i]) ? at(small.D[i]) - at(carriedD[i]) : 0;
  // The distances the model was told about (log metres, sorted; a ground plane contributes a spread of them). A reading
  // far from all of them, in log distance, rests on the network's sense of proportion alone.
  const told = Float64Array.from(kept, p => Math.log(p.z)).sort(), anchorLogs = told.length > 64 ? Float64Array.from({ length: 64 }, (_, k) => told[Math.floor(k / 63 * (told.length - 1))]) : told;
  Object.assign(result, { hold, carried, carriedD, steep, apart, dScale, dLow: sortedD[Math.floor(cells * .01)], anchorLogs });
  // Anchors that contradict one another by more than a factor of two cannot support a number.
  if (result.sigma > Math.log(2)) { result.status = 'conflict'; result.worst = groups.reduce((best, g, i) => Number.isFinite(g.loo) && (best < 0 || Math.abs(g.loo) > Math.abs(groups[best].loo)) ? i : best, -1); }
  return result;
}

// With two anchors there is nothing to cross-check them against, so their agreement is taken as 30% (in log distance).
// It only decides whether the anchors are in conflict; the range of a reading comes from readAt.
export const PRIOR_SIGMA = .3;
// A reading whose range is wider than this factor either way is shown as a range only, without a central figure.
export const FIRM = 1.6;
// The range is this many standard deviations either way: meant to hold at least four times in five.
export const RANGE = 1.3;
// How wrong each of the two estimates turns out to be, as a standard deviation in log distance. Fitted (as a Laplace
// scale, which the tails call for) on the DIODE outdoor validation scans with 2, 3 and 4 simulated anchors, on half of
// the images, checked on the other half and on the indoor scans (cli/bench-measure.mjs; README, "What was measured").
// Not fitted on the five surveyed photographs, which stay the held-out gate.
//   the curve:   base^2 + (steep * how steep the curve is there)^2 + (away * log distance to the nearest anchor)^2
//   a carried anchor: base^2 + thin / hold + (apart * how many times farther or nearer the curve puts the spot than
//                the anchor, in log distance, less the part of that gap which is within the network's noise)^2
const CURVE = { base: .075, steep: 1, away: .8 }, CARRY = { base: .05, thin: 3.2e-4, apart: 1.3 };
// A gap in relative depth below this share of its range is the network's noise, not a difference in distance: far
// things are told apart by so little that the curve would turn noise into kilometres.
const NOISE = .02;
// Both estimates lean on the same anchors, so joining them never claims better than this.
const FLOOR = .06;

// A reading at fractions (u, v): the distance and the range that goes with it.
// Two estimates are joined, each weighted by how much it can be trusted at that spot:
//   the curve    relative depth through the fitted curve. Good where the curve is flat and an anchor is near in
//                distance; poor where a small change in relative depth is a large change in distance (far things), and
//                when the spot is many times nearer or farther than anything the visitor measured.
//   the anchor   the distance of the measured points that reach the spot along its surface. Good on the thing an
//                anchor sits on, at any distance; worthless across an edge or on a thing at another relative depth.
// Where they disagree and neither clearly wins, the range widens to span both.
export function readAt(result, u, v) {
  const { width, height, logZ, reduced } = result;
  const x = Math.min(width - 1, Math.max(0, u * width)), y = Math.min(height - 1, Math.max(0, v * height));
  const curve = medianAt(logZ, width, height, x, y, 2);
  if (!(result.status === 'ok')) return { z: Math.exp(curve), lo: NaN, hi: NaN, half: NaN, where: 'unknown', firm: false, atFar: Math.exp(curve) >= result.far * .98 };
  const cell = Math.min(reduced.height - 1, Math.floor(y / reduced.scale)) * reduced.width + Math.min(reduced.width - 1, Math.floor(x / reduced.scale));
  // Where the spot sits relative to the anchors: 'beyond' the farthest, 'before' the nearest, or 'inside' their span.
  const d = medianAt(result.D, width, height, x, y, 2), { span } = result;
  const where = !span ? 'unknown' : d < span.dFar - span.tolerance ? 'beyond' : d > span.dNear + span.tolerance ? 'before' : 'inside';
  let away = Infinity;
  for (const a of result.anchorLogs) away = Math.min(away, Math.abs(curve - a));
  const steep = result.steep[cell], hold = result.hold[cell], carried = result.carried[cell], gap = (d - result.carriedD[cell]) / result.dScale;
  const s1 = Math.hypot(CURVE.base, CURVE.steep * steep, CURVE.away * away);
  let log = curve, s = s1, source = 'curve';
  if (hold > 0 && Number.isFinite(carried)) {
    const real = Math.max(0, 1 - NOISE / Math.max(1e-9, Math.abs(gap))), s2 = Math.sqrt(CARRY.base ** 2 + CARRY.thin / Math.max(1e-4, hold) + (CARRY.apart * result.apart[cell] * real) ** 2), w1 = 1 / (s1 * s1), w2 = 1 / (s2 * s2), share = w2 / (w1 + w2);
    log = curve + share * (carried - curve);
    s = Math.sqrt(Math.max(FLOOR * FLOOR, 1 / (w1 + w2)) + share * (1 - share) * (carried - curve) ** 2);
    if (share > .5) source = 'anchor';
  }
  // Sky, or anything the curve puts at the far limit, unless a measured point claims the spot.
  const atFar = source === 'curve' && Math.exp(curve) >= result.far * .98;
  if (atFar) { log = curve; s = s1; }
  const half = Math.max(.1, RANGE * s), z = Math.exp(log);
  return { z, lo: z * Math.exp(-half), hi: z * Math.exp(half), half, where, source, firm: !atFar && half <= Math.log(FIRM), bound: where === 'beyond' ? span.zFar : where === 'before' ? span.zNear : NaN, atFar,
    parts: { sigma: result.sigma, steep, hold, carried, gap, apart: result.apart[cell], curve, away, rise: (d - result.dLow) / result.dScale } };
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
