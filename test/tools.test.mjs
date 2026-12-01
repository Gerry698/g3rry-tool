// Tests for the parts of the core the tools hand results back with: metadata, file writers, sun and shadow geometry.
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { inflateSync } from 'node:zlib';
import { readMetadata, stripMetadata, shiftJpegTimes, shiftStamp, focal35, embeddedPreview, focusPoint } from '../core/exif.js';
import { png16, ply, zip, crc32, csv } from '../core/files.js';
import { sunAt, timesAtAltitude } from '../core/sun.js';
import { altitudeOfPoint, altitudeFromShadow, withUncertainty, seaDip } from '../core/shadow.js';
import { wallToUtc, utcToWall, offsetMinutes } from '../core/zone.js';
import { blurFraction, blurGain, depthOfField } from '../core/optics.js';
import { lens } from '../core/camera.js';
import { distanceFromSize, position } from '../core/measure.js';

const arrayBuffer = buffer => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
async function fixture(orientation = 1) {
  const pixels = Buffer.alloc(64 * 48 * 3, 120);
  return arrayBuffer(await sharp(pixels, { raw: { width: 64, height: 48, channels: 3 } }).withExif({
    IFD0: { Make: 'Maker', Model: 'Maker One' },
    IFD2: { FNumber: '18/10', FocalLength: '68/10', FocalLengthIn35mmFilm: '26', DateTimeOriginal: '2024:03:09 23:59:30', BodySerialNumber: 'ABC123' },
    IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '33/1 51/1 3600/100', GPSLongitudeRef: 'E', GPSLongitude: '151/1 12/1 0/1' }
  }).withMetadata({ orientation }).jpeg().toBuffer());
}

test('metadata is read, and a cleaned copy carries none of it', async () => {
  const file = await fixture(), meta = readMetadata(file);
  assert.equal(meta.format, 'jpeg');
  assert.deepEqual([meta.width, meta.height], [64, 48]);
  assert.equal(meta.exif.camera, 'Maker One');
  assert.equal(meta.exif.taken, '2024-03-09T23:59:30');
  assert.equal(meta.exif.bodySerial, 'ABC123');
  assert.ok(Math.abs(meta.exif.gps.lat + 33.86) < 1e-6 && Math.abs(meta.exif.gps.lon - 151.2) < 1e-6);
  assert.deepEqual(focal35(meta.exif), { value: 26, from: 'exif' });
  const clean = stripMetadata(file), after = readMetadata(arrayBuffer(Buffer.from(clean)));
  assert.equal(after.exif, null);
  // Only the colour profile stays: it changes how the picture looks and says nothing about who took it.
  assert.deepEqual(after.parts.filter(part => part.kind !== 'icc'), []);
  // The picture itself is untouched: both decode to the same pixels.
  const [a, b] = await Promise.all([sharp(Buffer.from(file)).raw().toBuffer(), sharp(Buffer.from(clean)).raw().toBuffer()]);
  assert.ok(a.equals(b));
});

