// Gate for "try another aperture": real pairs from one tripod position. The f/11 frame is given to the tool, the tool
// simulates f/2.8, and the result is compared with the photograph really taken at f/2.8.
// Pairs: RealBokeh_3MP (Seizinger et al., CC BY-NC-SA 4.0; local testing only, never redistributed), test scenes that
// have both an f/11 and an f/2.8 frame, under .cache/realbokeh/{gt,metadata}.
//   node cli/gate-aperture.mjs prepare    copies the f/11 frames to .cache/fixtures, finds each scene's focus point,
//                                         writes .cache/realbokeh/plan.json for the page to be driven with
//   (drive the page: for each plan entry, load /__photo/<fixture>, bench.aperture(settings), PUT /__save/<render>)
//   node cli/gate-aperture.mjs compare    measures the renders in .cache/renders against the real f/2.8 frames and
//                                         writes a side-by-side sheet per scene to .cache/realbokeh/sheets
// What is measured, per scene, on a grid of blocks: how much fine detail each block kept relative to the f/11 frame
// (high-frequency energy ratio, in stops of blur: 0 = as sharp as f/11). The simulation is right where its ratio
// matches the real f/2.8 frame's. Reported: correlation between the two maps, the median absolute difference in
// stops, and the same two figures for "doing nothing" (the f/11 frame itself) as the baseline to beat.
import { readFile, writeFile, mkdir, copyFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { root } from './site.mjs';

const base = path.join(root, '.cache/realbokeh'), mode = process.argv[2], TARGET = process.argv[3] || '2.8', LONG = 1600, BLOCK = 40;
const scenes = [...new Set((await readdir(path.join(base, 'gt'))).filter(f => f.endsWith('_f11.JPG')).map(f => +f.split('_')[0]))].sort((a, b) => a - b);
const meta = async id => JSON.parse(await readFile(path.join(base, 'metadata', id + '.json'), 'utf8'));
const gray = async file => { const { data, info } = await sharp(file).rotate().resize({ width: LONG, height: LONG, fit: 'inside' }).greyscale().raw().toBuffer({ resolveWithObject: true }); return { data: Float32Array.from(data, v => (v / 255) ** 2.2), width: info.width, height: info.height }; };
// Fine detail per block: energy of the image minus a 5 x 5 box blur of itself, on linear light, exposure-normalised.
function detail({ data, width, height }) {
  const mean = data.reduce((s, v) => s + v, 0) / data.length, bw = Math.floor(width / BLOCK), bh = Math.floor(height / BLOCK), out = new Float32Array(bw * bh), integral = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) integral[(y + 1) * (width + 1) + x + 1] = data[y * width + x] + integral[y * (width + 1) + x + 1] + integral[(y + 1) * (width + 1) + x] - integral[y * (width + 1) + x];
  const box = (x, y) => { const x0 = Math.max(0, x - 2), y0 = Math.max(0, y - 2), x1 = Math.min(width, x + 3), y1 = Math.min(height, y + 3); return (integral[y1 * (width + 1) + x1] - integral[y0 * (width + 1) + x1] - integral[y1 * (width + 1) + x0] + integral[y0 * (width + 1) + x0]) / ((x1 - x0) * (y1 - y0)); };
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) { let e = 0; for (let y = by * BLOCK; y < (by + 1) * BLOCK; y++) for (let x = bx * BLOCK; x < (bx + 1) * BLOCK; x++) e += ((data[y * width + x] - box(x, y)) / mean) ** 2; out[by * bw + bx] = e / (BLOCK * BLOCK); }
  return { map: out, bw, bh };
}
const quantile = (list, q) => { const s = Float64Array.from(list).sort(); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };
const correlation = (a, b) => { const n = a.length, ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n; let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; } return sab / Math.sqrt(saa * sbb || 1); };

