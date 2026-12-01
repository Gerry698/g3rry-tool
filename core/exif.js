// What a photograph file carries besides its pixels, and how to take it out without touching the pixels.
// Reads JPEG, PNG and WebP containers; writes cleaned copies of the same three. Pure: ArrayBuffer in, plain objects and
// Uint8Array out.

const ascii = (view, offset, length) => { let s = ''; for (let i = 0; i < length && offset + i < view.byteLength; i++) { const c = view.getUint8(offset + i); if (!c) break; s += String.fromCharCode(c); } return s; };
const startsWith = (view, offset, text) => offset + text.length <= view.byteLength && [...text].every((ch, i) => view.getUint8(offset + i) === ch.charCodeAt(0));
const first = value => Array.isArray(value) ? value[0] : value;

// ---- TIFF / EXIF ---------------------------------------------------------------------------------------------------
// One TIFF structure starting at `t` (its own byte order): ifd(offset) reads a directory, offsets relative to `t`.
function tiffAt(view, t, end) {
  const le = view.getUint16(t) === 0x4949;
  if (!le && view.getUint16(t) !== 0x4d4d) return null;
  const u16 = o => view.getUint16(t + o, le), u32 = o => view.getUint32(t + o, le), s32 = o => view.getInt32(t + o, le);
  const sizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
  const ifd = o => {
    const tags = {}, at = {}, bytes = {};
    if (!o || t + o + 2 > end) return { tags, at, bytes, next: 0 };
    const n = u16(o);
    for (let i = 0; i < n; i++) {
      const e = o + 2 + i * 12;
      if (t + e + 12 > end) break;
      const tag = u16(e), type = u16(e + 2), count = u32(e + 4), size = (sizes[type] || 1) * count, vo = size > 4 ? u32(e + 8) : e + 8;
      if (t + vo + size > end) continue;
      at[tag] = t + vo; bytes[tag] = size;
      if (type === 2) tags[tag] = ascii(view, t + vo, count).trim();
      else if (type === 3) tags[tag] = count === 1 ? u16(vo) : Array.from({ length: Math.min(count, 16) }, (_, k) => u16(vo + 2 * k));
      else if (type === 4 || type === 13) tags[tag] = count === 1 ? u32(vo) : Array.from({ length: Math.min(count, 16) }, (_, k) => u32(vo + 4 * k));
      else if (type === 5) tags[tag] = Array.from({ length: Math.min(count, 16) }, (_, k) => u32(vo + 8 * k) / (u32(vo + 8 * k + 4) || 1));
      else if (type === 10) tags[tag] = Array.from({ length: Math.min(count, 16) }, (_, k) => s32(vo + 8 * k) / (s32(vo + 8 * k + 4) || 1));
      else if (type === 1 || type === 7) tags[tag] = count === 1 ? view.getUint8(t + vo) : null;
    }
    const nextAt = o + 2 + n * 12;
    return { tags, at, bytes, next: t + nextAt + 4 <= end ? u32(nextAt) : 0 };
  };
  return { ifd, first: u32(4), le };
}
// Canon's AFInfo2 (maker-note tag 0x26), int16 at `at`: [size, mode, points n, valid, image w, h, AF image w, h,
// widths[n], heights[n], x[n], y[n], in-focus bitmask...], positions from the frame's centre with y up (settled by
// sharpness on 27 shallow-focus EOS R5 frames: 21 sharper this way). -> where the in-focus points are, as fractions of
// the stored frame, or null (manual focus, nothing in focus).
function canonFocus(view, at, count, le) {
  const a = k => view.getInt16(at + 2 * k, le), n = a(2), words = Math.ceil(n / 16);
  if (!(n > 0) || 8 + 4 * n + words > count) return null;
  const width = a(6) || a(4), height = a(7) || a(5);
  if (!(width > 0 && height > 0)) return null;
  const on = [];
  for (let w = 0; w < words; w++) { const bits = view.getUint16(at + 2 * (8 + 4 * n + w), le); for (let j = 0; j < 16; j++) if (bits & (1 << j) && w * 16 + j < n) on.push([a(8 + 2 * n + w * 16 + j), a(8 + 3 * n + w * 16 + j)]); }
  if (!on.length) return null;
  // The in-focus point with the least total distance to the others: a point the camera really focused on (the mean of a
  // spread cluster can fall between two things).
  let best = on[0], least = Infinity;
  for (const p of on) { let sum = 0; for (const q of on) sum += Math.hypot(p[0] - q[0], p[1] - q[1]); if (sum < least) { least = sum; best = p; } }
  return { u: .5 + best[0] / width, v: .5 - best[1] / height, from: 'af' };
}
// `t` is where the TIFF header starts in the file. Returns the fields worth showing, plus `where`: absolute file offsets
// of the ASCII date strings, so a clock correction can rewrite them in place.
// `split` is for containers that keep the EXIF, GPS and maker-note directories as TIFF structures of their own (Canon
// CR3): { exif: [start, end], gps: [start, end], maker: [start, end] }, each read as the first directory of its structure.
export function readTiff(view, t, end = view.byteLength, split = {}) {
  try {
    const main = tiffAt(view, t, end);
    if (!main) return null;
    const own = range => { const r = range && tiffAt(view, range[0], range[1]); return r ? r.ifd(r.first) : null; };
    const zero = main.ifd(main.first), ex = own(split.exif) || main.ifd(zero.tags[0x8769]), gps = own(split.gps) || (zero.tags[0x8825] ? main.ifd(zero.tags[0x8825]) : null), one = zero.next ? main.ifd(zero.next) : null;
    const i0 = zero.tags, e = ex.tags, exposure = first(e[0x829a]);
    // Where the camera focused, in the stored frame: Canon's in-focus AF points, else the standard SubjectArea (phones
    // write the tapped or detected subject there: a point, a circle or a rectangle, centre first, in pixels).
    let focusArea = null;
    if (/canon/i.test(i0[0x10f] || '')) {
      const own = split.maker && tiffAt(view, split.maker[0], split.maker[1]);
      const dir = own ? own.ifd(own.first) : ex.at[0x927c] !== undefined ? main.ifd(ex.at[0x927c] - t) : null;
      if (dir && dir.at[0x26] !== undefined) focusArea = canonFocus(view, dir.at[0x26], dir.bytes[0x26] / 2, own ? own.le : main.le);
    }
    if (!focusArea && Array.isArray(e[0x9214]) && e[0x9214].length >= 2) focusArea = { x: e[0x9214][0], y: e[0x9214][1], from: 'subject' };
    const stamp = text => text && /^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}/.test(text) ? text.slice(0, 19).replace(/^(\d{4}):(\d{2}):(\d{2}) /, '$1-$2-$3T') : null;
    const make = i0[0x10f] || '', model = i0[0x110] || '';
    const out = {
      camera: model && make && model.toLowerCase().startsWith(make.split(' ')[0].toLowerCase()) ? model : [make, model].filter(Boolean).join(' ') || null,
      make: make || null, model: model || null,
      lens: e[0xa434] || null, lensMake: e[0xa433] || null,
      focal: first(e[0x920a]) ? +first(e[0x920a]).toFixed(1) : null,
      focal35: e[0xa405] || null,
      aperture: first(e[0x829d]) ? +first(e[0x829d]).toFixed(1) : null,
      exposure: exposure || null,
      shutter: exposure ? (exposure < 1 ? '1/' + Math.round(1 / exposure) : +exposure.toFixed(1) + ' s') : null,
      iso: first(e[0x8827]) || null,
      taken: stamp(e[0x9003]) || stamp(e[0x9004]) || stamp(i0[0x132]),
      modified: stamp(i0[0x132]),
      offset: e[0x9011] || e[0x9010] || null,
      orientation: i0[0x112] || 1,
      software: i0[0x131] || null, artist: i0[0x13b] || null, copyright: i0[0x8298] || null, description: i0[0x10e] || null,
      owner: e[0xa430] || null, bodySerial: e[0xa431] || null, lensSerial: e[0xa435] || null, imageId: e[0xa420] || null,
      makerNoteBytes: ex.bytes[0x927c] || 0, userCommentBytes: ex.bytes[0x9286] || 0,
      pixelWidth: e[0xa002] || null, pixelHeight: e[0xa003] || null,
      focalPlaneXRes: first(e[0xa20e]) || null, focalPlaneUnit: e[0xa210] || null,
      gps: null, thumbnail: null, focusArea,
      // For a bare TIFF (DNG): what the main directory carries besides the picture, and the picture's size.
      inMain: { xmp: zero.bytes[0x2bc] || 0, xmpAt: zero.at[0x2bc], iptc: zero.bytes[0x83bb] || 0, icc: zero.bytes[0x8773] || 0, makernote: zero.bytes[0xc634] || 0, exif: Object.values(ex.bytes).reduce((s, v) => s + v + 12, 0) },
      mainWidth: null, mainHeight: null, dng: zero.at[0xc612] !== undefined,
      where: [[0x132, zero], [0x9003, ex], [0x9004, ex]].filter(([tag, dir]) => stamp(dir.tags[tag]) && dir.bytes[tag] >= 19).map(([tag, dir]) => ({ tag, offset: dir.at[tag] }))
    };
    if (gps && gps.tags[2] && gps.tags[4]) {
      const g = gps.tags, dms = a => a[0] + (a[1] || 0) / 60 + (a[2] || 0) / 3600;
      const lat = dms(g[2]) * (g[1] === 'S' ? -1 : 1), lon = dms(g[4]) * (g[3] === 'W' ? -1 : 1);
      if (Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) {
        out.gps = { lat: +lat.toFixed(6), lon: +lon.toFixed(6), alt: g[6] ? +(first(g[6]) * (g[5] === 1 ? -1 : 1)).toFixed(1) : null, heading: g[17] ? +first(g[17]).toFixed(1) : null, utc: null };
        if (g[29] && g[7]) out.gps.utc = g[29].replaceAll(':', '-') + 'T' + g[7].map(v => String(Math.floor(v)).padStart(2, '0')).join(':') + 'Z';
      }
    }
    if (one && one.tags[0x201] && one.tags[0x202] && t + one.tags[0x201] + one.tags[0x202] <= end) out.thumbnail = { offset: t + one.tags[0x201], length: one.tags[0x202] };
    // The picture's own size in a bare TIFF: the largest image among the main directory and its sub-directories (a DNG
    // keeps a small preview in the main one and the raw image in a sub-directory).
    for (const dir of [zero, ...[].concat(zero.tags[0x14a] || []).slice(0, 8).map(o => main.ifd(o))]) {
      const w = first(dir.tags[0x100]), h = first(dir.tags[0x101]);
      if (w && h && w * h > (out.mainWidth || 0) * (out.mainHeight || 0)) { out.mainWidth = w; out.mainHeight = h; }
    }
    return out;
  } catch { return null; }
}