test('HEIF (AVIF here) keeps EXIF as an item: it is found, GPS included', async () => {
  const pixels = Buffer.alloc(64 * 48 * 3, 90);
  const avif = arrayBuffer(await sharp(pixels, { raw: { width: 64, height: 48, channels: 3 } }).withExif({
    IFD0: { Make: 'Maker', Model: 'Maker One' }, IFD2: { DateTimeOriginal: '2024:03:09 23:59:30' },
    IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '33/1 51/1 3600/100', GPSLongitudeRef: 'E', GPSLongitude: '151/1 12/1 0/1' }
  }).avif().toBuffer());
  const meta = readMetadata(avif);
  assert.equal(meta.format, 'avif');
  assert.deepEqual([meta.width, meta.height], [64, 48]);
  assert.equal(meta.exif.camera, 'Maker One');
  assert.equal(meta.exif.taken, '2024-03-09T23:59:30');
  assert.ok(Math.abs(meta.exif.gps.lat + 33.86) < 1e-6 && Math.abs(meta.exif.gps.lon - 151.2) < 1e-6);
  assert.ok(meta.parts.some(part => part.kind === 'exif'));
  // Not rewritten in place: the tool re-encodes the pixels instead.
  assert.equal(stripMetadata(avif), null);
  // The same container named as HEIC (what an iPhone writes) is read the same way.
  const heic = new Uint8Array(avif.slice(0)), text = new TextDecoder('latin1').decode(heic.subarray(0, 40));
  for (let at = text.indexOf('avif'); at >= 0; at = text.indexOf('avif', at + 1)) heic.set([0x68, 0x65, 0x69, 0x63], at);
  const meta2 = readMetadata(heic.buffer);
  assert.equal(meta2.format, 'heic');
  assert.equal(meta2.exif.camera, 'Maker One');
});

test('a raw file in the TIFF family: its JPEG preview is found', async () => {
  // A DNG-like file: a main directory holding an uncompressed 4 x 4 thumbnail, and a sub-directory with a JPEG preview
  // in one strip (compression 7).
  const jpeg = await sharp(Buffer.from(Array.from({ length: 96 * 64 * 3 }, (_, i) => (i * 7919) % 251)), { raw: { width: 96, height: 64, channels: 3 } }).jpeg().toBuffer();
  const entries = (list, at) => { const b = Buffer.alloc(2 + list.length * 12 + 4); b.writeUInt16LE(list.length, 0); list.forEach(([tag, type, count, value], i) => { b.writeUInt16LE(tag, 2 + i * 12); b.writeUInt16LE(type, 4 + i * 12); b.writeUInt32LE(count, 6 + i * 12); b.writeUInt32LE(value, 10 + i * 12); }); return b; };
  const ifd0At = 8, subAt = 200, jpegAt = 400, thumbAt = 300;
  const file = Buffer.alloc(jpegAt + jpeg.length);
  file.write('II', 0, 'latin1'); file.writeUInt16LE(42, 2); file.writeUInt32LE(ifd0At, 4);
  entries([[0xfe, 4, 1, 1], [0x100, 4, 1, 4], [0x101, 4, 1, 4], [0x103, 3, 1, 1], [0x111, 4, 1, thumbAt], [0x117, 4, 1, 48], [0x14a, 4, 1, subAt]]).copy(file, ifd0At);
  entries([[0xfe, 4, 1, 1], [0x100, 4, 1, 96], [0x101, 4, 1, 64], [0x103, 3, 1, 7], [0x111, 4, 1, jpegAt], [0x117, 4, 1, jpeg.length]]).copy(file, subAt);
  jpeg.copy(file, jpegAt);
  const preview = embeddedPreview(arrayBuffer(file));
  assert.deepEqual([preview.offset, preview.length, preview.width, preview.height], [jpegAt, jpeg.length, 96, 64]);
  assert.equal(embeddedPreview(await fixture()), null);
});

test('where the camera focused, on the picture as displayed', () => {
  // A phone's SubjectArea (a rectangle, centre first) on a 4032 x 3024 stored frame shown turned 90 degrees clockwise.
  const phone = { width: 4032, height: 3024, exif: { orientation: 6, pixelWidth: 4032, pixelHeight: 3024, focusArea: { x: 1007.5, y: 755.5, from: 'subject' } } };
  assert.deepEqual(focusPoint(phone), { u: .75, v: .25, from: 'subject' });
  // Canon AF points, already fractions of the stored frame, shown turned counter-clockwise.
  assert.deepEqual(focusPoint({ exif: { orientation: 8, focusArea: { u: .2, v: .3, from: 'af' } } }), { u: .3, v: .8, from: 'af' });
  assert.equal(focusPoint({ exif: { orientation: 1, focusArea: null } }), null);
});

