// C. Camera clock and shadow check.
// The sun's height above the horizon pins down the time of day at a known place and date. It can be read off a
// photograph two ways: from the sun itself, or from an upright thing and its shadow. Comparing that with the time the
// file claims answers "is this consistent?" and, for a camera whose clock was never set, "how far off was it?". The
// correction can then be applied to a whole batch, for which only the files' metadata is read.
import { h, t, put, download, debounce } from '../ui.js';
import { line, dot, label } from '../viewer.js';
import { openMetadata } from '../photo.js';
import { drawMap, parseCoords } from '../map.js';
import { altitudeOfPoint, altitudeFromShadow, withUncertainty, seaDip } from '../../core/shadow.js';
import { sunAt, timesAtAltitude, highestSun } from '../../core/sun.js';
import { wallToUtc, utcToWall, stampToMs, offsetMinutes, formatOffset } from '../../core/zone.js';
import { shiftStamp, shiftJpegTimes, focal35 as focalFromExif } from '../../core/exif.js';
import { csv, zip } from '../../core/files.js';

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const ZONES = (() => {
  let named = [];
  try { named = Intl.supportedValuesOf('timeZone'); } catch { named = [browserZone]; }
  // Fixed offsets for places the list does not name. Note the reversed sign in the Etc/ names.
  const fixed = Array.from({ length: 27 }, (_, i) => i - 12).map(hours => ({ id: hours === 0 ? 'UTC' : 'Etc/GMT' + (hours > 0 ? '-' : '+') + Math.abs(hours), label: 'UTC' + (hours === 0 ? '' : (hours > 0 ? '+' : '−') + Math.abs(hours)) }));
  return [...fixed, ...named.map(id => ({ id, label: id.replaceAll('_', ' ') }))];
})();
const state = { key: null, evidence: 'sun', marks: {}, next: 'sun', horizon: [.5, .5], focal35: 50, focalKnown: false, place: null, placeText: '', zone: browserZone, claimed: '', eye: 0, offset: 0, offsetFrom: '', batch: [], drag: null };
let app = null, alive = false;
const SHADOW_ORDER = ['base', 'top', 'tip'];

function adopt(photo) {
  if (state.key === photo.key) return;
  const e = photo.meta.exif || {}, f = focalFromExif(e);
  Object.assign(state, { key: photo.key, marks: {}, next: state.evidence === 'sun' ? 'sun' : 'base', horizon: [.5, .5], focal35: f ? f.value : 50, focalKnown: !!f, claimed: e.taken || '', eye: 0 });
  if (e.gps) { state.place = { lat: e.gps.lat, lon: e.gps.lon }; state.placeText = e.gps.lat.toFixed(4) + ', ' + e.gps.lon.toFixed(4); }
}

