// Metric depth from relative depth: the fit at the heart of every tool here.
// A depth network gives relative inverse depth D with fine structure but no scale. Anchors (a thing of known size, a
// ground plane, a surveyed point) give metric depth at a few places. This file fits one to the other:
//   log depth = curve(D) + field(x, y)
// where `curve` is a monotone 12-knot curve pulled toward a robust affine fit, and `field` is an edge-aware correction
// that stays on the surface its anchors lie on. Edges are then snapped to the photograph's colour edges.
// Pure functions over typed arrays: no files, no image library, no DOM.

// The network's output resampled (bilinear, pixel centres aligned) to the working image.
export function resample(net, netW, netH, width, height) {
  const D = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const sx = Math.min(netW - 1.001, Math.max(0, (x + .5) / width * netW - .5)), sy = Math.min(netH - 1.001, Math.max(0, (y + .5) / height * netH - .5));
    const x0 = Math.floor(sx), y0 = Math.floor(sy), tx = sx - x0, ty = sy - y0;
    D[y * width + x] = (net[y0 * netW + x0] * (1 - tx) + net[y0 * netW + x0 + 1] * tx) * (1 - ty) + (net[(y0 + 1) * netW + x0] * (1 - tx) + net[(y0 + 1) * netW + x0 + 1] * tx) * ty;
  }
  return D;
}

// Median of a (2r+1)-square window: what the network says at an anchor, without trusting one pixel.
export function medianAt(values, width, height, x, y, r = 3) {
  const window = [];
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    const xx = Math.round(x) + dx, yy = Math.round(y) + dy;
    if (xx >= 0 && yy >= 0 && xx < width && yy < height) window.push(values[yy * width + xx]);
  }
  window.sort((a, b) => a - b);
  return window[window.length >> 1];
}

// The network predicts relative inverse depth D; metric inverse depth is taken as a*D + b, fitted in log depth with Huber weights.
export function fitAffine(anchors) {
  let a = 1, b = 0;
  {
    // Start from a weighted linear fit on inverse depth, weighting by depth squared so near anchors do not dominate.
    let s = [0, 0, 0, 0, 0];
    for (const p of anchors) { const w = p.weight * p.z * p.z, t = 1 / p.z; s[0] += w * p.d * p.d; s[1] += w * p.d; s[2] += w; s[3] += w * p.d * t; s[4] += w * t; }
    const det = s[0] * s[2] - s[1] * s[1];
    if (Math.abs(det) > 1e-12) { a = (s[3] * s[2] - s[1] * s[4]) / det; b = (s[0] * s[4] - s[1] * s[3]) / det; }
    if (!(a > 0)) { a = 1 / anchors.reduce((m, p) => m + p.z * p.d, 0) * anchors.length; b = 0; }
  }
  for (let iteration = 0; iteration < 40; iteration++) {
    let h00 = 0, h01 = 0, h11 = 0, g0 = 0, g1 = 0;
    for (const p of anchors) {
      const w = Math.max(1e-6, a * p.d + b), r = Math.log(w) + Math.log(p.z);
      const huber = Math.abs(r) < .12 ? 1 : .12 / Math.abs(r);
      const k = p.weight * huber, j0 = p.d / w, j1 = 1 / w;
      h00 += k * j0 * j0; h01 += k * j0 * j1; h11 += k * j1 * j1; g0 += k * j0 * r; g1 += k * j1 * r;
    }
    const det = h00 * h11 - h01 * h01 + 1e-12;
    const da = (h11 * g0 - h01 * g1) / det, db = (h00 * g1 - h01 * g0) / det;
    a -= da; b -= db;
    if (Math.abs(da) < 1e-9 && Math.abs(db) < 1e-9) break;
  }
  return { a, b };
}

