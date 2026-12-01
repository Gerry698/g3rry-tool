// F. Photo check-up: what this file would tell a stranger, and a copy with all of it removed.
import { h, t, put, bytes, download, baseName } from '../ui.js';
import { readMetadata, stripMetadata, focal35 } from '../../core/exif.js';
import { reencode } from '../photo.js';
import { drawMap } from '../map.js';

const KIND = { exif: 'part.exif', xmp: 'part.xmp', iptc: 'part.iptc', icc: 'part.icc', comment: 'part.comment', thumbnail: 'part.thumbnail', makernote: 'part.makernote', mpf: 'part.mpf', text: 'part.text', trailer: 'part.trailer', other: 'part.other' };
const rows = pairs => h('dl', { class: 'rows' }, pairs.filter(pair => pair && pair[1] != null && pair[1] !== '').map(([key, value, hot]) => [h('dt', { i18n: key }), h('dd', { class: hot ? 'hot' : '' }, String(value))]));

function findings(meta) {
  const e = meta.exif || {}, list = [];
  if (e.gps) list.push('leak.place');
  if (e.taken) list.push('leak.time');
  if (e.camera || e.lens) list.push('leak.device');
  if (e.bodySerial || e.lensSerial || e.owner || e.artist || e.imageId) list.push('leak.identity');
  if (meta.parts.some(p => p.kind === 'thumbnail')) list.push('leak.thumbnail');
  if (meta.parts.some(p => ['xmp', 'iptc', 'makernote', 'trailer', 'comment', 'text', 'mpf'].includes(p.kind))) list.push('leak.hidden');
  return list;
}

function nextSteps() {
  return h('div', { class: 'card' }, h('h3', { i18n: 'check.next' }), h('div', { class: 'next' },
    ['aperture', 'measure', 'time'].map((name, i) => h('a', { href: '#' + name }, h('strong', { i18n: 'tab.' + name }), h('span', { i18n: 'next.' + name })))));
}