if (mode === 'prepare') {
  await mkdir(path.join(root, '.cache/fixtures'), { recursive: true });
  const plan = [];
  for (const id of scenes) {
    const m = await meta(id), source = path.join(base, 'gt', id + '_f11.JPG'), real = path.join(base, 'gt', id + '_f' + TARGET + '.JPG');
    await copyFile(source, path.join(root, '.cache/fixtures', 'rb-' + id + '-f11.jpg'));
    // The focus point: the block of the real wide-aperture frame that kept the most of the f/11 frame's detail, among
    // blocks that have detail to keep (smoothed over 3 x 3 blocks so one sharp speck does not win).
    const a = detail(await gray(source)), b = detail(await gray(real)), floor = quantile(a.map, .6);
    let best = -Infinity, at = [.5, .5];
    for (let by = 1; by < a.bh - 1; by++) for (let bx = 1; bx < a.bw - 1; bx++) {
      let kept = 0, had = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const i = (by + dy) * a.bw + bx + dx; kept += b.map[i]; had += a.map[i]; }
      if (had / 9 < floor) continue;
      const score = kept / had;
      if (score > best) { best = score; at = [(bx + .5) / a.bw, (by + .5) / a.bh]; }
    }
    // Scene 167 (a door edge indoors): the detector picks a ceiling lamp, whose highlights differ between exposures.
    // By eye the focus is on the door handle.
    if (id === 167) at = [.70, .55];
    plan.push({ id, fixture: 'rb-' + id + '-f11.jpg', render: 'rb-' + id + '-sim' + TARGET + '.png', focusKept: +best.toFixed(2),
      settings: { focal35: m.focal_length, sourceAperture: 11, sourceCrop: 1, aperture: +TARGET, format: 'full', subject: m.focus_plane_distance, focus: at.map(v => +v.toFixed(3)), blades: 0, highlight: 0 } });
    console.log('scene', id, m.focal_length + ' mm, focused at ' + m.focus_plane_distance + ' m, focus point', at.map(v => v.toFixed(2)).join(', '), '(kept ' + best.toFixed(2) + ' of the detail there)');
  }
  await writeFile(path.join(base, 'plan.json'), JSON.stringify(plan, null, 1));
} else if (mode === 'compare') {
  const plan = JSON.parse(await readFile(path.join(base, 'plan.json'), 'utf8'));
  await mkdir(path.join(base, 'sheets'), { recursive: true });
  const all = { sim: [], none: [] };
  for (const entry of plan) {
    const source = path.join(base, 'gt', entry.id + '_f11.JPG'), real = path.join(base, 'gt', entry.id + '_f' + TARGET + '.JPG'), render = path.join(root, '.cache/renders', entry.render);
    const a = detail(await gray(source)), b = detail(await gray(real)), c = detail(await gray(render)), floor = quantile(a.map, .3);
    // Blur in stops relative to f/11, per block that had detail: log2 of the detail lost.
    const lostReal = [], lostSim = [];
    for (let i = 0; i < a.map.length; i++) if (a.map[i] > floor) { lostReal.push(Math.log2(a.map[i] / Math.max(1e-9, b.map[i]))); lostSim.push(Math.log2(a.map[i] / Math.max(1e-9, c.map[i]))); }
    const gap = lostSim.map((v, i) => Math.abs(v - lostReal[i])), nothing = lostReal.map(Math.abs), bias = quantile(lostSim.map((v, i) => v - lostReal[i]), .5);
    all.sim.push(...gap); all.none.push(...nothing);
    console.log('scene ' + String(entry.id).padStart(3) + ': blur map correlation ' + correlation(lostSim, lostReal).toFixed(2) + ', median |difference| ' + quantile(gap, .5).toFixed(2) + ' stops (doing nothing: ' + quantile(nothing, .5).toFixed(2) + '), bias ' + (bias >= 0 ? '+' : '') + bias.toFixed(2) + ' (positive = the simulation blurs more than the lens did)');
    // Side by side: the f/11 frame, the simulation, the real frame.
    const tiles = await Promise.all([source, render, real].map(file => sharp(file).rotate().resize({ width: 900, height: 900, fit: 'inside' }).toBuffer({ resolveWithObject: true })));
    const w = tiles[0].info.width, h = tiles[0].info.height;
    await sharp({ create: { width: w * 3 + 20, height: h, channels: 3, background: '#111' } }).composite(tiles.map((t, k) => ({ input: t.data, left: k * (w + 10), top: 0 }))).jpeg({ quality: 88 }).toFile(path.join(base, 'sheets', 'scene-' + entry.id + '-f11_sim' + TARGET + '_real' + TARGET + '.jpg'));
  }
  console.log('All scenes: median |difference| ' + quantile(all.sim, .5).toFixed(2) + ' stops of blur, against ' + quantile(all.none, .5).toFixed(2) + ' for the untouched f/11 frame. Sheets (f/11 | simulated | real) in .cache/realbokeh/sheets');
} else console.log('usage: node cli/gate-aperture.mjs prepare|compare [target f-number]');