// The network orders depth well, but its output is not affine in metric inverse depth across three orders of magnitude
// (a walker at 18 m and a tower at 300 m in one frame). So relative depth is mapped to log depth through a monotone
// piecewise-linear curve: knots at quantiles of the frame's own values, fitted to the anchors with Huber weights,
// pulled toward the affine fit where no anchor speaks, smoothed, and kept non-increasing (nearer never maps farther).
export function fitCurve(anchors, D, prior) {
  const sorted = Float32Array.from(D).sort(), K = 12;
  const knots = Array.from({ length: K }, (_, k) => sorted[Math.floor(k / (K - 1) * (sorted.length - 1))]);
  for (let k = 1; k < K; k++) if (knots[k] <= knots[k - 1]) knots[k] = knots[k - 1] + 1e-6;
  const locate = d => {
    if (d <= knots[0]) return [0, 0];
    if (d >= knots[K - 1]) return [K - 2, 1];
    let k = 0;
    while (d > knots[k + 1]) k++;
    return [k, (d - knots[k]) / (knots[k + 1] - knots[k])];
  };
  const total = anchors.reduce((s, p) => s + p.weight, 0), lambda = .01 * total, mu = .03 * total;
  let g = knots.map(prior);
  for (let iteration = 0; iteration < 15; iteration++) {
    const A = Array.from({ length: K }, () => new Float64Array(K)), r = new Float64Array(K);
    for (const p of anchors) {
      const [k, t] = locate(p.d), target = Math.log(p.z), e = g[k] * (1 - t) + g[k + 1] * t - target;
      const w = p.weight * (Math.abs(e) < .12 ? 1 : .12 / Math.abs(e));
      A[k][k] += w * (1 - t) ** 2; A[k][k + 1] += w * (1 - t) * t; A[k + 1][k] += w * (1 - t) * t; A[k + 1][k + 1] += w * t * t;
      r[k] += w * (1 - t) * target; r[k + 1] += w * t * target;
    }
    for (let k = 0; k < K; k++) { A[k][k] += lambda; r[k] += lambda * prior(knots[k]); }
    for (let k = 1; k < K - 1; k++) for (const [i, vi] of [[k - 1, 1], [k, -2], [k + 1, 1]]) for (const [j, vj] of [[k - 1, 1], [k, -2], [k + 1, 1]]) A[i][j] += mu * vi * vj;
    g = isotonicDecreasing(solve(A, r));
  }
  return d => { const [k, t] = locate(d); return g[k] * (1 - t) + g[k + 1] * t; };
}

// Gaussian elimination with partial pivoting.
export function solve(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[pivot][c])) pivot = r;
    [M[c], M[pivot]] = [M[pivot], M[c]];
    for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
  return x;
}

// Pool adjacent violators: the closest non-increasing sequence.
export function isotonicDecreasing(values) {
  const blocks = [];
  for (const v of values) {
    blocks.push([v, 1]);
    while (blocks.length > 1 && blocks.at(-2)[0] < blocks.at(-1)[0]) {
      const [v2, n2] = blocks.pop(), [v1, n1] = blocks.pop();
      blocks.push([(v1 * n1 + v2 * n2) / (n1 + n2), n1 + n2]);
    }
  }
  return blocks.flatMap(([v, n]) => Array(n).fill(v));
}

// Each kind of anchor carries a fixed share of the fit, however many samples it has: a handful of measured anchors
// must not be outvoted by thousands of LiDAR cells.
export const SHARE = { point: 2, box: 1, ground: 1, lidar: 1.5 };
export function balance(anchors) {
  const counts = {};
  for (const p of anchors) counts[p.kind] = (counts[p.kind] || 0) + 1;
  for (const p of anchors) p.weight = SHARE[p.kind] / counts[p.kind];
  return anchors;
}

