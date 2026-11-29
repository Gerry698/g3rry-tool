// B. Measure from a photograph: distances and sizes with a range, from a few things the visitor knows.
// The visitor marks anchors; core/measure.js fits the depth map to them in the worker and says how far each reading can
// be trusted. Readings the anchors cannot support are shown as a range or a bound, never as a bare number.
import { h, t, put, metres, download, baseName, debounce } from '../ui.js';
import { line, dot, label, stroke } from '../viewer.js';
import { depthFor, fitFor } from '../depth.js';
import { lens } from '../../core/camera.js';
import { readAt, between, position, contourLevels, distanceFromSize, LENS_HEIGHTS, PRESETS } from '../../core/measure.js';
import { focal35 as focalFromExif } from '../../core/exif.js';
import { png16, ply } from '../../core/files.js';

const COLOURS = { size: '#ffcf7d', distance: '#86b3cf', ground: '#94c29f', sky: '#c9b8ff' };
const state = { key: null, focal35: 26, focalKnown: false, actions: [], mode: 'read', preset: 'adult', size: PRESETS.adult, distance: 5, lensHeight: 'standing', sameDepth: false, contours: true, result: null, readings: [], drag: null, busy: false, ready: false };
let contourLayer = null, app = null, alive = false;

function adopt(photo) {
  if (state.key === photo.key) return;
  const f = focalFromExif(photo.meta.exif);
  Object.assign(state, { key: photo.key, focal35: f ? f.value : 26, focalKnown: !!f, actions: [], mode: 'read', result: null, readings: [], drag: null, ready: false });
  contourLayer = null;
}
const clamp01 = v => Math.max(0, Math.min(1, v));
const measured = () => state.actions.filter(a => a.type !== 'sky').length;

// "≈ 18 m (15–22 m)", or a range, or a bound: what a reading is allowed to claim.
function describe(reading) {
  if (!state.result || state.result.status !== 'ok') return t('measure.noscale');
  if (reading.atFar) return t('measure.atfar');
  if (reading.where === 'beyond') return t('measure.beyond', { z: metres(reading.bound) });
  if (reading.where === 'before') return t('measure.before', { z: metres(reading.bound) });
  if (!reading.firm) return t('measure.rough', { lo: metres(reading.lo), hi: metres(reading.hi) });
  return '≈ ' + metres(reading.z) + ' (' + metres(reading.lo) + ' – ' + metres(reading.hi) + ')';
}
function describeSpan(span) {
  if (!state.result || state.result.status !== 'ok') return t('measure.noscale');
  if (!span.firm) return span.ends.some(e => e.where !== 'inside') ? t('measure.span.outside') : t('measure.rough', { lo: metres(span.lo), hi: metres(span.hi) });
  return '≈ ' + metres(span.value) + ' (' + metres(span.lo) + ' – ' + metres(span.hi) + ')';
}

// Contour lines at round distances, drawn once per fit into an offscreen layer.
function buildContours(result) {
  const { width, height, logZ, far } = result, levels = contourLevels(Math.exp(logZ.reduce((m, v) => Math.min(m, v), Infinity)), far * .97).map(Math.log);
  const index = new Uint8Array(width * height);
  for (let i = 0; i < index.length; i++) { let lo = 0, hi = levels.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (levels[mid] < logZ[i]) lo = mid + 1; else hi = mid; } index[i] = lo; }
  const layer = Object.assign(document.createElement('canvas'), { width, height }), ctx = layer.getContext('2d'), image = ctx.createImageData(width, height);
  for (let y = 0; y < height - 1; y++) for (let x = 0; x < width - 1; x++) {
    const i = y * width + x;
    if (index[i] !== index[i + 1] || index[i] !== index[i + width]) { image.data[i * 4] = 255; image.data[i * 4 + 1] = 236; image.data[i * 4 + 2] = 200; image.data[i * 4 + 3] = 210; }
  }
  ctx.putImageData(image, 0, 0);
  // A label where each line first crosses one of three columns.
  const labels = [], seen = new Set();
  for (const fx of [.5, .2, .8]) {
    const x = Math.round(fx * (width - 1));
    for (let y = height - 2; y > 0; y--) { const a = index[y * width + x], b = index[(y - 1) * width + x]; if (a !== b) { const level = Math.max(a, b) - 1; if (level >= 0 && !seen.has(level)) { seen.add(level); labels.push({ u: x / width, v: y / height, text: metres(Math.exp(levels[level])) }); } } }
  }
  return { layer, labels };
}

