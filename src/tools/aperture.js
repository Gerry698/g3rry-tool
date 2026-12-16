// A. Try another aperture: the visitor's own photograph as another lens, sensor or f-number would have drawn it.
// The depth network gives relative inverse depth; blur-circle size is linear in inverse depth, so one focus point and
// one constant are all the renderer needs (see core/optics.js). Blur can only be added: what the original lens already
// blurred stays blurred.
import { h, t, put, download, baseName, debounce } from '../ui.js';
import { dot } from '../viewer.js';
import { depthFor, inverseFor } from '../depth.js';
import { DepthOfField, reachTiles, PASSES } from '../dof.js';
import { FORMATS, STOPS, TYPICAL, FRAMINGS, blurGain, depthOfField, guessSubject, subjectDistance } from '../../core/optics.js';
import { focal35 as focalFromExif, focusPoint } from '../../core/exif.js';
import { png16 } from '../../core/files.js';

const MAX_RADIUS = .07;   // largest blur radius drawn, as a fraction of the long side
const state = { key: null, focus: [.5, .5], focusFrom: null, framing: null, aperture: 1.8, format: 'full', blades: 0, highlight: 1.5, split: 0, focal35: 26, sourceAperture: 1.8, sourceCrop: 3.6, subject: 1.5, subjectTouched: false, kind: 'phone', known: false };
let renderer = null, depth = null, depthFocal = null, running = 0, alive = false;

// The depth map's zero depends on the focal length (core/zero.js): after the visitor changes it, fetch the map again
// (the worker keeps the expensive part). Returns false when something newer has taken over.
async function rezero(app) {
  const photo = app.photo, focal = state.focal35;
  try {
    const inverse = await inverseFor(photo, focal);
    if (!alive || app.photo !== photo || state.focal35 !== focal) return false;
    depth = inverse; depthFocal = focal;
    if (renderer) renderer.setDepth(depth.inv, depth.width, depth.height);
    return true;
  } catch (error) { if (!error.superseded) console.error(error); return false; }
}

function adopt(photo) {
  if (state.key === photo.key) return;
  const e = photo.meta.exif || {}, f = focalFromExif(e), point = focusPoint(photo.meta);
  // Start where the camera focused when the file says (Canon's in-focus AF points, a phone's subject area).
  state.key = photo.key; state.focus = point ? [point.u, point.v] : [.5, .5]; state.focusFrom = point ? point.from : null; state.split = 0; state.subjectTouched = false; state.framing = null; depth = null;
  state.known = !!(f && e.aperture);
  if (state.known) {
    state.focal35 = f.value; state.sourceAperture = e.aperture; state.sourceCrop = e.focal ? Math.max(.5, f.value / e.focal) : 1;
    state.kind = state.sourceCrop > 2.5 ? 'phone' : 'camera';
  } else Object.assign(state, { focal35: TYPICAL.phone.focal35, sourceAperture: TYPICAL.phone.aperture, sourceCrop: TYPICAL.phone.crop, kind: 'phone' });
  state.subject = guessSubject(state.focal35, photo.width, photo.height);
  // Start from a setting that shows something: two stops wider than the original on a full frame, at least f/1.8.
  state.format = 'full'; state.aperture = STOPS.findLast(stop => stop <= Math.max(1.4, Math.min(2.8, state.sourceAperture * state.sourceCrop / 4))) || 1.4;
}

// The numbers behind the picture: equivalent f-numbers, and the blur gain the renderer uses.
function optics() {
  const crop = FORMATS.find(f => f.id === state.format).crop, targetEq = state.aperture * crop, sourceEq = state.sourceAperture * state.sourceCrop;
  const inv = depth ? sample(state.focus) : .5, focusInv = Math.max(.02, inv);
  const k1 = blurGain(state.focal35, targetEq, state.subject), k0 = blurGain(state.focal35, sourceEq, state.subject);
  // Blur circles add in quadrature: what must be added to the original's own blur to reach the target's.
  const added = Math.sqrt(Math.max(0, k1 * k1 - k0 * k0));
  return { crop, targetEq, sourceEq, inv, gain: added / focusInv, k1, k0, dof: depthOfField(state.focal35, targetEq, state.subject), nothing: k1 <= k0 };
}
// Hands the current settings to the renderer.
function apply() {
  const o = optics(), tiles = reachTiles(depth.inv, depth.width, depth.height, o.gain, o.inv, MAX_RADIUS);
  renderer.setParams({ gain: o.gain, focus: o.inv, maxRadius: MAX_RADIUS, blades: state.blades, highlight: state.highlight }, tiles.tile, tiles.width, tiles.height);
  return { o, tiles };
}
function sample([u, v]) {
  const { inv, width, height } = depth, x = Math.round(u * (width - 1)), y = Math.round(v * (height - 1)), values = [];
  for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < width && yy < height) values.push(inv[yy * width + xx]); }
  return values.sort((a, b) => a - b)[values.length >> 1];
}

