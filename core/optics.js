import { lens } from './camera.js';

// Thin-lens depth of field, in the units a photographer uses.
// Everything is expressed for the 35 mm-equivalent picture: a focal length that fixes the framing, and an equivalent
// f-number (f-number x crop factor) that fixes the blur. Two cameras with the same pair make the same picture from the
// same spot, whatever their sensors.

// Sensor formats a visitor can pick, by crop factor relative to the 36 x 24 mm frame.
export const FORMATS = [
  { id: 'phone', crop: 3.6 },     // a 1/1.3-inch main camera, about 9.8 mm wide
  { id: 'one-inch', crop: 2.7 },
  { id: 'm43', crop: 2 },
  { id: 'apsc', crop: 1.5 },
  { id: 'full', crop: 1 },
  { id: 'medium', crop: .79 }     // 44 x 33 mm
];

// Blur-circle diameter as a fraction of the frame's long side, for a point at `z` metres with the lens focused at `s`.
//   c = f^2 / (N (s - f)) * |z - s| / z, on a 36 mm-wide frame.
export function blurFraction(focal35, fNumberEq, s, z) {
  const f = focal35 / 1000;
  return s > f ? f * f / (fNumberEq * (s - f)) * Math.abs(z - s) / z / .036 : 0;
}

// The same in the form the renderer uses. With inverse depth u = 1/z, blur is linear in |u - u_s|:
//   c / long side = K * |u - u_s| / u_s,   K = f^2 / (N (s - f)) / 0.036
// so a relative inverse-depth map needs only the focus point's own value and one constant.
export function blurGain(focal35, fNumberEq, s) {
  const f = focal35 / 1000;
  return s > f ? f * f / (fNumberEq * (s - f)) / .036 : 0;
}

// Near and far limits of acceptable sharpness for a blur circle of `coc` (fraction of the long side; 1/1500 is the
// classic 0.024 mm on 36 mm, roughly 0.03 mm on the diagonal).
export function depthOfField(focal35, fNumberEq, s, coc = 1 / 1500) {
  const f = focal35 / 1000, H = f * f / (fNumberEq * coc * .036) + f;
  return { hyperfocal: H, near: s * (H - f) / (H + s - 2 * f), far: s < H ? s * (H - f) / (H - s) : Infinity };
}

// The focus distance at which the frame's height takes in `tall` metres of the scene: a framing a person can name turned
// into a distance for this lens and this frame's shape and orientation. Without a frame size, a 3:2 landscape frame.
export function subjectDistance(focal35, tall, width = 3, height = 2) {
  const s = tall / (2 * lens(focal35, width, height).tanY);
  return +s.toFixed(s < 1 ? 2 : 1);
}
// Framings offered next to the focus distance (the height of scene the frame takes in, metres). The first guess is a
// person from the waist up: 1.4 m * focal / 24 mm on a landscape frame (2.9 m at 50 mm, 1.5 m at 26 mm).
export const FRAMINGS = [['near', .3], ['face', .5], ['waist', 1.4], ['full', 2.2], ['group', 4]];
export const guessSubject = (focal35, width, height) => subjectDistance(focal35, 1.4, width, height);

// A phone or a camera, when the file does not say what lens made it.
export const TYPICAL = { phone: { focal35: 26, aperture: 1.8, crop: 3.6 }, camera: { focal35: 35, aperture: 4, crop: 1 } };

export const STOPS = [.95, 1.2, 1.4, 1.8, 2, 2.8, 4, 5.6, 8, 11, 16, 22];