// ---- Containers ----------------------------------------------------------------------------------------------------
// -> { format, width, height, exif, parts }: `parts` lists every block of non-pixel data with its size, in file order.
// kind is one of exif, xmp, iptc, icc, comment, thumbnail, makernote, mpf, text, trailer, other.
export function readMetadata(buffer) {
  const view = new DataView(buffer), out = { format: 'unknown', width: 0, height: 0, exif: null, parts: [], xmp: null };
  if (view.byteLength < 12) return out;
  if (view.getUint16(0) === 0xffd8) readJpeg(view, out);
  else if (view.getUint32(0) === 0x89504e47) readPng(view, out);
  else if (startsWith(view, 0, 'RIFF') && startsWith(view, 8, 'WEBP')) readWebp(view, out);
  else if (startsWith(view, 4, 'ftyp')) { try { readIsoMedia(view, out); } catch { /* a damaged container: report what was found */ } }
  else if (startsWith(view, 0, 'GIF8')) out.format = 'gif';
  else if (view.getUint16(0) === 0x4949 || view.getUint16(0) === 0x4d4d) readBareTiff(view, out);
  if (out.exif) {
    if (out.exif.makerNoteBytes) out.parts.push({ kind: 'makernote', bytes: out.exif.makerNoteBytes, inside: 'exif' });
    if (out.exif.thumbnail) out.parts.push({ kind: 'thumbnail', bytes: out.exif.thumbnail.length, inside: 'exif' });
  }
  return out;
}