test('a sideways JPEG keeps only its orientation when cleaned', async () => {
  const file = await fixture(6);
  assert.equal(readMetadata(file).exif.orientation, 6);
  const clean = stripMetadata(file), after = readMetadata(arrayBuffer(Buffer.from(clean)));
  assert.equal(after.exif.orientation, 6);
  assert.equal(after.exif.gps, null);
  assert.equal(after.exif.camera, null);
  assert.equal((await sharp(Buffer.from(clean)).metadata()).orientation, 6);
});

test('PNG text chunks are removed without touching the image', async () => {
  const png = await sharp(Buffer.alloc(20 * 10 * 3, 9), { raw: { width: 20, height: 10, channels: 3 } }).png().withExif({ IFD0: { Artist: 'Someone' } }).toBuffer();
  const before = readMetadata(arrayBuffer(png)), clean = Buffer.from(stripMetadata(arrayBuffer(png))), after = readMetadata(arrayBuffer(clean));
  assert.equal(before.format, 'png');
  assert.ok(before.parts.length > 0);
  assert.equal(after.parts.filter(p => p.kind !== 'icc').length, 0);
  assert.ok((await sharp(png).raw().toBuffer()).equals(await sharp(clean).raw().toBuffer()));
});

test('clock correction rewrites the EXIF dates in place, across midnight', async () => {
  const file = await fixture(), shifted = shiftJpegTimes(file, 45);
  assert.equal(shifted.length, file.byteLength);
  assert.equal(readMetadata(arrayBuffer(Buffer.from(shifted))).exif.taken, '2024-03-10T00:00:15');
  assert.equal(shiftStamp('2023-06-13T19:26:44', 3091), '2023-06-13T20:18:15');
  assert.equal(shiftStamp('2024-03-01T00:10:00', -1200), '2024-02-29T23:50:00');
});

test('16-bit PNG decodes to the values written', async () => {
  const width = 7, height = 5, values = Uint16Array.from({ length: width * height }, (_, i) => i * 1871 % 65536);
  const bytes = Buffer.from(await (await png16(values, width, height)).arrayBuffer());
  const { data, info } = await sharp(bytes).toColourspace('grey16').raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [width, height]);
  assert.deepEqual(Array.from(new Uint16Array(data.buffer, data.byteOffset, width * height)), Array.from(values));
});

