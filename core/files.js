// Small writers for the files the tools hand back: 16-bit PNG, PLY point clouds, ZIP archives, CSV.
// Compression uses the platform's CompressionStream (browsers, Node 18+), so there is no dependency.

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
export function crc32(bytes, crc = 0) {
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}
async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// A greyscale PNG with 16 bits per pixel. `values` is a Uint16Array, row by row.
export async function png16(values, width, height) {
  const raw = new Uint8Array(height * (1 + width * 2));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 2);
    for (let x = 0; x < width; x++) { const v = values[y * width + x]; raw[row + 1 + x * 2] = v >> 8; raw[row + 2 + x * 2] = v & 0xff; }
  }
  const chunk = (type, data) => {
    const out = new Uint8Array(12 + data.length), view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const head = new Uint8Array(13), view = new DataView(head.buffer);
  view.setUint32(0, width); view.setUint32(4, height); head[8] = 16; head[9] = 0;
  return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', await deflate(raw)), chunk('IEND', new Uint8Array(0))], { type: 'image/png' });
}

// A binary PLY point cloud: positions in metres (x right, y up, z toward the viewer, the camera at the origin looking
// down -z) with the photograph's colours. `points` is a Float32Array of xyz triples, `colours` a Uint8Array of rgb triples.
export function ply(points, colours) {
  const n = points.length / 3;
  const header = new TextEncoder().encode('ply\nformat binary_little_endian 1.0\ncomment metric depth estimated from one photograph; not a survey\nelement vertex ' + n
    + '\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n');
  const body = new Uint8Array(n * 15), view = new DataView(body.buffer);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) view.setFloat32(i * 15 + k * 4, points[i * 3 + k], true);
    body.set(colours.subarray(i * 3, i * 3 + 3), i * 15 + 12);
  }
  return new Blob([header, body], { type: 'application/octet-stream' });
}

// A ZIP archive without compression (the entries here are JPEGs, already compressed). entries: [{ name, bytes }].
export function zip(entries, date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1), day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts = [], central = [];
  let offset = 0;
  for (const { name, bytes } of entries) {
    const label = new TextEncoder().encode(name), crc = crc32(bytes);
    const local = new Uint8Array(30 + label.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint16(10, time, true); lv.setUint16(12, day, true);
    lv.setUint32(14, crc, true); lv.setUint32(18, bytes.length, true); lv.setUint32(22, bytes.length, true); lv.setUint16(26, label.length, true);
    local.set(label, 30);
    const entry = new Uint8Array(46 + label.length), cv = new DataView(entry.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(12, time, true); cv.setUint16(14, day, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, bytes.length, true); cv.setUint32(24, bytes.length, true); cv.setUint16(28, label.length, true); cv.setUint32(42, offset, true);
    entry.set(label, 46);
    parts.push(local, bytes); central.push(entry);
    offset += local.length + bytes.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0), end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true); ev.setUint32(12, size, true); ev.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

// CSV with a byte-order mark, so spreadsheet programs read non-ASCII file names correctly.
export function csv(rows) {
  const cell = value => { const s = String(value ?? ''); return /[",\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s; };
  return new Blob(['﻿' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv' });
}