const SOF = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
// Walks the segments before the first scan. Yields { marker, start, length } where length covers the 2-byte marker too.
function* jpegSegments(view) {
  let o = 2;
  while (o + 4 <= view.byteLength) {
    if (view.getUint8(o) !== 0xff) return;
    const marker = view.getUint8(o + 1);
    if (marker === 0xff) { o++; continue; }
    if (marker === 0xd9) return;
    const length = view.getUint16(o + 2) + 2;
    yield { marker, start: o, length };
    if (marker === 0xda) return;
    o += length;
  }
}
// The end of the image proper: the byte after the EOI marker that closes the scans starting at `o`.
function jpegEnd(view, o) {
  while (o + 1 < view.byteLength) {
    if (view.getUint8(o) !== 0xff) { o++; continue; }
    const m = view.getUint8(o + 1);
    if (m === 0xd9) return o + 2;
    if (m === 0x00 || m === 0xff || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { o += m === 0xff ? 1 : 2; continue; }
    o += 2 + view.getUint16(o + 2);
  }
  return view.byteLength;
}
function readJpeg(view, out) {
  out.format = 'jpeg';
  let scan = 0;
  for (const { marker, start, length } of jpegSegments(view)) {
    const body = start + 4, bytes = length;
    if (SOF.includes(marker)) { out.height = view.getUint16(start + 5); out.width = view.getUint16(start + 7); }
    else if (marker === 0xe1 && startsWith(view, body, 'Exif\0\0')) { if (!out.exif) out.exif = readTiff(view, body + 6, start + length); out.parts.push({ kind: 'exif', bytes }); }
    else if (marker === 0xe1 && startsWith(view, body, 'http://ns.adobe.com/xap/1.0/\0')) { out.parts.push({ kind: 'xmp', bytes }); out.xmp = (out.xmp || '') + new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset + body + 29, length - 4 - 29)); }
    else if (marker === 0xe1 && startsWith(view, body, 'http://ns.adobe.com/xmp/extension/\0')) out.parts.push({ kind: 'xmp', bytes });
    else if (marker === 0xe2 && startsWith(view, body, 'ICC_PROFILE\0')) out.parts.push({ kind: 'icc', bytes });
    else if (marker === 0xe2 && startsWith(view, body, 'MPF\0')) out.parts.push({ kind: 'mpf', bytes });
    else if (marker === 0xed) out.parts.push({ kind: 'iptc', bytes });
    else if (marker === 0xfe) out.parts.push({ kind: 'comment', bytes, text: ascii(view, body, Math.min(length - 4, 200)) });
    else if (marker >= 0xe1 && marker <= 0xef && marker !== 0xee) out.parts.push({ kind: 'other', bytes, name: 'APP' + (marker - 0xe0) });
    if (marker === 0xda) scan = start;
  }
  if (scan) {
    const end = jpegEnd(view, scan + 2 + view.getUint16(scan + 2));
    // Whatever follows the image: a second frame, a depth map, a short video (motion photos), a maker's trailer.
    if (view.byteLength - end > 16) out.parts.push({ kind: 'trailer', bytes: view.byteLength - end });
  }
}
// A bare TIFF: a scan, or a raw file in the TIFF family (DNG, and the same layout in several cameras' raw formats).
function readBareTiff(view, out) {
  out.format = 'tiff';
  const e = out.exif = readTiff(view, 0);
  if (!e) return;
  if (e.dng) out.format = 'dng';
  out.width = e.pixelWidth || e.mainWidth || 0; out.height = e.pixelHeight || e.mainHeight || 0;
  const m = e.inMain;
  if (e.camera || e.taken || e.gps) out.parts.push({ kind: 'exif', bytes: m.exif });
  if (m.xmp) { out.parts.push({ kind: 'xmp', bytes: m.xmp }); out.xmp = new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset + m.xmpAt, m.xmp)); }
  if (m.iptc) out.parts.push({ kind: 'iptc', bytes: m.iptc });
  if (m.icc) out.parts.push({ kind: 'icc', bytes: m.icc });
  if (m.makernote) out.parts.push({ kind: 'makernote', bytes: m.makernote, name: 'DNGPrivateData' });
}