export default {
  enter(app) {
    const { photo, panel, viewer } = app;
    alive = true;
    if (!photo) { put(panel, h('div', { class: 'card' }, h('h2', { i18n: 'aperture.title' }), h('p', { class: 'lede', i18n: 'aperture.intro' }), h('p', { class: 'note', i18n: 'aperture.limits' }))); return; }
    adopt(photo);
    const out = { eq: h('output'), blur: h('output'), dof: h('output'), note: h('p', { class: 'note' }), stop: h('output'), subject: null };
    const refresh = () => {
      if (!depth || !renderer) return;
      if (depthFocal !== state.focal35) { rezero(app).then(fresh => { if (fresh) refresh(); }); return; }
      const { o, tiles } = apply();
      renderer.setView({ split: state.split });
      out.eq.textContent = 'ƒ/' + state.aperture + (o.crop !== 1 ? ' → ƒ/' + +o.targetEq.toFixed(1) + ' eq.' : '');
      out.blur.textContent = (tiles.largest * 2 * 100).toFixed(1) + '%';
      out.dof.textContent = o.dof.far === Infinity ? '≥ ' + o.dof.near.toFixed(1) + ' m' : o.dof.near.toFixed(2) + ' – ' + o.dof.far.toFixed(2) + ' m';
      out.note.textContent = o.nothing ? t('aperture.nothing', { eq: +o.sourceEq.toFixed(1) }) : tiles.largest >= MAX_RADIUS * .999 ? t('aperture.capped') : '';
      out.note.className = 'note' + (o.nothing ? ' warn' : '');
      viewer.redraw();
      loop();
    };
    const loop = () => {
      const token = ++running;
      const frame = () => {
        if (token !== running || !alive || !renderer) return;
        const { canvas } = renderer, more = renderer.step(canvas.width, canvas.height) && renderer.step(canvas.width, canvas.height);
        renderer.show(canvas.width, canvas.height);
        if (more) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    };
    const later = debounce(refresh, 30);

    const stopIndex = Math.max(0, STOPS.indexOf(state.aperture));
    const number = (key, value, set, attrs = {}) => h('input', { type: 'number', value, step: 'any', ...attrs, oninput: event => { const v = +event.target.value; if (v > 0) { set(v); later(); } } });
    const subjectInput = number('subject', state.subject, v => { state.subject = v; state.subjectTouched = true; state.framing = null; for (const b of framing.children) b.classList.remove('on'); }, { min: .1, step: .1 });
    // Framings a person can name, turned into a distance for this lens and frame (core/optics.js FRAMINGS).
    const framing = h('div', { class: 'seg wide' }, FRAMINGS.map(([name, tall]) => h('button', { type: 'button', class: state.framing === tall ? 'on' : '', i18n: 'aperture.framing.' + name, title: t('aperture.framing.title', { m: tall }), onclick: event => {
      state.framing = tall; state.subject = subjectDistance(state.focal35, tall, photo.width, photo.height); state.subjectTouched = true; subjectInput.value = state.subject;
      for (const b of framing.children) b.classList.toggle('on', b === event.currentTarget);
      later();
    } })));
    // A new focal length moves the distance when it is still the guess or a framing (the same framing, another lens).
    const sourceFocal = number('focal', state.focal35, v => { state.focal35 = v; if (state.framing || !state.subjectTouched) { state.subject = state.framing ? subjectDistance(v, state.framing, photo.width, photo.height) : guessSubject(v, photo.width, photo.height); subjectInput.value = state.subject; } }, { min: 8, max: 2000, step: 1 });
    const sourceAperture = number('ap', state.sourceAperture, v => { state.sourceAperture = v; }, { min: .7, max: 64, step: .1 });
    const kind = h('div', { class: 'seg' }, ['phone', 'camera'].map(name => h('button', { type: 'button', class: state.kind === name ? 'on' : '', i18n: 'aperture.kind.' + name, onclick: event => {
      state.kind = name; Object.assign(state, { focal35: TYPICAL[name].focal35, sourceAperture: TYPICAL[name].aperture, sourceCrop: TYPICAL[name].crop });
      sourceFocal.value = state.focal35; sourceAperture.value = state.sourceAperture;
      if (state.framing || !state.subjectTouched) { state.subject = state.framing ? subjectDistance(state.focal35, state.framing, photo.width, photo.height) : guessSubject(state.focal35, photo.width, photo.height); subjectInput.value = state.subject; }
      for (const b of event.target.parentNode.children) b.classList.toggle('on', b === event.target);
      later();
    } })));
    const slider = h('input', { type: 'range', min: 0, max: STOPS.length - 1, step: 1, value: stopIndex, oninput: event => { state.aperture = STOPS[+event.target.value]; later(); } });
    const format = h('select', { onchange: event => { state.format = event.target.value; later(); } }, FORMATS.map(f => h('option', { value: f.id, selected: f.id === state.format }, t('format.' + f.id))));
    const blades = h('select', { onchange: event => { state.blades = +event.target.value; later(); } }, [[0, 'aperture.round'], [9, 'aperture.blades9'], [7, 'aperture.blades7'], [5, 'aperture.blades5']].map(([n, key]) => h('option', { value: n, selected: n === state.blades }, t(key))));
    const highlight = h('input', { type: 'range', min: 0, max: 6, step: .25, value: state.highlight, oninput: event => { state.highlight = +event.target.value; later(); } });
    const split = h('input', { type: 'range', min: 0, max: 1, step: .005, value: state.split, oninput: event => { state.split = +event.target.value; if (renderer && renderer.target) { renderer.setView({ split: state.split }); renderer.show(renderer.canvas.width, renderer.canvas.height); } } });
    const hold = h('button', { type: 'button', i18n: 'aperture.hold' });
    const peek = on => { if (renderer && renderer.target) { renderer.setView({ split: state.split, original: on }); renderer.show(renderer.canvas.width, renderer.canvas.height); } };
    hold.addEventListener('pointerdown', () => peek(true));
    for (const type of ['pointerup', 'pointerleave', 'pointercancel']) hold.addEventListener(type, () => peek(false));

    const exportJpeg = async event => {
      event.target.disabled = true; app.say(t('aperture.exporting'));
      try {
        const limit = Math.min(4096, renderer.maxTexture), k = Math.min(1, limit / Math.max(photo.width, photo.height));
        const canvas = await renderer.render(Math.round(photo.width * k), Math.round(photo.height * k));
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .93));
        download(blob, baseName(photo.name) + '.f' + String(state.aperture).replace('.', '_') + '-' + state.format + '.jpg');
        app.say(t('aperture.exported', { w: canvas.width, h: canvas.height }));
      } catch (error) { app.say(t('aperture.export.failed'), true); console.error(error); }
      event.target.disabled = false; loop();
    };
    const exportDepth = async () => {
      const values = new Uint16Array(depth.inv.length);
      for (let i = 0; i < values.length; i++) values[i] = Math.round(Math.max(0, Math.min(1, depth.inv[i])) * 65535);
      download(await png16(values, depth.width, depth.height), baseName(photo.name) + '.depth16.png');
    };

    put(panel, 
      h('div', { class: 'card' }, h('h2', { i18n: 'aperture.title' }), h('p', { class: 'lede', i18n: 'aperture.how' }),
        state.focusFrom ? h('p', { class: 'note', i18n: 'aperture.focus.' + state.focusFrom }) : null),
      h('div', { class: 'card' }, h('h3', { i18n: 'aperture.source' }),
        state.known ? h('p', { class: 'note', i18n: 'aperture.source.exif' }) : [h('p', { class: 'note', i18n: 'aperture.source.ask' }), kind],
        h('div', { class: 'field' }, h('label', { i18n: 'aperture.focal35' }), sourceFocal, h('label', { i18n: 'aperture.shotAt' }), sourceAperture)),
      h('div', { class: 'card' }, h('h3', { i18n: 'aperture.target' }),
        h('div', { class: 'field' }, h('label', { i18n: 'aperture.fnumber' }), out.eq, h('div', { class: 'wide' }, slider),
          h('label', { i18n: 'aperture.format' }), format,
          h('label', { i18n: 'aperture.subject', title: t('aperture.subject.hint') }), subjectInput, framing,
          h('label', { i18n: 'aperture.shape' }), blades,
          h('label', { i18n: 'aperture.highlight' }), h('span'), h('div', { class: 'wide' }, highlight)),
        h('p', { class: 'note', i18n: 'aperture.subject.hint' }), out.note),
      h('div', { class: 'card' }, h('h3', { i18n: 'aperture.readout' }),
        h('div', { class: 'field' }, h('span', { class: 'label', i18n: 'aperture.maxblur' }), out.blur, h('span', { class: 'label', i18n: 'aperture.dof' }), out.dof),
        h('div', { class: 'field' }, h('label', { i18n: 'aperture.split' }), h('span'), h('div', { class: 'wide' }, split)),
        h('div', { class: 'buttons' }, hold, h('button', { class: 'primary', type: 'button', i18n: 'aperture.export', onclick: exportJpeg }), h('button', { type: 'button', i18n: 'aperture.exportDepth', onclick: exportDepth }))),
      h('div', { class: 'card' }, h('h3', { i18n: 'aperture.limits.title' }), h('p', { class: 'note', i18n: 'aperture.limits' })));

    viewer.setTool((ctx, view) => { if (depth) dot(ctx, view.x(state.focus[0]), view.y(state.focus[1]), '#ffcf7d', 7); },
      { down: p => { state.focus = [Math.max(0, Math.min(1, p.u)), Math.max(0, Math.min(1, p.v))]; refresh(); } });

    (async () => {
      try {
        app.say(t('depth.working'));
        const info = await app.withModel(() => depthFor(photo));
        // Another photograph was opened meanwhile: asking again for this one would restart the network on it.
        if (!alive || app.photo !== photo) return;
        const focal = state.focal35, inverse = await inverseFor(photo, focal);
        if (!alive || app.photo !== photo) return;
        depth = inverse; depthFocal = focal;
        if (!renderer) renderer = new DepthOfField(viewer.gl);
        const size = () => { const dpr = viewer.dpr || 1; viewer.gl.width = Math.round(viewer.width * dpr); viewer.gl.height = Math.round(viewer.height * dpr); };
        size();
        viewer.onLayout = () => { if (alive && renderer) { size(); renderer.pass = 0; loop(); } };
        renderer.setPhoto(photo.bitmap);
        renderer.setDepth(depth.inv, depth.width, depth.height);
        viewer.useGL(true);
        app.say(t('depth.done', { device: info.device === 'webgpu' ? 'WebGPU' : 'WebAssembly', ms: info.ms, passes: PASSES }) + (info.dtype === 'q8' ? ' ' + t('model.lite') : ''));
        refresh();
      } catch (error) {
        if (error.superseded || app.photo !== photo) return;
        console.error(error);
        app.say(t(String(error.message).includes('webgl2') ? 'aperture.nowebgl' : 'depth.failed') + ' ' + String(error.message).slice(0, 160), true);
      }
    })();
  },
  leave(app) { alive = false; running++; app.viewer.onLayout = null; app.viewer.useGL(false); },
  // For tests driven from outside the page (window.bench.aperture): every setting at once, the finished picture back.
  // settings: { focal35, sourceAperture, sourceCrop, aperture, format, subject, focus: [u, v], blades, highlight }
  async drive(app, settings, long = 1600) {
    for (let waited = 0; (!depth || !renderer || app.photo.key !== state.key) && waited < 600; waited++) await new Promise(resolve => setTimeout(resolve, 100));
    if (!depth || !renderer) throw new Error('the depth model is not ready');
    Object.assign(state, settings, { subjectTouched: true, split: 0 });
    if (depthFocal !== state.focal35 && !await rezero(app)) throw new Error('the depth map could not be refreshed');
    const { o, tiles } = apply(), k = Math.min(1, long / Math.max(app.photo.width, app.photo.height));
    renderer.setView({ split: 0 });
    const canvas = await renderer.render(Math.round(app.photo.width * k), Math.round(app.photo.height * k));
    return { blob: await new Promise(resolve => canvas.toBlob(resolve, 'image/png')), optics: { gain: o.gain, focus: o.inv, k1: o.k1, k0: o.k0, largest: tiles.largest, zero: depth.zero }, width: canvas.width, height: canvas.height };
  }
};
