// A surveyed point cloud seen from a known camera station: metric anchors for the part of a photograph the survey covers.
import { dot, cross, normalize } from './camera.js';

// The cloud format of the g3rry.com atlas (already gunzipped):
//   [uint32 LE header length][header JSON { count, min[3], size[3] }][uint16 LE x deltas][y deltas][z deltas][uint8 class]
export function decodeCloud(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), length = view.getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length))), n = meta.count, body = 4 + length;
  const axes = [0, 1, 2].map(k => {
    const out = new Float32Array(n);
    let value = 0;
    for (let j = 0; j < n; j++) { value = (value + view.getUint16(body + (k * n + j) * 2, true)) & 0xffff; out[j] = meta.min[k] + value / 65535 * meta.size[k]; }
    return out;
  });
  return { n, axes, classes: bytes.subarray(body + 6 * n, body + 7 * n) };
}

// station: { camera: [x, y, z], look: [x, y, z] } in the cloud's coordinates (z up).
// A coarse z-buffer: the nearest return per 8 px cell is the surface the photograph saw (when nothing newer stood in front).
export function lidarAnchors(cloud, station, camera, width, height) {
  const forward = normalize(station.look.map((v, k) => v - station.camera[k]));
  const right = normalize(cross(forward, [0, 0, 1])), up = cross(right, forward);
  const cell = 8, gw = Math.ceil(width / cell), gh = Math.ceil(height / cell);
  const nearest = new Float32Array(gw * gh).fill(Infinity), hits = new Uint16Array(gw * gh);
  for (let j = 0; j < cloud.n; j++) {
    if (cloud.classes[j] === 9) continue;
    const d = [cloud.axes[0][j] - station.camera[0], cloud.axes[1][j] - station.camera[1], cloud.axes[2][j] - station.camera[2]];
    const z = dot(d, forward);
    if (z < 1) continue;
    const u = (dot(d, right) / z / camera.tanX + 1) / 2, v = (1 - dot(d, up) / z / camera.tanY) / 2;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
    const i = Math.floor(v * gh) * gw + Math.floor(u * gw);
    hits[i]++;
    if (z < nearest[i]) nearest[i] = z;
  }
  const anchors = [];
  for (let i = 0; i < nearest.length; i++) if (hits[i]) anchors.push({ x: (i % gw + .5) * cell, y: (Math.floor(i / gw) + .5) * cell, z: nearest[i], kind: 'lidar' });
  return anchors;
}