// ISO base media files: HEIF (HEIC, AVIF) and Canon CR3. Boxes are walked, never decoded.
function* boxes(view, start, end) {
  for (let o = start; o + 8 <= end;) {
    let size = view.getUint32(o), header = 8;
    if (size === 1) { if (o + 16 > end) return; size = Number(view.getBigUint64(o + 8)); header = 16; }
    else if (size === 0) size = end - o;
    if (size < header || o + size > end) return;
    yield { type: String.fromCharCode(view.getUint8(o + 4), view.getUint8(o + 5), view.getUint8(o + 6), view.getUint8(o + 7)), start: o, body: o + header, end: o + size };
    o += size;
  }
}
const hex = (view, offset, length) => Array.from({ length }, (_, i) => view.getUint8(offset + i).toString(16).padStart(2, '0')).join('');
const CANON_META = '85c0b687820f11e08111f4ce462b6a48', CANON_PREVIEW = 'eaf42b5e1c984b88b9fbb7dc406e4d16';
function readIsoMedia(view, out) {
  const ftyp = boxes(view, 0, view.byteLength).next().value, brands = [];
  for (let o = ftyp.body; o + 4 <= ftyp.end; o += 4) if (o !== ftyp.body + 4) brands.push(ascii(view, o, 4).trim());
  out.format = brands[0] === 'crx' ? 'cr3' : brands.some(b => b === 'avif' || b === 'avis') ? 'avif' : brands.some(b => /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(b)) ? 'heic' : 'iso-media';
  for (const box of boxes(view, ftyp.end, view.byteLength)) {
    if (box.type === 'meta') readHeif(view, out, box);
    else if (box.type === 'moov' && out.format === 'cr3') readCr3(view, out, box);
    else if (box.type === 'uuid' && box.end - box.body > 16 && hex(view, box.body, 16) === CANON_PREVIEW) out.parts.push({ kind: 'thumbnail', bytes: box.end - box.start, name: 'PRVW' });
  }
}
// HEIF keeps EXIF and XMP as items: `iinf` names them, `iloc` says where their bytes are. An EXIF item starts with the
// distance from its fifth byte to the TIFF header.
function readHeif(view, out, meta) {
  const items = new Map(), places = new Map();
  let idat = 0;
  const cstring = (o, end) => { let s = ''; while (o < end && view.getUint8(o)) s += String.fromCharCode(view.getUint8(o++)); return [s, o + 1]; };
  for (const box of boxes(view, meta.body + 4, meta.end)) {
    if (box.type === 'iinf') {
      const version = view.getUint8(box.body);
      for (const entry of boxes(view, box.body + 4 + (version === 0 ? 2 : 4), box.end)) {
        const v = view.getUint8(entry.body);
        if (entry.type !== 'infe' || v < 2) continue;
        let p = entry.body + 4;
        const id = v === 2 ? view.getUint16(p) : view.getUint32(p);
        p += (v === 2 ? 2 : 4) + 2;
        const type = ascii(view, p, 4), [, afterName] = cstring(p + 4, entry.end);
        items.set(id, { type, content: type === 'mime' ? cstring(afterName, entry.end)[0] : '' });
      }
    } else if (box.type === 'iloc') {
      const version = view.getUint8(box.body);
      let p = box.body + 4;
      const read = n => { let x = 0; for (let k = 0; k < n; k++) x = x * 256 + view.getUint8(p + k); p += n; return x; };
      const a = read(1), b = read(1), offsetSize = a >> 4, lengthSize = a & 15, baseSize = b >> 4, indexSize = version >= 1 ? b & 15 : 0;
      const count = read(version < 2 ? 2 : 4);
      for (let i = 0; i < count && p < box.end; i++) {
        const id = read(version < 2 ? 2 : 4), method = version >= 1 ? read(2) & 15 : 0;
        read(2);
        const base = read(baseSize), extents = [];
        for (let k = read(2); k > 0; k--) { if (indexSize) read(indexSize); const offset = read(offsetSize); extents.push([base + offset, read(lengthSize)]); }
        places.set(id, { method, extents });
      }
    } else if (box.type === 'idat') idat = box.body;
    else if (box.type === 'iprp') {
      // The picture's size: the largest `ispe` (a grid image lists its tiles' smaller sizes too).
      for (const ipco of boxes(view, box.body, box.end)) if (ipco.type === 'ipco') for (const prop of boxes(view, ipco.body, ipco.end))
        if (prop.type === 'ispe') { const w = view.getUint32(prop.body + 4), h = view.getUint32(prop.body + 8); if (w * h > out.width * out.height) { out.width = w; out.height = h; } }
    }
  }
  for (const [id, item] of items) {
    const place = places.get(id);
    if (!place || !place.extents.length || place.method > 1) continue;
    const [offset, length] = place.extents[0], start = offset + (place.method === 1 ? idat : 0), bytes = place.extents.reduce((s, [, n]) => s + n, 0);
    if (start + length > view.byteLength || length < 8) continue;
    if (item.type === 'Exif') {
      let tiff = start + 4 + view.getUint32(start);
      if (tiff + 8 > start + length || !(view.getUint16(tiff) === 0x4949 || view.getUint16(tiff) === 0x4d4d)) tiff = startsWith(view, start + 4, 'Exif\0\0') ? start + 10 : start + 4;
      if (!out.exif) out.exif = readTiff(view, tiff, start + length);
      out.parts.push({ kind: 'exif', bytes });
    } else if (item.type === 'mime' && /xmp|rdf/i.test(item.content)) {
      out.parts.push({ kind: 'xmp', bytes });
      out.xmp = (out.xmp || '') + new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset + start, length));
    }
  }
}
// Canon CR3: inside `moov`, a box of Canon's own holds the TIFF directories as separate structures (CMT1 the main one,
// CMT2 EXIF, CMT3 the maker note, CMT4 GPS) and a small preview (THMB); a larger preview sits in a box of its own.
function readCr3(view, out, moov) {
  for (const box of boxes(view, moov.body, moov.end)) {
    if (box.type !== 'uuid' || box.end - box.body <= 16 || hex(view, box.body, 16) !== CANON_META) continue;
    const parts = {};
    for (const inner of boxes(view, box.body + 16, box.end)) parts[inner.type] = [inner.body, inner.end];
    const size = name => parts[name] ? parts[name][1] - parts[name][0] : 0;
    if (parts.CMT1) out.exif = readTiff(view, parts.CMT1[0], parts.CMT1[1], { exif: parts.CMT2, gps: parts.CMT4, maker: parts.CMT3 });
    if (out.exif) { out.width = out.exif.pixelWidth || out.exif.mainWidth || 0; out.height = out.exif.pixelHeight || out.exif.mainHeight || 0; }
    if (size('CMT1') + size('CMT2') + size('CMT4')) out.parts.push({ kind: 'exif', bytes: size('CMT1') + size('CMT2') + size('CMT4') });
    if (size('CMT3')) out.parts.push({ kind: 'makernote', bytes: size('CMT3') });
    if (size('THMB')) out.parts.push({ kind: 'thumbnail', bytes: size('THMB'), name: 'THMB' });
  }
}
function readPng(view, out) {
  out.format = 'png';
  for (let o = 8; o + 12 <= view.byteLength;) {
    const length = view.getUint32(o), type = ascii(view, o + 4, 4), body = o + 8;
    if (type === 'IHDR') { out.width = view.getUint32(body); out.height = view.getUint32(body + 4); }
    else if (type === 'eXIf') { out.exif = readTiff(view, body, body + length); out.parts.push({ kind: 'exif', bytes: length + 12 }); }
    else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const key = ascii(view, body, 80);
      out.parts.push({ kind: key.startsWith('XML:com.adobe.xmp') ? 'xmp' : 'text', bytes: length + 12, name: key, text: type === 'tEXt' ? ascii(view, body + key.length + 1, Math.min(length - key.length - 1, 200)) : undefined });
    } else if (type === 'tIME') out.parts.push({ kind: 'text', bytes: length + 12, name: 'tIME', text: view.getUint16(body) + '-' + [1, 2].map(k => String(view.getUint8(body + 1 + k)).padStart(2, '0')).join('-') });
    else if (type === 'iCCP') out.parts.push({ kind: 'icc', bytes: length + 12 });
    else if (type === 'IEND') { if (view.byteLength - (o + 12) > 16) out.parts.push({ kind: 'trailer', bytes: view.byteLength - (o + 12) }); break; }
    o += 12 + length;
  }
}
function readWebp(view, out) {
  out.format = 'webp';
  for (let o = 12; o + 8 <= view.byteLength;) {
    const type = ascii(view, o, 4), length = view.getUint32(o + 4, true), body = o + 8;
    if (type === 'VP8X') { out.width = 1 + (view.getUint32(body + 4, true) & 0xffffff); out.height = 1 + (view.getUint32(body + 7, true) & 0xffffff); }
    else if (type === 'VP8 ' && !out.width) { out.width = view.getUint16(body + 6, true) & 0x3fff; out.height = view.getUint16(body + 8, true) & 0x3fff; }
    else if (type === 'VP8L' && !out.width) { const b = view.getUint32(body + 1, true); out.width = 1 + (b & 0x3fff); out.height = 1 + ((b >> 14) & 0x3fff); }
    else if (type === 'EXIF') { const skip = startsWith(view, body, 'Exif\0\0') ? 6 : 0; out.exif = readTiff(view, body + skip, body + length); out.parts.push({ kind: 'exif', bytes: length + 8 }); }
    else if (type === 'XMP ') out.parts.push({ kind: 'xmp', bytes: length + 8 });
    else if (type === 'ICCP') out.parts.push({ kind: 'icc', bytes: length + 8 });
    o = body + length + (length & 1);
  }
}