test('ZIP has a readable directory and correct checksums', async () => {
  const entries = [{ name: 'a.jpg', bytes: new Uint8Array([1, 2, 3, 4]) }, { name: '照片 2.jpg', bytes: new Uint8Array(1000).fill(7) }];
  const bytes = Buffer.from(await zip(entries).arrayBuffer()), end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 10), 2);
  let at = bytes.readUInt32LE(end + 16);
  for (const entry of entries) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50);
    const nameLength = bytes.readUInt16LE(at + 28), local = bytes.readUInt32LE(at + 42), size = bytes.readUInt32LE(at + 24);
    assert.equal(bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8'), entry.name);
    const start = local + 30 + bytes.readUInt16LE(local + 26);
    assert.ok(bytes.subarray(start, start + size).equals(Buffer.from(entry.bytes)));
    assert.equal(bytes.readUInt32LE(at + 16), crc32(entry.bytes));
    at += 46 + nameLength;
  }
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('PLY and CSV', async () => {
  const cloud = Buffer.from(await ply(new Float32Array([1, 2, -3, 4, 5, -6]), new Uint8Array([255, 0, 0, 0, 255, 0])).arrayBuffer());
  const header = cloud.toString('latin1').split('end_header\n')[0];
  assert.match(header, /element vertex 2/);
  assert.equal(cloud.length - header.length - 'end_header\n'.length, 30);
  // The file starts with a byte-order mark, then the rows.
  const table = Buffer.from(await csv([['a', 'b'], ['x,y', 'he said "hi"']]).arrayBuffer());
  assert.deepEqual([...table.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(table.subarray(3).toString('utf8'), 'a,b\r\n"x,y","he said ""hi"""\r\n');
});

test('sun position: New York, 13 June 2023', () => {
  // Published sunset for New York that day is 20:28 EDT (apparent upper limb on the horizon: centre about -0.27 deg).
  const lat = 40.7128, lon = -74.006, day = wallToUtc('2023-06-13T00:00:00', 'America/New_York');
  const set = timesAtAltitude(day, lat, lon, -.27).find(c => !c.rising);
  assert.ok(Math.abs(set.ms - wallToUtc('2023-06-13T20:28:00', 'America/New_York')) < 2 * 60000, utcToWall(set.ms, 'America/New_York'));
  // Solar noon: the sun is due south and near 90 - latitude + declination (23.2 deg that day).
  const noon = sunAt(wallToUtc('2023-06-13T12:56:00', 'America/New_York'), lat, lon);
  assert.ok(Math.abs(noon.azimuth - 180) < 1.5 && Math.abs(noon.altitude - 72.5) < .3, JSON.stringify(noon));
  assert.equal(offsetMinutes(day, 'America/New_York'), -240);
  assert.equal(offsetMinutes(wallToUtc('2023-01-13T00:00:00', 'America/New_York'), 'America/New_York'), -300);
});

test('shadow geometry: a pole as tall as its shadow means 45 degrees', () => {
  // A level camera 1.5 m up with a 36 mm lens. A 2 m pole stands 10 m ahead; its shadow runs 2 m to the right.
  const width = 3000, height = 2000, camera = lens(36, width, height);
  const project = ([x, y, z]) => [(x / -z / camera.tanX + 1) / 2, (1 - y / -z / camera.tanY) / 2];
  const base = project([0, -1.5, -10]), top = project([0, .5, -10]), tip = project([2, -1.5, -10]);
  const result = altitudeFromShadow(36, width, height, [.5, .5], base, top, tip);
  assert.ok(Math.abs(result.altitude - 45) < .01, String(result.altitude));
  // The shadow points right, so the sun is to the left, square to the view.
  assert.ok(Math.abs(result.bearing + 90) < .01, String(result.bearing));
  const range = withUncertainty((h, [b, t, s]) => altitudeFromShadow(36, width, height, h, b, t, s)?.altitude, [.5, .5], [base, top, tip], .003, width, height);
  assert.ok(range.lo < 45 && range.hi > 45 && range.hi - range.lo < 12, JSON.stringify(range));
  // A point one tenth of the half-height above a centred horizon: atan(0.1 * tanY).
  assert.ok(Math.abs(altitudeOfPoint(36, width, height, [.5, .5], [.5, .45]) - Math.atan(.1 * camera.tanY) * 180 / Math.PI) < .01);
  assert.ok(Math.abs(seaDip(9) - .088) < .001);
});

test('optics and size-to-distance', () => {
  // 50 mm at f/2 focused at 3 m, a point at infinity: c = f^2 / (N (s - f)) = 0.424 mm on a 36 mm frame.
  assert.ok(Math.abs(blurFraction(50, 2, 3, 1e9) * 36 - .4237) < .001);
  assert.ok(Math.abs(blurGain(50, 2, 3) - blurFraction(50, 2, 3, 1e12)) < 1e-9);
  const dof = depthOfField(50, 8, 5);
  assert.ok(dof.near < 5 && dof.far > 5 && dof.hyperfocal > 10);
  // A 1.7 m person spanning a quarter of a landscape frame's height at 24 mm stands 6.8 m away.
  const camera = lens(24, 3000, 2000), z = distanceFromSize(camera, [.5, .4], [.5, .65], 1.7);
  assert.ok(Math.abs(z - 6.8) < 1e-9);
  assert.deepEqual(position(camera, .5, .5, 4).map(v => Math.abs(v)), [0, 0, 4]);
});