const clock = stamp => stamp.slice(11, 19);
function signed(seconds) {
  const s = Math.abs(Math.round(seconds)), sign = seconds < 0 ? '−' : '+';
  return sign + String(Math.floor(s / 3600)).padStart(2, '0') + ':' + String(Math.floor(s / 60) % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
function parseSigned(text) {
  const m = text.trim().replace('−', '-').match(/^([+-])?\s*(\d+)(?::(\d{1,2}))?(?::(\d{1,2}))?$/);
  if (!m) return null;
  const parts = [m[2], m[3], m[4]].filter(v => v != null).map(Number);
  const seconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts.length === 2 ? parts[0] * 3600 + parts[1] * 60 : parts[0] * 60;
  return (m[1] === '-' ? -1 : 1) * seconds;
}

// Everything that follows from the marks, the place and the claimed time.
function solve() {
  const photo = app.photo, out = { altitude: null, bearing: null, times: [], claimedSun: null, verdict: 'unknown', reason: 'time.need.marks', offset: null };
  if (!photo) return out;
  const { width, height } = photo, f = state.focal35, m = state.marks;
  if (state.evidence === 'sun' && m.sun) out.altitude = withUncertainty((hor, [p]) => altitudeOfPoint(f, width, height, hor, p, seaDip(state.eye)), state.horizon, [m.sun], .003, width, height);
  if (state.evidence === 'shadow' && m.base && m.top && m.tip) {
    out.altitude = withUncertainty((hor, [b, tp, s]) => { const r = altitudeFromShadow(f, width, height, hor, b, tp, s); return r ? r.altitude : null; }, state.horizon, [m.base, m.top, m.tip], .004, width, height);
    const direct = altitudeFromShadow(f, width, height, state.horizon, m.base, m.top, m.tip);
    out.bearing = direct ? direct.bearing : null;
    if (!out.altitude) out.reason = 'time.bad.shadow';
  }
  if (!out.altitude) return out;
  if (!state.place) { out.reason = 'time.need.place'; return out; }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(state.claimed)) { out.reason = 'time.need.time'; return out; }
  const { lat, lon } = state.place, claimed = state.claimed.length === 16 ? state.claimed + ':00' : state.claimed;
  const dayStart = wallToUtc(claimed.slice(0, 10) + 'T00:00:00', state.zone), claimedMs = wallToUtc(claimed, state.zone);
  const centre = timesAtAltitude(dayStart, lat, lon, out.altitude.value), low = timesAtAltitude(dayStart, lat, lon, out.altitude.lo), high = timesAtAltitude(dayStart, lat, lon, out.altitude.hi);
  out.times = centre.map(crossing => {
    const pick = list => list.filter(c => c.rising === crossing.rising).sort((a, b) => Math.abs(a.ms - crossing.ms) - Math.abs(b.ms - crossing.ms))[0];
    const a = pick(low), b = pick(high), bounds = [a, b].filter(Boolean).map(c => c.ms).sort((x, y) => x - y);
    return { ...crossing, from: bounds[0] ?? crossing.ms, to: bounds[bounds.length - 1] ?? crossing.ms };
  });
  out.highest = highestSun(dayStart, lat, lon);
  out.claimedSun = sunAt(claimedMs, lat, lon);
  // "Consistent" allows the marks' own range plus a quarter of a degree for refraction and a horizon that is not quite level.
  const margin = .25;
  out.verdict = out.claimedSun.altitude >= out.altitude.lo - margin && out.claimedSun.altitude <= out.altitude.hi + margin ? 'yes' : 'no';
  out.reason = '';
  if (out.times.length) {
    const nearest = out.times.slice().sort((a, b) => Math.abs(a.ms - claimedMs) - Math.abs(b.ms - claimedMs))[0];
    out.nearest = nearest; out.offset = Math.round((nearest.ms - claimedMs) / 1000); out.offsetRange = [Math.round((nearest.from - claimedMs) / 1000), Math.round((nearest.to - claimedMs) / 1000)];
  } else out.reason = 'time.never';
  return out;
}

function paint(ctx, view) {
  const X = view.x, Y = view.y, m = state.marks;
  line(ctx, 0, Y(state.horizon[0]), view.width, Y(state.horizon[1]), '#94c29f', 2);
  dot(ctx, 14, Y(state.horizon[0]), '#94c29f', 7); dot(ctx, view.width - 14, Y(state.horizon[1]), '#94c29f', 7);
  label(ctx, t('time.horizon'), view.width * .5, Y((state.horizon[0] + state.horizon[1]) / 2) + 30, '#94c29f');
  if (state.evidence === 'sun' && m.sun) { dot(ctx, X(m.sun[0]), Y(m.sun[1]), '#ffcf7d', 9); label(ctx, t('time.mark.sun'), X(m.sun[0]), Y(m.sun[1]), '#ffcf7d'); }
  if (state.evidence === 'shadow') {
    if (m.base && m.top) line(ctx, X(m.base[0]), Y(m.base[1]), X(m.top[0]), Y(m.top[1]), '#ffcf7d', 2.5);
    if (m.base && m.tip) line(ctx, X(m.base[0]), Y(m.base[1]), X(m.tip[0]), Y(m.tip[1]), '#86b3cf', 2.5);
    for (const [name, colour] of [['base', '#fff'], ['top', '#ffcf7d'], ['tip', '#86b3cf']]) if (m[name]) { dot(ctx, X(m[name][0]), Y(m[name][1]), colour, 5); label(ctx, t('time.mark.' + name), X(m[name][0]), Y(m[name][1]), colour); }
  }
}
const handlers = {
  down(p) {
    if ((p.x < 34 || p.x > app.viewer.width - 34) && Math.abs(p.v - state.horizon[p.x < 34 ? 0 : 1]) < .06) { state.drag = p.x < 34 ? 0 : 1; return; }
    const at = [Math.max(0, Math.min(1, p.u)), Math.max(0, Math.min(1, p.v))];
    if (state.evidence === 'sun') state.marks.sun = at;
    else if (state.evidence === 'shadow') { state.marks[state.next] = at; state.next = SHADOW_ORDER[(SHADOW_ORDER.indexOf(state.next) + 1) % 3]; }
    render();
  },
  move(p) { if (state.drag != null) { state.horizon[state.drag] = Math.max(-.5, Math.min(1.5, p.v)); app.viewer.redraw(); } },
  up() { if (state.drag != null) { state.drag = null; render(); } }
};

function batchRows() {
  return state.batch.map(item => ({ name: item.name, taken: item.taken, corrected: item.taken ? shiftStamp(item.taken, state.offset) : '', item }));
}
async function exportZip(event) {
  event.target.disabled = true;
  const entries = [], skipped = [];
  for (const { item } of batchRows()) {
    const shifted = item.taken ? shiftJpegTimes(await item.file.arrayBuffer(), state.offset) : null;
    shifted ? entries.push({ name: item.name, bytes: shifted }) : skipped.push(item.name);
  }
  if (entries.length) download(zip(entries), 'corrected-photos.zip');
  app.say(t('time.batch.zipped', { n: entries.length, skipped: skipped.length }));
  event.target.disabled = false;
}
const exiftool = () => {
  const s = Math.abs(Math.round(state.offset));
  return 'exiftool "-AllDates' + (state.offset < 0 ? '-' : '+') + '=0:0:0 ' + Math.floor(s / 3600) + ':' + Math.floor(s / 60) % 60 + ':' + s % 60 + '" -overwrite_original FOLDER';
};

function render() {
  if (!alive) return;
  const { panel, photo } = app;
  panel.replaceChildren();
  put(panel, h('div', { class: 'card' }, h('h2', { i18n: 'time.title' }), h('p', { class: 'lede', i18n: 'time.intro' })));

  // 1. Evidence
  const evidence = h('div', { class: 'card' }, h('h3', { i18n: 'time.evidence' }),
    h('div', { class: 'seg' }, ['sun', 'shadow', 'pair'].map(name => h('button', { type: 'button', class: state.evidence === name ? 'on' : '', i18n: 'time.evidence.' + name, onclick: () => { state.evidence = name; state.next = name === 'sun' ? 'sun' : 'base'; render(); } }))));
  let solved = null;
  if (state.evidence === 'pair') {
    const pick = h('input', { type: 'file', accept: 'image/*', onchange: async event => {
      const file = event.target.files[0]; if (!file) return;
      const other = await openMetadata(file), theirs = other.meta.exif && other.meta.exif.taken, mine = state.claimed;
      if (!theirs || !mine) { app.say(t('time.pair.missing'), true); return; }
      state.offset = Math.round((stampToMs(theirs) - stampToMs(mine.length === 16 ? mine + ':00' : mine)) / 1000); state.offsetFrom = t('time.from.pair', { name: other.name });
      render();
    } });
    put(evidence, h('p', { class: 'note', i18n: 'time.pair.how' }), photo ? null : h('p', { class: 'note warn', i18n: 'time.need.photo' }), pick);
  } else if (!photo) put(evidence, h('p', { class: 'note warn', i18n: 'time.need.photo' }));
  else {
    solved = solve();
    put(evidence, h('p', { class: 'note', i18n: state.evidence === 'sun' ? 'time.sun.how' : 'time.shadow.how' }),
      state.evidence === 'shadow' ? h('p', { class: 'note good' }, t('time.shadow.next', { what: t('time.mark.' + state.next) })) : null,
      h('div', { class: 'field' }, h('label', { i18n: 'measure.focal35' }), h('input', { type: 'number', min: 8, max: 2000, step: 1, value: state.focal35, onchange: event => { state.focal35 = +event.target.value || state.focal35; render(); } }),
        state.evidence === 'sun' ? [h('label', { i18n: 'time.eye', title: t('time.eye.hint') }), h('input', { type: 'number', min: 0, step: 1, value: state.eye, onchange: event => { state.eye = Math.max(0, +event.target.value || 0); render(); } })] : null),
      state.focalKnown ? null : h('p', { class: 'note', i18n: 'measure.focal.ask' }),
      h('div', { class: 'buttons' }, h('button', { type: 'button', i18n: 'time.reset', onclick: () => { state.marks = {}; state.next = state.evidence === 'sun' ? 'sun' : 'base'; render(); } })));
    if (solved.altitude) put(evidence, h('p', { class: 'big' }, solved.altitude.value.toFixed(1) + '°', ' ', h('small', {}, t('time.altitude', { lo: solved.altitude.lo.toFixed(1), hi: solved.altitude.hi.toFixed(1) }))),
      solved.bearing != null ? h('p', { class: 'note' }, t(solved.bearing >= 0 ? 'time.bearing.right' : 'time.bearing.left', { deg: Math.abs(solved.bearing).toFixed(0) })) : null);
  }
  put(panel, evidence);

  // 2. Place and time
  const map = h('canvas', { class: 'map' });
  const setPlace = (place, text) => { state.place = place; state.placeText = text ?? (place ? place.lat.toFixed(4) + ', ' + place.lon.toFixed(4) : ''); render(); };
  const zoneSelect = h('select', { onchange: event => { state.zone = event.target.value; render(); } }, ZONES.map(zone => h('option', { value: zone.id, selected: zone.id === state.zone }, zone.label)));
  let zoneNote = null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(state.claimed)) {
    const minutes = offsetMinutes(wallToUtc(state.claimed.length === 16 ? state.claimed + ':00' : state.claimed, state.zone), state.zone), exifOffset = photo && photo.meta.exif && photo.meta.exif.offset;
    zoneNote = h('p', { class: 'note' }, t('time.zone.offset', { offset: formatOffset(minutes) }) + (exifOffset ? ' ' + t('time.zone.exif', { offset: exifOffset }) : ''));
  }
  put(panel, h('div', { class: 'card' }, h('h3', { i18n: 'time.where' }),
    h('div', { class: 'field' }, h('label', { i18n: 'time.place' }), h('input', { type: 'text', value: state.placeText, placeholder: '40.6833, -74.0304', onchange: event => { const place = parseCoords(event.target.value); place ? setPlace(place, event.target.value) : app.say(t('time.place.bad'), true); } })),
    map, h('p', { class: 'note', i18n: 'time.place.hint' }),
    h('div', { class: 'field' }, h('label', { i18n: 'time.claimed' }), h('input', { type: 'datetime-local', step: 1, value: state.claimed, onchange: event => { state.claimed = event.target.value; render(); } }),
      h('label', { i18n: 'time.zone' }), zoneSelect), zoneNote));
  requestAnimationFrame(() => drawMap(map, state.place, { span: state.place ? 120 : 360, onPick: (lat, lon) => setPlace({ lat, lon }) }));

  // 3. What follows
  if (solved) {
    const card = h('div', { class: 'card' }, h('h3', { i18n: 'time.answer' }));
    if (solved.reason && solved.reason !== 'time.never') put(card, h('p', { class: 'note' }, t(solved.reason)));
    else {
      put(card, h('p', { class: 'verdict ' + solved.verdict }, t('time.verdict.' + solved.verdict)),
        h('p', { class: 'note' }, t('time.verdict.detail', { claimed: clock(state.claimed.length === 16 ? state.claimed + ':00' : state.claimed), predicted: solved.claimedSun.altitude.toFixed(1), azimuth: solved.claimedSun.azimuth.toFixed(0), lo: solved.altitude.lo.toFixed(1), hi: solved.altitude.hi.toFixed(1) })));
      if (solved.times.length) {
        put(card, h('table', { class: 'times' }, h('thead', {}, h('tr', {}, h('th', { i18n: 'time.col.when' }), h('th', { i18n: 'time.col.range' }), h('th', { i18n: 'time.col.sun' }))),
          h('tbody', {}, solved.times.map(c => h('tr', {}, h('td', {}, clock(utcToWall(c.ms, state.zone))), h('td', {}, clock(utcToWall(c.from, state.zone)).slice(0, 5) + ' – ' + clock(utcToWall(c.to, state.zone)).slice(0, 5)), h('td', {}, t(c.rising ? 'time.rising' : 'time.setting') + ' · ' + c.azimuth.toFixed(0) + '°'))))),
          h('p', { class: 'note' }, t('time.offset.found', { offset: signed(solved.offset), lo: signed(solved.offsetRange[0]), hi: signed(solved.offsetRange[1]) })),
          h('div', { class: 'buttons' }, h('button', { type: 'button', class: 'primary', i18n: 'time.offset.use', onclick: () => { state.offset = solved.offset; state.offsetFrom = t('time.from.sun', { name: photo.name }); render(); } })));
      } else put(card, h('p', { class: 'note warn' }, t('time.never', { max: solved.highest.altitude.toFixed(1) })));
      put(card, h('p', { class: 'note', i18n: 'time.caveat' }));
    }
    put(panel, card);
  }

  // 4. The batch
  const rows = batchRows(), offsetInput = h('input', { type: 'text', value: signed(state.offset), onchange: event => { const v = parseSigned(event.target.value); if (v == null) app.say(t('time.offset.bad'), true); else { state.offset = v; state.offsetFrom = ''; render(); } } });
  const add = h('input', { type: 'file', accept: 'image/*,.heic,.heif,.avif,.dng,.cr2,.cr3,.nef,.arw,.raf,.orf,.rw2,.pef,.srw', multiple: true, onchange: event => batch(app, event.target.files) });
  const card = h('div', { class: 'card' }, h('h3', { i18n: 'time.batch' }), h('p', { class: 'note', i18n: 'time.batch.how' }),
    h('div', { class: 'field' }, h('label', { i18n: 'time.offset' }), offsetInput), state.offsetFrom ? h('p', { class: 'note good' }, state.offsetFrom) : null, add);
  if (rows.length) put(card, 
    h('div', { class: 'scroll' }, h('table', { class: 'times' }, h('thead', {}, h('tr', {}, h('th', { i18n: 'time.col.file' }), h('th', { i18n: 'time.col.camera' }), h('th', { i18n: 'time.col.corrected' }))),
      h('tbody', {}, rows.map(row => h('tr', {}, h('td', {}, row.name), h('td', {}, row.taken ? row.taken.replace('T', ' ') : '—'), h('td', {}, row.corrected.replace('T', ' ')))))),
    ),
    h('div', { class: 'buttons' },
      h('button', { type: 'button', i18n: 'time.batch.csv', onclick: () => download(csv([['file', 'camera_time', 'corrected_time', 'offset_seconds'], ...rows.map(row => [row.name, row.taken || '', row.corrected, state.offset])]), 'corrected-times.csv') }),
      h('button', { type: 'button', i18n: 'time.batch.zip', onclick: exportZip }),
      h('button', { type: 'button', i18n: 'time.batch.clear', onclick: () => { state.batch = []; render(); } })),
    h('p', { class: 'note', i18n: 'time.batch.exiftool' }), h('div', { class: 'code' }, exiftool()));
  put(panel, card);
  app.viewer.redraw();
}

async function batch(context, files) {
  app = context;
  app.say(t('time.batch.reading', { n: files.length }));
  for (const file of files) {
    const { name, meta } = await openMetadata(file);
    state.batch.push({ name, file, taken: meta.exif && meta.exif.taken || null, rewritable: meta.format === 'jpeg' && !!(meta.exif && meta.exif.where.length) });
  }
  state.batch.sort((a, b) => (a.taken || '').localeCompare(b.taken || ''));
  app.say(t('time.batch.read', { n: state.batch.length }));
  render();
}

export default {
  enter(context) {
    app = context; alive = true;
    if (app.photo) { adopt(app.photo); app.viewer.setTool(paint, handlers); }
    render();
  },
  leave() { alive = false; },
  batch
};