// ---- Embedded previews ---------------------------------------------------------------------------------------------
// The largest JPEG preview a camera raw file carries, so a picture can be shown where the browser cannot decode the raw
// data itself: Canon CR3 (the PRVW box, else the THMB thumbnail) and the TIFF family (DNG, NEF, ARW, CR2, PEF...:
// JPEG strips and JPEGInterchangeFormat blocks in the main directories and their sub-directories).
// -> { offset, length, width, height, from } or null. The preview is stored as the sensor saw it: apply the raw file's
// own orientation, not any inside the preview.
function jpegSize(view, offset, end) {
  for (let o = offset + 2; o + 9 < end;) {
    if (view.getUint8(o) !== 0xff) return null;
    const marker = view.getUint8(o + 1);
    if (SOF.includes(marker)) return { height: view.getUint16(o + 5), width: view.getUint16(o + 7) };
    if (marker === 0xda || marker === 0xd9) return null;
    o += 2 + view.getUint16(o + 2);
  }
  return null;
}
const isJpeg = (view, offset) => offset + 3 < view.byteLength && view.getUint8(offset) === 0xff && view.getUint8(offset + 1) === 0xd8 && view.getUint8(offset + 2) === 0xff;
export function embeddedPreview(buffer) {
  const view = new DataView(buffer), found = [];
  const add = (offset, length, from) => {
    if (!(length > 1000) || offset + length > view.byteLength || !isJpeg(view, offset)) return;
    const size = jpegSize(view, offset, offset + length);
    if (size) found.push({ offset, length, ...size, from });
  };
  try {
    if (view.byteLength < 16) return null;
    if (startsWith(view, 4, 'ftyp')) {
      const firstJpeg = (start, end) => { for (let o = start; o + 3 < end; o++) if (isJpeg(view, o)) return o; return -1; };
      for (const box of boxes(view, 0, view.byteLength)) {
        if (box.type === 'uuid' && box.end - box.body > 16 && hex(view, box.body, 16) === CANON_PREVIEW) { const at = firstJpeg(box.body + 16, Math.min(box.end, box.body + 96)); if (at >= 0) add(at, box.end - at, 'PRVW'); }
        if (box.type !== 'moov') continue;
        for (const inner of boxes(view, box.body, box.end)) if (inner.type === 'uuid' && inner.end - inner.body > 16 && hex(view, inner.body, 16) === CANON_META)
          for (const part of boxes(view, inner.body + 16, inner.end)) if (part.type === 'THMB') { const at = firstJpeg(part.body, Math.min(part.end, part.body + 64)); if (at >= 0) add(at, part.end - at, 'THMB'); }
      }
    } else if (view.getUint16(0) === 0x4949 || view.getUint16(0) === 0x4d4d) {
      const tiff = tiffAt(view, 0, view.byteLength), seen = new Set(), queue = [tiff.first];
      while (queue.length && seen.size < 24) {
        const at = queue.shift();
        if (!at || seen.has(at)) continue;
        seen.add(at);
        const dir = tiff.ifd(at), tags = dir.tags;
        if (dir.next) queue.push(dir.next);
        for (const sub of [].concat(tags[0x14a] || [])) queue.push(sub);
        if (tags[0x201] && tags[0x202]) add(first(tags[0x201]), first(tags[0x202]), 'JPEGInterchangeFormat');
        // A JPEG-compressed image in one strip (old-style 6, or 7 as DNG previews use).
        if ([6, 7].includes(first(tags[0x103])) && tags[0x111] !== undefined && !Array.isArray(tags[0x111]) && tags[0x117] !== undefined) add(tags[0x111], first(tags[0x117]), 'strip');
      }
    }
  } catch { /* a damaged file: whatever was found so far */ }
  return found.sort((a, b) => b.width * b.height - a.width * a.height)[0] || null;
}

