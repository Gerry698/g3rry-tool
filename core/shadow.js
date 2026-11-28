// The sun's height above the horizon, read off a photograph: either from the sun itself, or from an upright thing and
// the shadow it throws on level ground. Only geometry: a focal length, where the horizon crosses the frame, and the
// marked points. No depth network is involved, so there is no scale to get wrong: a height over a shadow length is a
// ratio.
import { lens, upFromHorizon, dot, normalize } from './camera.js';

const deg = 180 / Math.PI;
const ray = (camera, width, height, p) => camera.ray(p[0] * width - .5, p[1] * height - .5);

// Angle of the direction through a point above the level plane, in degrees. `dip` lowers the result when the marked
// horizon is a sea horizon seen from a height (it lies below the true horizontal).
export function altitudeOfPoint(focal35, width, height, horizon, point, dip = 0) {
  const camera = lens(focal35, width, height), up = upFromHorizon(camera, horizon, width, height);
  return Math.asin(dot(normalize(ray(camera, width, height, point)), up)) * deg - dip;
}

// How far the visible sea horizon lies below the horizontal for an eye `metres` above the water: 1.76 arcminutes per
// root metre, the navigator's figure, which includes average refraction.
export const seaDip = metres => 1.76 / 60 * Math.sqrt(Math.max(0, metres));

// base, top: the foot and the tip of something upright; tip: where its shadow ends on the ground. Fractions of the frame.
// -> { altitude, bearing }: the sun's altitude in degrees, and its direction relative to where the camera points
// (degrees, positive to the right), or null when the points do not describe a shadow on the ground in front of the lens.
export function altitudeFromShadow(focal35, width, height, horizon, base, top, tip) {
  const camera = lens(focal35, width, height), up = upFromHorizon(camera, horizon, width, height);
  // Level ground one unit below the lens: the scale cancels.
  const onGround = p => { const d = ray(camera, width, height, p), k = dot(up, d); return k < -1e-6 ? d.map(v => v / -k) : null; };
  const B = onGround(base), S = onGround(tip);
  if (!B || !S) return null;
  // The upright thing is the line B + t*up; its tip is where that line passes closest to the ray through `top`.
  const d = normalize(ray(camera, width, height, top)), bu = dot(B, up), bd = dot(B, d), ud = dot(up, d);
  const t = (bd * ud - bu) / (1 - ud * ud);
  const shadow = [S[0] - B[0], S[1] - B[1], S[2] - B[2]], length = Math.hypot(...shadow);
  if (!(t > 0) || !(length > 0)) return null;
  // Toward the sun is from the shadow's end back to the foot. Compare with the camera's forward direction on the ground.
  const forward = [0, 0, -1], level = v => { const k = dot(v, up); return normalize([v[0] - k * up[0], v[1] - k * up[1], v[2] - k * up[2]]); };
  const f = level(forward), toSun = level(shadow.map(v => -v)), right = [f[1] * up[2] - f[2] * up[1], f[2] * up[0] - f[0] * up[2], f[0] * up[1] - f[1] * up[0]];
  return { altitude: Math.atan2(t, length) * deg, bearing: Math.atan2(dot(toSun, right), dot(toSun, f)) * deg };
}

// The uncertainty of either reading, by jittering the marked points: `sigma` is how far off a mark may be, as a fraction
// of the frame's long side (0.003 is three pixels in a thousand). The horizon gets the same treatment.
// `measure(horizon, points)` returns a number or null. -> { value, lo, hi } (median and the central 80%), or null.
export function withUncertainty(measure, horizon, points, sigma = .003, width = 1, height = 1, samples = 400) {
  let seed = 12345;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const gauss = () => Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());
  const long = Math.max(width, height), sx = sigma * long / width, sy = sigma * long / height;
  const value = measure(horizon, points);
  if (value == null || Number.isNaN(value)) return null;
  const values = [];
  for (let i = 0; i < samples; i++) {
    const v = measure([horizon[0] + gauss() * sy, horizon[1] + gauss() * sy], points.map(p => [p[0] + gauss() * sx, p[1] + gauss() * sy]));
    if (v != null && !Number.isNaN(v)) values.push(v);
  }
  if (values.length < samples / 2) return null;
  values.sort((a, b) => a - b);
  return { value, lo: values[Math.floor(values.length * .1)], hi: values[Math.floor(values.length * .9)] };
}
