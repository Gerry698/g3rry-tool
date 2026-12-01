// Where infinity lies in the network's disparity.
// The network gives disparity up to a scale and a shift: d = a / z + d0. The blur renderer needs inverse depth with its
// true zero (blur is linear in |1/z - 1/z_focus| / (1/z_focus)), so it needs d0. Taking the farthest things in the frame
// as infinitely far (d0 = the map's low end) is right only when the frame shows sky; indoors it drew the blur 2 to 7
// times too strong on DIODE (laser ground truth), 1.4 times outdoors.
//
// A shift of disparity maps planes to planes but changes the angles between them. With the focal length known, the true
// zero is the one under which the scene's surfaces meet at right angles: floors and walls, tables, facades. For a plane
// fitted to the map as d = d_c + gx X + gy Y (X, Y in pixels from the frame's centre, f the focal length in pixels) the
// normal under a zero d0 is (f gx, f gy, d_c - d0), so two planes are perpendicular when
//   f^2 (gx1 gx2 + gy1 gy2) + (d_c1 - d0)(d_c2 - d0) = 0,
// a quadratic in d0. Every pair of flat patches votes with its roots; pairs on one plane, or on parallel planes, have
// no real root and cast no vote. The most voted zero wins. Scenes without flat surfaces at right angles (trees, hills,
// close-ups) give few votes and fall back on a prior from DIODE.
import { resample } from './fit.js';

// The zero as t = (d0 - lo) / (hi - lo), lo and hi the map's 0.5% and 99.9% quantiles. The farthest thing is then
// (1 - t) / -t times as far as the nearest: t = 0 says infinitely far, -0.1 eleven times, -0.35 four times, -1 twice.
// The prior: medians of the laser-fitted zero on DIODE (cli/bench-zero.mjs), for maps that show sky (something at the
// network's floor of exactly zero) and maps that do not.
export const ZERO_PRIOR = { sky: -.10, open: -.37 };
const LONG = 192, CELL = 12, FLAT = .003, MIN_VOTES = 50, BIN = .05, LOWEST = -4;

// The map's low and high ends, and whether it shows sky.
export function mapRange(D) {
  const sorted = Float32Array.from(D).sort(), lo = sorted[Math.floor(sorted.length * .005)], hi = sorted[Math.floor(sorted.length * .999)];
  return { lo, hi, sky: lo <= 1e-3 * (hi - lo) };
}

// -> { t, from: 'planes' | 'prior', votes, patches }
export function findZero(D, width, height, fx, range = mapRange(D)) {
  const { lo, hi, sky } = range, span = hi - lo || 1, k = LONG / Math.max(width, height), w = Math.max(CELL, Math.round(width * k)), h = Math.max(CELL, Math.round(height * k));
  const d = resample(D, width, height, w, h), f = fx * w / width, patches = [];
  for (let y0 = 0; y0 + CELL <= h; y0 += CELL) for (let x0 = 0; x0 + CELL <= w; x0 += CELL) {
    let n = 0, mean = 0, mx = 0, my = 0;
    for (let y = y0; y < y0 + CELL; y++) for (let x = x0; x < x0 + CELL; x++) { mean += d[y * w + x]; mx += x; my += y; n++; }
    mean /= n; mx /= n; my /= n;
    let sxv = 0, syv = 0, sxx = 0, syy = 0;
    for (let y = y0; y < y0 + CELL; y++) for (let x = x0; x < x0 + CELL; x++) { const v = d[y * w + x] - mean; sxv += (x - mx) * v; syv += (y - my) * v; sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
    const gx = sxv / sxx, gy = syv / syy;
    let residual = 0;
    for (let y = y0; y < y0 + CELL; y++) for (let x = x0; x < x0 + CELL; x++) residual += (d[y * w + x] - mean - gx * (x - mx) - gy * (y - my)) ** 2;
    // Flat patches only, and not the sky or the far end of the map.
    if (Math.sqrt(residual / n) > FLAT * span || mean <= lo) continue;
    patches.push({ mean, gx, gy, c: mean - (mx + .5 - w / 2) * gx - (my + .5 - h / 2) * gy });
  }
  const bins = new Float64Array(Math.round(-LOWEST / BIN) + 3);
  let votes = 0;
  for (let i = 0; i < patches.length; i++) for (let j = i + 1; j < patches.length; j++) {
    const a = patches[i], b = patches[j], disc = (a.c - b.c) ** 2 - 4 * f * f * (a.gx * b.gx + a.gy * b.gy);
    if (disc < 0) continue;
    for (const root of [(a.c + b.c - Math.sqrt(disc)) / 2, (a.c + b.c + Math.sqrt(disc)) / 2]) {
      // Both patches must lie in front of the camera under that zero; a zero above the map's low end would put the
      // farthest things behind it.
      if (root >= Math.min(a.mean, b.mean) || root > lo + .05 * span) continue;
      const at = Math.round(((root - lo) / span - LOWEST) / BIN);
      if (at >= 0 && at < bins.length) { bins[at]++; votes++; }
    }
  }
  if (votes < MIN_VOTES) return { t: sky ? ZERO_PRIOR.sky : ZERO_PRIOR.open, from: 'prior', votes, patches: patches.length };
  let best = 0, bestScore = -1;
  for (let i = 0; i < bins.length; i++) { const score = (bins[i - 1] || 0) + 2 * bins[i] + (bins[i + 1] || 0); if (score > bestScore) { bestScore = score; best = i; } }
  return { t: Math.min(0, best * BIN + LOWEST), from: 'planes', votes, patches: patches.length };
}
