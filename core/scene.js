// A scene model is what someone knows about a photograph: how far a few things are, where the horizon sits and how
// high the lens stood, where the scene ends. This file turns that description into the anchors the fit consumes.
// Fractions of the frame (0..1) in, pixels and metres out.
import { groundPlane } from './camera.js';

// scene.anchors: [{ at: [u, v], z } | { box: [u0, v0, u1, v1], z }]
// A point is one strong sample; a box is a 5 x 5 grid of weaker ones (a facade, a patch of water).
export function namedAnchors(scene, width, height) {
  const anchors = [];
  for (const anchor of scene.anchors || []) {
    if (anchor.box) {
      const [x0, y0, x1, y1] = anchor.box;
      for (let v = y0; v <= y1 + 1e-9; v += (y1 - y0) / 4 || 1) for (let u = x0; u <= x1 + 1e-9; u += (x1 - x0) / 4 || 1)
        anchors.push({ x: u * width, y: v * height, z: anchor.z, weight: .4, kind: 'box' });
    } else anchors.push({ x: anchor.at[0] * width, y: anchor.at[1] * height, z: anchor.z, weight: 1, kind: 'point' });
  }
  return anchors;
}

// scene.ground: { horizon: [left, right], height, region?: [u0, v0, u1, v1] }
// Samples of the level plane `height` metres below the lens, every 2.5% of the frame inside the region (by default
// everything from just under the horizon down).
export function groundAnchors(scene, camera, width, height) {
  if (!scene.ground) return null;
  const plane = groundPlane(camera, scene.ground.horizon, scene.ground.height, width, height);
  const [rx0, ry0, rx1, ry1] = scene.ground.region || [0, Math.max(...scene.ground.horizon) + .04, 1, 1];
  const ground = [];
  for (let v = ry0; v <= ry1; v += .025) for (let u = rx0; u <= rx1; u += .025) {
    const x = Math.min(width - 1, u * width), y = Math.min(height - 1, v * height), z = plane(x, y);
    if (Number.isFinite(z) && z < (scene.far || 2000)) ground.push({ x, y, z, weight: .35, kind: 'ground' });
  }
  return ground;
}

// Samples that fall inside scene.lidarRegion (a scene can limit a survey to part of the frame: sand and water move, a
// bridge does not).
export function inRegion(samples, region, width, height) {
  const [x0, y0, x1, y1] = region || [0, 0, 1, 1];
  return samples.filter(p => p.x >= x0 * width && p.x <= x1 * width && p.y >= y0 * height && p.y <= y1 * height);
}
