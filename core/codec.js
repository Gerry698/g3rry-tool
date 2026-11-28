// The stored form of a depth model.
//   [uint32 LE header length][header JSON { width, height, near, far, nearest, subject }][uint16 LE per pixel, row-delta coded]
// Each value / 16 / 4095 maps linearly onto log depth between `near` and `far`: 12 bits, steps of a fraction of a percent
// at every distance. The file on disk is this buffer gzipped; compression is left to the caller so this stays portable.

// Depth range of a model: `near` is just inside the nearest 0.2% of pixels, `nearest` the 3rd-percentile depth (how close
// a camera may come before the scene runs into the lens). `sorted` is returned for further quantiles.
export function depthRange(logZ) {
  const sorted = Float32Array.from(logZ).sort();
  return { sorted, near: Math.max(.2, Math.exp(sorted[Math.floor(sorted.length * .002)]) * .9), nearest: Math.exp(sorted[Math.floor(sorted.length * .03)]) };
}

// Log depth -> the 12-bit code (already multiplied by 16, as stored).
export function quantise(logZ, near, far) {
  const span = Math.log(far) - Math.log(near), q = new Uint16Array(logZ.length);
  for (let i = 0; i < q.length; i++) q[i] = Math.round(Math.max(0, Math.min(1, (logZ[i] - Math.log(near)) / span)) * 4095) * 16;
  return q;
}

export function pack(logZ, width, height, near, far, nearest, subject) {
  const header = new TextEncoder().encode(JSON.stringify({ width, height, near: +near.toFixed(3), far: +far.toFixed(1), nearest: +nearest.toPrecision(3), subject }));
  const q = quantise(logZ, near, far);
  const out = new Uint8Array(4 + header.length + width * height * 2), view = new DataView(out.buffer);
  view.setUint32(0, header.length, true);
  out.set(header, 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x, previous = x ? q[i - 1] : y ? q[i - width] : 0;
    view.setUint16(4 + header.length + i * 2, (q[i] - previous) & 0xffff, true);
  }
  return out;
}

// -> { head, q, logZ }: the header, the stored codes and the log depths they stand for.
export function unpack(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), length = view.getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
  const { width, height, near, far } = head, span = Math.log(far) - Math.log(near);
  const q = new Uint16Array(width * height), logZ = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x, previous = x ? q[i - 1] : y ? q[i - width] : 0;
    q[i] = (previous + view.getUint16(4 + length + i * 2, true)) & 0xffff;
    logZ[i] = Math.log(near) + q[i] / 16 / 4095 * span;
  }
  return { head, q, logZ };
}