function paint(ctx, view) {
  const { result } = state, X = view.x, Y = view.y;
  if (state.contours && contourLayer && result && result.status === 'ok') {
    ctx.globalAlpha = .75; ctx.drawImage(contourLayer.layer, 0, 0, view.width, view.height); ctx.globalAlpha = 1;
    ctx.font = '11px ui-monospace, Menlo, Consolas, monospace'; ctx.textBaseline = 'middle';
    for (const item of contourLayer.labels) { const w = ctx.measureText(item.text).width + 6; ctx.fillStyle = 'rgba(5,6,7,.7)'; ctx.fillRect(X(item.u) - w / 2, Y(item.v) - 8, w, 16); ctx.fillStyle = '#ffecc8'; ctx.fillText(item.text, X(item.u) - w / 2 + 3, Y(item.v)); }
  }
  state.actions.forEach((action, i) => {
    const colour = COLOURS[action.type], flagged = result && result.worst === i;
    if (action.type === 'size') { line(ctx, X(action.a[0]), Y(action.a[1]), X(action.b[0]), Y(action.b[1]), colour, 2.5); dot(ctx, X(action.a[0]), Y(action.a[1]), colour, 4); dot(ctx, X(action.b[0]), Y(action.b[1]), colour, 4); }
    else if (action.type === 'ground') {
      line(ctx, 0, Y(action.horizon[0]), view.width, Y(action.horizon[1]), colour, 2);
      dot(ctx, 14, Y(action.horizon[0]), colour, 7); dot(ctx, view.width - 14, Y(action.horizon[1]), colour, 7);
    } else dot(ctx, X(action.at[0]), Y(action.at[1]), colour, 6);
    if (flagged) { const at = action.at || action.a || [.5, action.horizon[0]]; label(ctx, t('measure.flag'), X(at[0]), Y(at[1]), '#e2906f'); }
  });
  if (state.drag && state.drag.b) line(ctx, X(state.drag.a[0]), Y(state.drag.a[1]), X(state.drag.b[0]), Y(state.drag.b[1]), '#fff', 2);
  for (const reading of state.readings) {
    if (reading.b) { line(ctx, X(reading.a[0]), Y(reading.a[1]), X(reading.b[0]), Y(reading.b[1]), '#fff', 2); dot(ctx, X(reading.a[0]), Y(reading.a[1]), '#fff', 3.5); dot(ctx, X(reading.b[0]), Y(reading.b[1]), '#fff', 3.5); label(ctx, reading.text, X((reading.a[0] + reading.b[0]) / 2), Y((reading.a[1] + reading.b[1]) / 2)); }
    else { dot(ctx, X(reading.a[0]), Y(reading.a[1]), '#fff', 4); label(ctx, reading.text, X(reading.a[0]), Y(reading.a[1])); }
  }
}

function reread() {
  const { result } = state;
  for (const reading of state.readings) {
    if (!result || !result.logZ) { reading.text = t('measure.noscale'); continue; }
    reading.text = reading.b ? (reading.same ? t('measure.sizeOf') : t('measure.gap')) + ' ' + describeSpan(between(result, reading.a, reading.b, reading.same)) : describe(readAt(result, reading.a[0], reading.a[1]));
  }
}

const refit = debounce(async () => {
  const photo = app.photo;
  if (!photo || !alive) return;
  if (!state.actions.length) { state.result = null; contourLayer = null; reread(); render(); return; }
  state.busy = true; render();
  try {
    const result = await fitFor(photo, { focal35: state.focal35, actions: state.actions.map(({ type, a, b, size, at, z, horizon, height }) => ({ type, a, b, size, at, z, horizon, height })) });
    if (app.photo !== photo) return;
    result.camera = lens(state.focal35, result.width, result.height);
    state.result = result;
    contourLayer = result.status === 'ok' ? buildContours(result) : null;
  } catch (error) { if (!error.superseded && app.photo === photo) { console.error(error); app.say(t('measure.failed') + ' ' + String(error.message).slice(0, 140), true); } }
  state.busy = false; reread(); render();
}, 250);