export default {
  enter(app) {
    const { panel } = app, blind = !app.photo && app.blind, photo = app.photo || blind;
    if (!photo) {
      put(panel, h('div', { class: 'card' }, h('h2', { i18n: 'check.title' }), h('p', { class: 'lede', i18n: 'check.intro' })), nextSteps());
      return;
    }
    // A file whose picture the browser cannot decode (a camera raw file, HEIC outside Safari): its metadata only.
    // A raw file shown through its embedded preview: the file line gives the raw's own size.
    const { meta } = photo, e = meta.exif || {}, found = findings(meta), f35 = focal35(e), own = blind || photo.preview, turned = own && e.orientation >= 5;
    const w = own ? meta[turned ? 'height' : 'width'] || '?' : photo.width, hh = own ? meta[turned ? 'width' : 'height'] || '?' : photo.height;
    const head = h('div', { class: 'card' }, h('h2', { i18n: 'check.title' }),
      h('p', { class: 'big' }, found.length ? String(found.length) : '0', ' ', h('small', {}, t(found.length ? 'check.count' : 'check.clean'))),
      found.length ? h('div', { class: 'buttons' }, found.map(key => h('span', { class: 'pill ' + (['leak.place', 'leak.identity', 'leak.thumbnail'].includes(key) ? 'hot' : ''), i18n: key }))) : null,
      h('p', { class: 'note' }, t('check.file', { name: photo.name, format: meta.format.toUpperCase(), size: bytes(photo.buffer.byteLength), w, h: hh })),
      blind ? h('p', { class: 'note warn', i18n: 'check.blind' }) : null,
      photo.preview ? h('p', { class: 'note warn' }, t('check.preview', { w: photo.width, h: photo.height })) : null);
    put(panel, head);

    if (e.gps) {
      const map = h('canvas', { class: 'map' }), wide = h('canvas', { class: 'map' });
      put(panel, h('div', { class: 'card' }, h('h3', { i18n: 'leak.place' }), h('p', { class: 'note warn', i18n: 'check.place.note' }),
        rows([['field.coords', e.gps.lat.toFixed(5) + ', ' + e.gps.lon.toFixed(5), true], ['field.altitude', e.gps.alt != null ? e.gps.alt + ' m' : null], ['field.heading', e.gps.heading != null ? e.gps.heading + '°' : null], ['field.gpstime', e.gps.utc]]),
        wide, map));
      requestAnimationFrame(() => { drawMap(wide, e.gps); drawMap(map, e.gps, { span: 40 }); });
    }
    const camera = [['field.taken', e.taken ? e.taken.replace('T', ' ') + (e.offset ? ' ' + e.offset : '') : null, true], ['field.camera', e.camera], ['field.lens', e.lens],
      ['field.exposure', [e.focal && e.focal + ' mm', f35 && f35.value !== e.focal && '(' + f35.value + ' mm eq.)', e.aperture && 'ƒ/' + e.aperture, e.shutter, e.iso && 'ISO ' + e.iso].filter(Boolean).join(' · ') || null], ['field.software', e.software]];
    if (camera.some(row => row[1])) put(panel, h('div', { class: 'card' }, h('h3', { i18n: 'check.capture' }), rows(camera)));
    const identity = [['field.bodySerial', e.bodySerial, true], ['field.lensSerial', e.lensSerial, true], ['field.owner', e.owner, true], ['field.artist', e.artist, true], ['field.copyright', e.copyright], ['field.imageId', e.imageId, true], ['field.description', e.description]];
    if (identity.some(row => row[1])) put(panel, h('div', { class: 'card' }, h('h3', { i18n: 'leak.identity' }), h('p', { class: 'note warn', i18n: 'check.identity.note' }), rows(identity)));

    if (meta.parts.length) {
      const card = h('div', { class: 'card' }, h('h3', { i18n: 'check.parts' }), h('p', { class: 'note', i18n: 'check.parts.note' }),
        h('dl', { class: 'rows' }, meta.parts.map(part => [h('dt', {}, t(KIND[part.kind]) + (part.name ? ' (' + part.name + ')' : '')), h('dd', { class: ['icc'].includes(part.kind) ? '' : 'hot' }, bytes(part.bytes) + (part.text ? ' · ' + part.text.slice(0, 60) : ''))])));
      if (e.thumbnail) {
        // The preview a camera stores inside the file. Editing software does not always refresh it, so it can show the
        // picture as it was before a crop.
        const url = URL.createObjectURL(new Blob([photo.buffer.slice(e.thumbnail.offset, e.thumbnail.offset + e.thumbnail.length)], { type: 'image/jpeg' }));
        put(card, h('p', { class: 'note warn', i18n: 'check.thumb.note' }), h('img', { class: 'thumb', src: url, alt: t('part.thumbnail') }));
      }
      put(panel, card);
    }

    if (blind) return;
    const result = h('div', { class: 'group' });
    const clean = async () => {
      const stripped = stripMetadata(photo.buffer);
      let blob, name, how;
      if (stripped) { blob = new Blob([stripped], { type: photo.type || 'image/jpeg' }); name = baseName(photo.name) + '.clean' + (photo.name.match(/\.[^.]+$/) || ['.jpg'])[0]; how = 'check.done.lossless'; }
      else { blob = await reencode(photo); name = baseName(photo.name) + '.clean.jpg'; how = 'check.done.reencoded'; }
      // Read the copy back the same way the original was read, and show what is left in it.
      const after = readMetadata(await blob.arrayBuffer()), left = findings(after), kept = after.parts.map(p => t(KIND[p.kind]));
      result.replaceChildren(h('p', { class: 'note ' + (left.length ? 'warn' : 'good') }, t(how) + ' ' + t(left.length ? 'check.done.left' : 'check.done.nothing') + (kept.length ? ' ' + t('check.done.kept', { list: kept.join(', ') }) : '')),
        h('p', { class: 'note mono' }, bytes(photo.buffer.byteLength) + ' → ' + bytes(blob.size)));
      download(blob, name);
    };
    put(panel, h('div', { class: 'card' }, h('h3', { i18n: 'check.clean.title' }), h('p', { class: 'note', i18n: 'check.clean.note' }),
      h('div', { class: 'buttons' }, h('button', { class: 'primary', type: 'button', i18n: 'check.clean.button', onclick: clean })), result));
    put(panel, nextSteps());
  }
};