// The correction is an edge-aware weighted least squares on a grid a quarter of the photograph's resolution: each anchor
// pulls its cell toward its own residual, neighbouring cells are tied together unless an edge in colour or in the network's
// depth runs between them, and a faint pull toward zero lets it fade where no anchor reaches. So what one anchor says about
// a cliff stays on the cliff and what the ground plane says stays on the sand, with a transition between them rather than
// an average. Solved by conjugate gradients.
export function edgeAwareField(rgbFull, DFull, fullWidth, fullHeight) {
  const S = 4, width = Math.ceil(fullWidth / S), height = Math.ceil(fullHeight / S), n = width * height;
  const colour = new Float32Array(n * 3), D = new Float32Array(n), counts = new Float32Array(n);
  for (let y = 0; y < fullHeight; y++) for (let x = 0; x < fullWidth; x++) {
    const i = Math.floor(y / S) * width + Math.floor(x / S), j = y * fullWidth + x;
    for (let c = 0; c < 3; c++) colour[i * 3 + c] += rgbFull[j * 3 + c];
    D[i] += DFull[j];
    counts[i]++;
  }
  for (let i = 0; i < n; i++) { for (let c = 0; c < 3; c++) colour[i * 3 + c] /= counts[i]; D[i] /= counts[i]; }
  const sorted = Float32Array.from(D).sort();
  const dScale = Math.max(1e-6, sorted[Math.floor(n * .99)] - sorted[Math.floor(n * .01)]);
  const tie = (i, j) => 6 * Math.exp(-8 * (Math.abs(colour[3 * i] - colour[3 * j]) + Math.abs(colour[3 * i + 1] - colour[3 * j + 1])
    + Math.abs(colour[3 * i + 2] - colour[3 * j + 2])) - 30 * Math.abs(D[i] - D[j]) / dScale);
  const right = new Float32Array(n), below = new Float32Array(n);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    if (x + 1 < width) right[i] = tie(i, i + 1);
    if (y + 1 < height) below[i] = tie(i, i + width);
  }
  const fade = .002;
  return (anchors, residual) => {
    const data = new Float32Array(n), target = new Float32Array(n);
    const mean = anchors.reduce((sum, p) => sum + p.weight, 0) / anchors.length;
    anchors.forEach((p, k) => {
      const i = Math.min(height - 1, Math.floor(p.y / S)) * width + Math.min(width - 1, Math.floor(p.x / S)), w = p.weight / mean;
      data[i] += w;
      target[i] += w * residual[k];
    });
    const apply = (v, out) => {
      for (let i = 0; i < n; i++) out[i] = (data[i] + fade) * v[i];
      for (let i = 0; i < n; i++) {
        if (right[i]) { const d = right[i] * (v[i] - v[i + 1]); out[i] += d; out[i + 1] -= d; }
        if (below[i]) { const d = below[i] * (v[i] - v[i + width]); out[i] += d; out[i + width] -= d; }
      }
    };
    const field = new Float32Array(n), r = Float32Array.from(target), p = Float32Array.from(r), q = new Float32Array(n);
    let rr = r.reduce((s, v) => s + v * v, 0);
    for (let iteration = 0; iteration < 400 && rr > 1e-10; iteration++) {
      apply(p, q);
      let pq = 0;
      for (let i = 0; i < n; i++) pq += p[i] * q[i];
      const alpha = rr / pq;
      let next = 0;
      for (let i = 0; i < n; i++) { field[i] += alpha * p[i]; r[i] -= alpha * q[i]; next += r[i] * r[i]; }
      for (let i = 0; i < n; i++) p[i] = r[i] + next / rr * p[i];
      rr = next;
    }
    for (let i = 0; i < n; i++) field[i] = Math.max(-4.5, Math.min(4.5, field[i]));
    return (x, y) => {
      const fx = Math.max(0, Math.min(width - 1.001, x / S - .5)), fy = Math.max(0, Math.min(height - 1.001, y / S - .5));
      const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0, at = (i, j) => field[j * width + i];
      return (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty;
    };
  };
}