function addAction(action) { state.actions.push(action); state.mode = 'read'; refit(); render(); }

const handlers = {
  down(p) {
    const u = clamp01(p.u), v = clamp01(p.v), ground = state.actions.find(a => a.type === 'ground');
    // The horizon's two handles sit at the frame's edges.
    if (ground && (p.x < 34 || p.x > app.viewer.width - 34) && Math.abs(p.v - ground.horizon[p.x < 34 ? 0 : 1]) < .06) { state.drag = { horizon: p.x < 34 ? 0 : 1, ground }; return; }
    if (state.mode === 'distance') return addAction({ type: 'distance', at: [u, v], z: state.distance });
    if (state.mode === 'sky') return addAction({ type: 'sky', at: [u, v] });
    state.drag = { a: [u, v], b: null, mode: state.mode };
  },
  move(p) {
    if (!state.drag) return;
    if (state.drag.ground) { state.drag.ground.horizon[state.drag.horizon] = Math.max(-.5, Math.min(1.5, p.v)); app.viewer.redraw(); return; }
    state.drag.b = [clamp01(p.u), clamp01(p.v)]; app.viewer.redraw();
  },
  up(p) {
    const drag = state.drag; state.drag = null;
    if (!drag) return;
    if (drag.ground) { refit(); return; }
    const b = [clamp01(p.u), clamp01(p.v)], moved = Math.hypot((b[0] - drag.a[0]) * app.viewer.width, (b[1] - drag.a[1]) * app.viewer.height) > 8;
    if (drag.mode === 'size') { if (moved) addAction({ type: 'size', a: drag.a, b, size: state.size, preset: state.preset }); else app.viewer.redraw(); return; }
    state.readings.push(moved ? { a: drag.a, b, same: state.sameDepth } : { a: drag.a });
    if (state.readings.length > 8) state.readings.shift();
    reread(); app.viewer.redraw();
  }
};

function exportScene() {
  const scene = { version: 1, generator: 'tool.g3rry.com measure', focal35: state.focal35, far: state.result ? Math.round(state.result.far) : undefined,
    ground: (state.actions.find(a => a.type === 'ground') || null) && (({ horizon, height }) => ({ horizon, height }))(state.actions.find(a => a.type === 'ground')),
    anchors: state.actions.filter(a => a.type !== 'ground').map(a => a.type === 'size' ? { line: [a.a, a.b], size: a.size, z: +distanceFromSize(lens(state.focal35, app.photo.work.width, app.photo.work.height), a.a, a.b, a.size).toFixed(2), what: a.preset } : a.type === 'distance' ? { at: a.at, z: a.z } : { at: a.at, sky: true }),
    depthPng: 'value / 65535 maps linearly onto log distance between near and far (metres along the optical axis)' };
  if (state.result && state.result.logZ) { const lo = state.result.logZ.reduce((m, v) => Math.min(m, v), Infinity); scene.near = +Math.exp(lo).toFixed(3); }
  download(new Blob([JSON.stringify(scene, null, 2)], { type: 'application/json' }), baseName(app.photo.name) + '.scene.json');
}
async function exportDepth() {
  const { logZ, width, height, far } = state.result, lo = logZ.reduce((m, v) => Math.min(m, v), Infinity), span = Math.log(far) - lo, values = new Uint16Array(logZ.length);
  for (let i = 0; i < values.length; i++) values[i] = Math.round(clamp01((logZ[i] - lo) / span) * 65535);
  download(await png16(values, width, height), baseName(app.photo.name) + '.depth16.png');
}
function exportPly() {
  const { logZ, width, height, far, camera } = state.result, rgba = app.photo.work.rgba, points = [], colours = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x, z = Math.exp(logZ[i]);
    if (z >= far * .97) continue;
    points.push(...position(camera, (x + .5) / width, (y + .5) / height, z)); colours.push(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
  }
  download(ply(Float32Array.from(points), Uint8Array.from(colours)), baseName(app.photo.name) + '.ply');
}