// ---- Cleaning ------------------------------------------------------------------------------------------------------
// A copy of the file with everything but the picture removed. The compressed pixels are copied byte for byte, so there
// is no quality loss. The colour profile stays (it changes how the picture looks); for a JPEG stored sideways, a 34-byte
// EXIF block holding only the orientation stays, so the copy still displays upright.
// Returns null for formats this cannot rewrite; the caller then re-encodes the pixels instead.
export function stripMetadata(buffer) {
  const view = new DataView(buffer), bytes = new Uint8Array(buffer);
  if (view.byteLength < 12) return null;
  if (view.getUint16(0) === 0xffd8) return stripJpeg(view, bytes);
  if (view.getUint32(0) === 0x89504e47) return stripPng(view, bytes);
  if (startsWith(view, 0, 'RIFF') && startsWith(view, 8, 'WEBP')) return stripWebp(view, bytes);
  return null;
}
const join = chunks => { const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0)); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; };
function orientationBlock(orientation) {
  const out = new Uint8Array(36), v = new DataView(out.buffer);
  v.setUint16(0, 0xffe1); v.setUint16(2, 34);
  out.set([0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 0x2a, 0], 4);
  v.setUint32(14, 8, true); v.setUint16(18, 1, true);
  v.setUint16(20, 0x112, true); v.setUint16(22, 3, true); v.setUint32(24, 1, true); v.setUint16(28, orientation, true);
  return out;
}
function stripJpeg(view, bytes) {
  const chunks = [bytes.subarray(0, 2)], later = [];
  let orientation = 1, scan = 0, jfif = false;
  for (const { marker, start, length } of jpegSegments(view)) {
    const body = start + 4, piece = bytes.subarray(start, start + length);
    if (marker === 0xda) { scan = start; break; }
    if (marker === 0xe1 && startsWith(view, body, 'Exif\0\0')) { const exif = readTiff(view, body + 6, start + length); if (exif && exif.orientation > 1 && exif.orientation <= 8) orientation = exif.orientation; continue; }
    if (marker === 0xe0 && startsWith(view, body, 'JFIF\0')) { chunks.push(piece); jfif = true; continue; }
    const keep = (marker === 0xe2 && startsWith(view, body, 'ICC_PROFILE\0')) || (marker === 0xee && startsWith(view, body, 'Adobe'))
      || marker === 0xdb || marker === 0xc4 || marker === 0xdd || marker === 0xcc || SOF.includes(marker);
    if (keep) later.push(piece);
  }
  if (!scan) return null;
  if (orientation !== 1) chunks.push(orientationBlock(orientation));
  chunks.push(...later, bytes.subarray(scan, jpegEnd(view, scan + 2 + view.getUint16(scan + 2))));
  return join(chunks);
}
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'cICP', 'sBIT', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT']);
function stripPng(view, bytes) {
  const chunks = [bytes.subarray(0, 8)];
  for (let o = 8; o + 12 <= view.byteLength;) {
    const length = view.getUint32(o), type = ascii(view, o + 4, 4);
    if (PNG_KEEP.has(type)) chunks.push(bytes.subarray(o, o + 12 + length));
    if (type === 'IEND') break;
    o += 12 + length;
  }
  return join(chunks);
}
function stripWebp(view, bytes) {
  const chunks = [];
  for (let o = 12; o + 8 <= view.byteLength;) {
    const type = ascii(view, o, 4), length = view.getUint32(o + 4, true), size = 8 + length + (length & 1);
    if (type !== 'EXIF' && type !== 'XMP ') {
      const piece = bytes.slice(o, Math.min(view.byteLength, o + size));
      if (type === 'VP8X') piece[8] &= ~0x0c;
      chunks.push(piece);
    }
    o += size;
  }
  const out = join([bytes.slice(0, 12), ...chunks]);
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  return out;
}

