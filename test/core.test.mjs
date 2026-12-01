// Unit tests for the core that need no photographs and no network. The behavioural gate is `npm run golden`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lens, groundPlane } from '../core/camera.js';
import { measure, readAt, buildAnchors, GROUND_REACH } from '../core/measure.js';
import { fitAffine, isotonicDecreasing, solve, balance, fitScene, medianAt } from '../core/fit.js';
import { pack, unpack, quantise, depthRange } from '../core/codec.js';
import { mapRange, findZero } from '../core/zero.js';

test('codec round-trips to within one 12-bit step', () => {
  const width = 40, height = 30, logZ = Float32Array.from({ length: width * height }, (_, i) => Math.log(2 + (i % 97) * 3.1));
  const { near, nearest } = depthRange(logZ), far = 400;
  const { head, q, logZ: back } = unpack(pack(logZ, width, height, near, far, nearest, 12));
  assert.deepEqual([head.width, head.height, head.subject], [width, height, 12]);
  assert.deepEqual(Array.from(q), Array.from(quantise(logZ, near, far)));
  const step = (Math.log(head.far) - Math.log(head.near)) / 4095;
  for (let i = 0; i < back.length; i++) assert.ok(Math.abs(back[i] - logZ[i]) < step, 'pixel ' + i);
});

test('affine fit recovers scale and offset of inverse depth', () => {
  const a = .013, b = .002, anchors = [.5, 2, 5, 9, 20, 40].map(d => ({ d, z: 1 / (a * d + b), kind: 'point' }));
  const fit = fitAffine(balance(anchors));
  assert.ok(Math.abs(fit.a - a) < 1e-6 && Math.abs(fit.b - b) < 1e-6, JSON.stringify(fit));
});

test('isotonic regression returns the closest non-increasing sequence', () => {
  assert.deepEqual(isotonicDecreasing([5, 3, 4, 1]), [5, 3.5, 3.5, 1]);
  assert.deepEqual(isotonicDecreasing([1, 2, 3]), [2, 2, 2]);
});

test('linear solve', () => {
  const x = solve([new Float64Array([2, 1]), new Float64Array([1, 3])], new Float64Array([5, 10]));
  assert.ok(Math.abs(x[0] - 1) < 1e-12 && Math.abs(x[1] - 3) < 1e-12);
});

test('ground plane: a level camera 1.6 m up sees the ground 16 m out one tenth of the way to tan = 1', () => {
  const width = 1000, height = 667, camera = lens(36, width, height), plane = groundPlane(camera, [.5, .5], 1.6, width, height);
  // tan of the angle below the horizon is 1.6 / 16 = 0.1; tanY is 12 / 36, so that is 0.3 of the half-height below centre.
  const y = height / 2 + .3 * height / 2 - .5;
  assert.ok(Math.abs(plane(500, y) - 16) < 1e-6, String(plane(500, y)));
  assert.equal(plane(500, 100), Infinity);
});

test('fit on a synthetic scene meets its anchors', () => {
  const width = 96, height = 64, D = new Float32Array(width * height), rgb = new Float32Array(width * height * 3).fill(.5);
  // Depth grows from 2 m at the bottom to 50 m at the top; relative depth is an exact affine function of 1/z.
  const depth = y => 2 * Math.pow(25, 1 - y / (height - 1));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) D[y * width + x] = 7 / depth(y) + .3;
  const anchors = [10, 30, 55].map(y => ({ x: 48, y, z: depth(y), kind: 'point' }));
  // Edge snapping is left out: on a 64 px image this gradient is a depth edge everywhere.
  const { logZ } = fitScene({ D, rgb, width, height, anchors, far: 200, snap: false });
  for (const y of [5, 20, 40, 60]) assert.ok(Math.abs(Math.exp(medianAt(logZ, width, height, 20, y)) / depth(y) - 1) < .05, 'row ' + y);
});