function render() {
  if (!alive) return;
  const { panel, photo } = app;
  panel.replaceChildren();
  if (!photo) { put(panel, h('div', { class: 'card' }, h('h2', { i18n: 'measure.title' }), h('p', { class: 'lede', i18n: 'measure.intro' }), h('p', { class: 'note warn', i18n: 'measure.estimate' }))); return; }
  const { result } = state, modeButton = (mode, key) => h('button', { type: 'button', class: state.mode === mode ? 'on' : '', i18n: key, onclick: () => { state.mode = state.mode === mode ? 'read' : mode; render(); } });
  const presetSelect = h('select', { onchange: event => { state.preset = event.target.value; if (PRESETS[state.preset]) state.size = PRESETS[state.preset]; render(); } }, [...Object.keys(PRESETS), 'custom'].map(key => h('option', { value: key, selected: key === state.preset }, t('preset.' + key))));
  const hasGround = state.actions.some(a => a.type === 'ground');
  const hint = { size: 'measure.hint.size', distance: 'measure.hint.distance', sky: 'measure.hint.sky', read: state.actions.length ? 'measure.hint.read' : 'measure.hint.start' }[state.mode];

  put(panel, h('div', { class: 'card' }, h('h2', { i18n: 'measure.title' }), h('p', { class: 'note warn', i18n: 'measure.estimate' }),
    h('div', { class: 'field' }, h('label', { i18n: 'measure.focal35' }), h('input', { type: 'number', min: 8, max: 2000, step: 1, value: state.focal35, onchange: event => { const v = +event.target.value; if (v > 0) { state.focal35 = v; refit(); } } })),
    state.focalKnown ? null : h('p', { class: 'note', i18n: 'measure.focal.ask' })));

  put(panel, h('div', { class: 'card' }, h('h3', { i18n: 'measure.anchors' }),
    h('div', { class: 'field' }, presetSelect, h('input', { type: 'number', min: .01, step: .01, value: state.size, onchange: event => { state.size = +event.target.value || state.size; state.preset = 'custom'; render(); } })),
    h('div', { class: 'buttons' }, modeButton('size', 'measure.add.size'),
      h('button', { type: 'button', disabled: hasGround, i18n: 'measure.add.ground', onclick: () => addAction({ type: 'ground', horizon: [.5, .5], height: LENS_HEIGHTS[state.lensHeight], lens: state.lensHeight }) }),
      modeButton('distance', 'measure.add.distance'), modeButton('sky', 'measure.add.sky')),
    state.mode === 'distance' ? h('div', { class: 'field' }, h('label', { i18n: 'measure.distance.value' }), h('input', { type: 'number', min: .1, step: .1, value: state.distance, onchange: event => { state.distance = +event.target.value || state.distance; } })) : null,
    h('p', { class: 'note', i18n: hint }),
    h('div', { class: 'list' }, state.actions.map((action, i) => {
      const group = result && result.groups && result.groups[i], flagged = result && result.worst === i;
      const value = action.type === 'size' ? h('input', { type: 'number', min: .01, step: .01, value: action.size, onchange: event => { action.size = +event.target.value || action.size; refit(); } })
        : action.type === 'distance' ? h('input', { type: 'number', min: .1, step: .1, value: action.z, onchange: event => { action.z = +event.target.value || action.z; refit(); } })
        : action.type === 'ground' ? h('select', { onchange: event => { action.lens = event.target.value; action.height = LENS_HEIGHTS[action.lens]; refit(); } }, Object.keys(LENS_HEIGHTS).map(key => h('option', { value: key, selected: key === action.lens }, t('lens.' + key) + ' ' + LENS_HEIGHTS[key] + ' m'))) : h('span');
      const sub = group && Number.isFinite(group.z) && action.type !== 'sky' ? (action.type === 'ground' ? '' : metres(group.z) + ' · ') + (Number.isFinite(group.loo) ? t('measure.loo', { pct: (Math.expm1(group.loo) * 100).toFixed(0) }) : Number.isFinite(group.residual) ? t('measure.residual', { pct: (Math.expm1(group.residual) * 100).toFixed(0) }) : '') : '';
      return h('div', { class: 'item' + (flagged ? ' flag' : '') }, h('span', { class: 'dot', style: null }), h('div', {}, h('div', {}, t('anchor.' + action.type) + (action.preset && action.preset !== 'custom' ? ' · ' + t('preset.' + action.preset) : '')), h('div', { class: 'sub' }, sub)), value,
        h('button', { class: 'x', type: 'button', 'aria-label': t('measure.remove'), onclick: () => { state.actions.splice(i, 1); refit(); render(); } }, '×'));
    }))));
  panel.querySelectorAll('.item .dot').forEach((node, i) => { node.style.background = COLOURS[state.actions[i].type]; });

  const statusKey = state.busy ? 'measure.status.busy' : !state.ready ? 'measure.status.depth' : !state.actions.length ? 'measure.status.none' : !result ? 'measure.status.busy'
    : result.status === 'shape' || measured() < 2 ? 'measure.status.shape' : result.status === 'conflict' ? 'measure.status.conflict' : 'measure.status.ok';
  const summary = h('div', { class: 'card' }, h('h3', { i18n: 'measure.result' }), h('p', { class: 'note ' + (statusKey === 'measure.status.conflict' ? 'warn' : statusKey === 'measure.status.ok' ? 'good' : '') }, t(statusKey)));
  if (result && result.status === 'ok') put(summary, h('dl', { class: 'rows' },
    h('dt', { i18n: 'measure.agree' }), h('dd', {}, '± ' + (Math.expm1(result.sigma) * 100).toFixed(0) + '%' + (result.tested ? '' : ' ' + t('measure.agree.prior'))),
    h('dt', { i18n: 'measure.spanrow' }), h('dd', {}, metres(result.span.zNear) + ' – ' + metres(result.span.zFar)),
    h('dt', { i18n: 'measure.farrow' }), h('dd', {}, metres(result.far))));
  put(summary, 
    h('div', { class: 'seg' }, h('button', { type: 'button', class: state.sameDepth ? '' : 'on', i18n: 'measure.mode.gap', onclick: () => { state.sameDepth = false; render(); } }), h('button', { type: 'button', class: state.sameDepth ? 'on' : '', i18n: 'measure.mode.size', onclick: () => { state.sameDepth = true; render(); } })),
    h('p', { class: 'note', i18n: state.sameDepth ? 'measure.mode.size.hint' : 'measure.mode.gap.hint' }),
    h('div', { class: 'buttons' }, h('button', { type: 'button', class: state.contours ? 'on' : '', i18n: 'measure.contours', onclick: () => { state.contours = !state.contours; render(); } }),
      h('button', { type: 'button', disabled: !state.readings.length, i18n: 'measure.clear', onclick: () => { state.readings = []; render(); } })),
    h('div', { class: 'list' }, state.readings.map(reading => h('div', { class: 'note mono' }, reading.text))));
  put(panel, summary);

  const ok = result && result.status === 'ok';
  put(panel, h('div', { class: 'card' }, h('h3', { i18n: 'measure.export' }), h('div', { class: 'buttons' },
    h('button', { type: 'button', disabled: !ok, i18n: 'measure.export.ply', onclick: exportPly }), h('button', { type: 'button', disabled: !ok, i18n: 'measure.export.depth', onclick: exportDepth }),
    h('button', { type: 'button', disabled: !state.actions.length, i18n: 'measure.export.scene', onclick: exportScene })), h('p', { class: 'note', i18n: 'measure.export.note' })));
  put(panel, h('div', { class: 'card' }, h('h3', { i18n: 'measure.how.title' }), h('p', { class: 'note', i18n: 'measure.how' })));
  app.viewer.redraw();
}

export default {
  enter(context) {
    app = context; alive = true;
    if (app.photo) {
      adopt(app.photo);
      app.viewer.setTool(paint, handlers);
      if (!state.ready) (async () => {
        const photo = app.photo;
        try {
          app.say(t('depth.working'));
          const info = await app.withModel(() => depthFor(photo));
          if (app.photo !== photo) return;
          state.ready = true;
          if (alive) { app.say(t('depth.ready', { device: info.device === 'webgpu' ? 'WebGPU' : 'WebAssembly', ms: info.ms })); render(); if (state.actions.length) refit(); }
        } catch (error) { console.error(error); if (alive) app.say(t('depth.failed') + ' ' + String(error.message).slice(0, 160), true); }
      })();
    }
    render();
  },
  leave() { alive = false; }
};