// ---- Clock correction -----------------------------------------------------------------------------------------------
// "YYYY-MM-DDTHH:MM:SS" wall-clock strings, moved by whole seconds. No time zone is involved: EXIF stores what the
// camera's clock showed.
export function shiftStamp(stamp, seconds) {
  const [y, mo, d, h, mi, s] = stamp.split(/[-T:]/).map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s) + seconds * 1000).toISOString().slice(0, 19);
}
// A copy of a JPEG with every EXIF date (DateTime, DateTimeOriginal, DateTimeDigitized) moved by `seconds`. The strings
// are fixed-length, so they are overwritten in place and nothing else in the file changes.
export function shiftJpegTimes(buffer, seconds) {
  const meta = readMetadata(buffer);
  if (meta.format !== 'jpeg' || !meta.exif || !meta.exif.where.length) return null;
  const out = new Uint8Array(buffer.slice(0)), view = new DataView(out.buffer);
  for (const { offset } of meta.exif.where) {
    const was = ascii(view, offset, 19).replace(/^(\d{4}):(\d{2}):(\d{2}) /, '$1-$2-$3T');
    const now = shiftStamp(was, seconds).replace(/^(\d{4})-(\d{2})-(\d{2})T/, '$1:$2:$3 ');
    for (let i = 0; i < 19; i++) out[offset + i] = now.charCodeAt(i);
  }
  return out;
}