test('lens: equivalence is by the diagonal, pixels are square', () => {
  // A 3:2 frame is the 36 x 24 mm frame itself.
  const full = lens(50, 3000, 2000);
  assert.ok(Math.abs(full.tanX - 18 / 50) < 1e-12 && Math.abs(full.tanY - 12 / 50) < 1e-12);
  // A 4:3 phone frame at "26 mm": the same diagonal angle, and the vertical angle three quarters of the horizontal.
  const phone = lens(26, 4000, 3000);
  assert.ok(Math.abs(Math.hypot(phone.tanX, phone.tanY) - Math.hypot(18, 12) / 26) < 1e-9);
  assert.ok(Math.abs(phone.tanY / phone.tanX - .75) < 1e-12);
  // Held upright, the sides swap.
  const upright = lens(26, 3000, 4000);
  assert.ok(Math.abs(upright.tanX - phone.tanY) < 1e-12 && Math.abs(upright.tanY - phone.tanX) < 1e-12);
});

test('measuring: a figure near the anchors, a range far from them, and the truth inside both', () => {
  // A scene whose distance grows from 2 m at the bottom row to 60 m at the top, seen by a perfect network. (Tall
  // enough that the slope is gentle per pixel: edge snapping must not mistake it for a depth edge.)
  const width = 96, height = 320, depth = y => 2 * Math.pow(30, 1 - y / (height - 1));
  const D = new Float32Array(width * height), rgb = new Float32Array(width * height * 3).fill(.5);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) D[y * width + x] = 3 / depth(y);
  const row = z => (1 - Math.log(z / 2) / Math.log(30)) * (height - 1);
  const actions = [3, 6, 12].map(z => ({ type: 'distance', at: [.5, (row(z) + .5) / height], z }));
  const result = measure({ D, rgb, width, height, focal35: 35, actions });
  assert.equal(result.status, 'ok');
  const near = readAt(result, .25, (row(6.5) + .5) / height), far = readAt(result, .25, (row(55) + .5) / height);
  assert.ok(near.firm && Math.abs(near.z / 6.5 - 1) < .1 && near.lo < 6.5 && near.hi > 6.5, 'between the anchors: ' + near.z.toFixed(1));
  assert.ok(!far.firm && far.lo < 55 && far.hi > 55, 'well beyond the farthest anchor: ' + far.lo.toFixed(0) + ' - ' + far.hi.toFixed(0));
  assert.ok(far.half > near.half);
});

test('zero of the disparity: a room seen with a shift is put back at right angles', () => {
  // A box room (floor, ceiling, two side walls, back wall 6 m away) through a 300 px lens; the "network" returns
  // d = 10 / z + 2, so infinity lies at d = 2, above nothing in the map.
  const width = 320, height = 240, f = 300, D = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const rx = (x + .5 - width / 2) / f, ry = (y + .5 - height / 2) / f;
    const hits = [6, ry > 0 ? 1.5 / ry : Infinity, ry < 0 ? -1.2 / ry : Infinity, rx < 0 ? -2 / rx : Infinity, rx > 0 ? 2.5 / rx : Infinity];
    D[y * width + x] = 10 / Math.min(...hits) + 2;
  }
  const range = mapRange(D), truth = (2 - range.lo) / (range.hi - range.lo), zero = findZero(D, width, height, f, range);
  assert.equal(range.sky, false);
  assert.equal(zero.from, 'planes');
  assert.ok(Math.abs(zero.t - truth) < .08, 'found ' + zero.t + ', true ' + truth.toFixed(3));
  // Without flat surfaces at right angles there is no vote, and the prior speaks.
  const bumpy = Float32Array.from(D, (v, i) => v + Math.sin(i * 12.9898) * .5);
  assert.equal(findZero(bumpy, width, height, f).from, 'prior');
});

test('measuring: a ground plane is trusted near the feet, not toward the horizon', () => {
  const { ground } = buildAnchors([{ type: 'ground', horizon: [.4, .4], height: 1.5 }], lens(26, 400, 300), 400, 300, 2000);
  assert.ok(ground.length > 20 && Math.max(...ground.map(p => p.z)) <= GROUND_REACH * 1.5);
});