// Where the depth jumps, the network blurs the step over a few pixels and leaves points hanging in the air between
// subject and background. Each such pixel joins the side whose colour it matches.
export function snapEdges(logZ, rgb, width, height) {
  const out = Float32Array.from(logZ);
  for (let y = 3; y < height - 3; y++) for (let x = 3; x < width - 3; x++) {
    let lo = Infinity, hi = -Infinity;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const v = logZ[(y + dy) * width + x + dx]; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo < .12) continue;
    const cut = (lo + hi) / 2;
    const near = [0, 0, 0, 0, 0], far = [0, 0, 0, 0, 0];
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      const i = (y + dy) * width + x + dx, side = logZ[i] < cut ? near : far;
      side[0] += rgb[i * 3]; side[1] += rgb[i * 3 + 1]; side[2] += rgb[i * 3 + 2]; side[3] += logZ[i]; side[4]++;
    }
    if (!near[4] || !far[4]) continue;
    const i = y * width + x;
    const distance = side => Math.hypot(rgb[i * 3] - side[0] / side[4], rgb[i * 3 + 1] - side[1] / side[4], rgb[i * 3 + 2] - side[2] / side[4]);
    out[i] = distance(near) <= distance(far) ? Math.min(logZ[i], near[3] / near[4]) : Math.max(logZ[i], far[3] / far[4]);
  }
  return out;
}

// The whole fit for one photograph.
//   D        relative inverse depth at the working resolution (Float32Array, width*height)
//   rgb      the photograph at the same resolution, floats in 0..1 (width*height*3)
//   anchors  [{ x, y, z, kind: 'point' | 'box' | 'lidar' }]   pixels and metres; `d` is filled in here
//   ground   [{ x, y, z, kind: 'ground' }] or null: samples of a ground plane, dropped where things stand on it
//   far      the scene's far limit in metres
// The network is right locally but bends globally. So the curve and the correction are fitted in turns: the curve to the
// anchors with the correction taken out, the correction to what the curve leaves. Each turn drops ground samples that
// disagree (people, cars, kerbs standing on the plane) and LiDAR cells lying well behind the fit: something newer than
// the survey stands in front of them.
// Returns { logZ, raw, a, b, used, curve, field }: `raw` is log depth before edge snapping, `used` the anchors kept.
export function fitScene({ D, rgb, width, height, anchors, ground = null, far = 2000, snap = true }) {
  for (const p of anchors) p.d = medianAt(D, width, height, p.x, p.y);
  if (ground) for (const p of ground) p.d = medianAt(D, width, height, p.x, p.y, 2);
  const curveFor = list => {
    const { a, b } = fitAffine(balance(list));
    const prior = d => Math.log(Math.min(far, 1 / Math.max(1 / far, a * d + b)));
    return { a, b, curve: fitCurve(list, D, prior) };
  };
  let used = anchors.concat(ground || []);
  const spread = edgeAwareField(rgb, D, width, height);
  let field = () => 0, a, b, curve;
  for (let pass = 0; pass < 5; pass++) {
    ({ a, b, curve } = curveFor(used.map(p => ({ ...p, z: p.z / Math.exp(field(p.x, p.y)) }))));
    if (used.length >= 2) field = spread(balance(used), used.map(p => Math.log(p.z) - curve(p.d)));
    // Tolerances tighten turn by turn, so a first fit that is still far off cannot throw out the anchors that would fix it.
    if (pass < 4 && anchors.length) {
      const off = p => Math.log(p.z) - curve(p.d) - field(p.x, p.y), [lidarLimit, groundLimit] = [[1.2, 1], [.9, .6], [.6, .35], [.6, .35]][pass];
      used = anchors.filter(p => p.kind !== 'lidar' || off(p) < lidarLimit).concat((ground || []).filter(p => Math.abs(off(p)) < groundLimit));
    }
  }
  const raw = new Float32Array(width * height), logFar = Math.log(far);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw[y * width + x] = Math.min(logFar, curve(D[y * width + x]) + field(x, y));
  return { logZ: snap ? snapEdges(raw, rgb, width, height) : raw, raw, a, b, used, curve, field };
}

// How far the finished model sits from each anchor it kept, in log depth.
export function residuals(logZ, used, width, height) {
  return used.map(p => Math.log(p.z) - logZ[Math.min(height - 1, Math.round(p.y)) * width + Math.min(width - 1, Math.round(p.x))]);
}