// Where the camera focused, as fractions of the picture as displayed (the file's orientation applied), or null.
// -> { u, v, from: 'af' | 'subject' }
export function focusPoint(meta) {
  const e = meta && meta.exif, area = e && e.focusArea;
  if (!area) return null;
  let u = area.u, v = area.v;
  if (area.from === 'subject') {
    const w = e.pixelWidth || meta.width, h = e.pixelHeight || meta.height;
    if (!(w > 0 && h > 0)) return null;
    // Stored-frame size: the decoded width and height are those of the stored picture too (orientation not applied).
    u = (area.x + .5) / w; v = (area.y + .5) / h;
  }
  if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null;
  const [uu, vv] = { 1: [u, v], 2: [1 - u, v], 3: [1 - u, 1 - v], 4: [u, 1 - v], 5: [v, u], 6: [1 - v, u], 7: [1 - v, 1 - u], 8: [v, 1 - u] }[e.orientation] || [u, v];
  return { u: +uu.toFixed(4), v: +vv.toFixed(4), from: area.from };
}

// The 35 mm-equivalent focal length, from the file when it says so, else from the sensor size the file implies.
export function focal35(exif) {
  if (!exif) return null;
  if (exif.focal35) return { value: exif.focal35, from: 'exif' };
  if (exif.focal && exif.focalPlaneXRes && exif.pixelWidth) {
    const unit = { 2: 25.4, 3: 10, 4: 1, 5: .001 }[exif.focalPlaneUnit] || 25.4, sensorW = exif.pixelWidth / exif.focalPlaneXRes * unit;
    // Equivalence is by the diagonal (43.27 mm on the 36 x 24 mm frame); the sensor's diagonal follows from its width
    // and the frame's shape. Without the pixel height the frame is taken as 3:2, where width and diagonal agree.
    const shape = exif.pixelHeight ? Math.hypot(exif.pixelWidth, exif.pixelHeight) / exif.pixelWidth : Math.hypot(36, 24) / 36;
    if (sensorW > 2 && sensorW < 70) return { value: +(exif.focal * Math.hypot(36, 24) / (sensorW * shape)).toFixed(1), from: 'sensor', sensorWidth: +sensorW.toFixed(2) };
  }
  return null;
}
