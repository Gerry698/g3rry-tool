// Camera geometry: pixel -> ray for a lens of a given focal length on a 36 x 24 mm frame, and a level ground plane.
// Pure functions; they run unchanged in Node and in the browser.

export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const normalize = a => { const l = Math.hypot(...a); return a.map(v => v / l); };

// `focal` is the 35 mm-equivalent focal length in millimetres. The frame's long side is the sensor's 36 mm side.
// Rays look down -z with x to the right and y up; pixel centres sit at half-integers.
export function lens(focal, width, height) {
  const [sensorW, sensorH] = width >= height ? [36, 24] : [24, 36];
  const tanX = sensorW / 2 / focal, tanY = sensorH / 2 / focal;
  return { tanX, tanY, ray: (x, y) => [((x + .5) / width * 2 - 1) * tanX, (1 - (y + .5) / height * 2) * tanY, -1] };
}

// The unit vector pointing straight up in camera coordinates, from where the horizon crosses the left and right edges
// (0 = top of the frame, 1 = bottom).
export function upFromHorizon(camera, horizon, width, height) {
  const left = camera.ray(-.5, horizon[0] * height - .5), right = camera.ray(width - .5, horizon[1] * height - .5);
  return normalize(cross(right, left));
}

// A level ground plane `lensHeight` metres below the lens. Returns depth along the optical axis at a pixel, or Infinity
// at and above the horizon.
export function groundPlane(camera, horizon, lensHeight, width, height) {
  const up = upFromHorizon(camera, horizon, width, height);
  return (x, y) => { const d = camera.ray(x, y), k = dot(up, d); return k < -1e-4 ? lensHeight / -k : Infinity; };
}
