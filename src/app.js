// The page: one photograph in memory, four tools that look at it. Routing is the URL hash (#check, #aperture, #measure,
// #time). Nothing here talks to a server: files are read with the File API and stay in this tab.
import { Viewer } from './viewer.js';
import { openPhoto } from './photo.js';
import { t, translate, language, setLanguage, onLanguage } from './ui.js';
import { onProgress, lastCrash } from './depth.js';
import check from './tools/check.js';
import aperture from './tools/aperture.js';
import measure from './tools/measure.js';
import time from './tools/time.js';

const $ = selector => document.querySelector(selector);
const tools = { check, aperture, measure, time };
const viewer = new Viewer($('#viewer')), panel = $('#panel'), status = $('#status'), meter = $('#meter');
const app = {
  viewer, panel, photo: null, active: null,
  // A file whose picture could not be decoded but whose metadata could be read (see take): the check-up shows it.
  blind: null,
  // A line under the photograph: what is happening, or what went wrong.
  say(text, bad = false) { status.textContent = text || ''; status.classList.toggle('bad', bad); },
  progress(fraction) { meter.hidden = fraction == null; if (fraction != null) meter.firstElementChild.style.width = Math.round(fraction * 100) + '%'; },
  go(name) { location.hash = name; },
  // Tools ask for the model through this, so the download bar is shown in one place.
  async withModel(work) {
    keepStorage();
    const mb = bytes => (bytes / 1048576).toFixed(0);
    const stop = onProgress(({ phase, loaded, total, found, kept }) => {
      const warn = kept === false ? ' ' + t('model.unkept') : '';
      // Everything already on this device: no download line at all, not even a full one.
      if (phase === 'download' && found >= total) phase = 'start';
      if (phase === 'download') {
        app.progress(total ? loaded / total : 0);
        app.say(t(found > 0 && found < total ? 'model.resuming' : 'model.loading', { mb: mb(loaded), total: mb(total), found: mb(found) }) + warn, !!warn);
      } else if (phase === 'start') { app.progress(null); app.say(t(lastCrash() ? 'model.crashed' : 'model.starting') + warn, !!warn); }
      else if (phase === 'ready') offline(kept ? 'foot.offline.model' : 'foot.offline.unkept');
    });
    try { return await work(); } finally { stop(); app.progress(null); }
  }
};

// The model is tens of megabytes: ask the browser not to clear it when space runs low. Chrome decides by itself, Firefox
// asks the visitor once, Safari keeps it for a site it has seen used.
let asked = false;
function keepStorage() { if (asked) return; asked = true; navigator.storage?.persisted?.().then(yes => yes || navigator.storage.persist()).catch(() => {}); }
function offline(key) { const node = $('#offline'); node.dataset.i18n = key; node.textContent = t(key); }

function show(name) {
  if (!tools[name]) name = 'check';
  if (app.active && app.active !== name) tools[app.active].leave?.(app);
  app.active = name;
  for (const link of document.querySelectorAll('[data-tab]')) link.dataset.tab === name ? link.setAttribute('aria-current', 'page') : link.removeAttribute('aria-current');
  viewer.useGL(false);
  viewer.setTool(null, null, 'default');
  app.say('');
  panel.replaceChildren();
  tools[name].enter(app);
  document.title = t('tab.' + name) + ' · ' + t('brand') + ' · tools.g3rry.com';
}

// Camera raw files: browsers (except Safari, for some) cannot decode their pictures, and often give them no type.
const RAW = /\.(dng|cr2|cr3|crw|nef|nrw|arw|srf|sr2|raf|orf|rw2|pef|srw|x3f|3fr|iiq|erf|kdc|dcr|mos|mrw|rwl|raw)$/i;

async function take(files) {
  files = [...files].filter(file => file && (file.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|avif|tiff?)$/i.test(file.name) || RAW.test(file.name)));
  if (!files.length) return;
  // The time tool takes a whole batch (it reads only the metadata); everything else works on one photograph.
  if (app.active === 'time' && files.length > 1) return tools.time.batch(app, files);
  app.say(t('photo.opening'));
  try {
    app.photo = await openPhoto(files[0]);
    app.blind = null;
    viewer.setPhoto(app.photo);
    $('#another').hidden = false;
    app.say('');
    for (const tool of Object.values(tools)) tool.photo?.(app);
    show(app.active);
    if (app.photo.preview) app.say(t('photo.preview', { w: app.photo.width, h: app.photo.height }));
  } catch (error) {
    const raw = RAW.test(files[0].name), meta = error.meta;
    // The picture cannot be decoded, but what the file carries can still be read: the check-up shows that alone.
    if (error.message === 'decode' && meta && (meta.exif || meta.parts.length)) {
      app.photo = null;
      app.blind = { name: files[0].name || 'photo', type: files[0].type, buffer: await files[0].arrayBuffer(), meta, raw };
      viewer.setPhoto(null);
      $('#another').hidden = false;
      for (const tool of Object.values(tools)) tool.photo?.(app);
      // The check-up repeats the reason in its panel: switching tabs clears this line.
      if (app.active === 'check') show('check'); else app.go('check');
      app.say(t(raw ? 'photo.raw' : 'photo.undecodable.meta'), true);
      return;
    }
    app.say(t(error.message !== 'decode' ? 'photo.failed' : raw ? 'photo.raw.nothing' : 'photo.undecodable'), true);
    if (error.message !== 'decode') console.error(error);
  }
}

const input = $('#file'), drop = $('#viewer');
input.addEventListener('change', () => { take(input.files); input.value = ''; });
$('#another').addEventListener('click', () => input.click());
for (const type of ['dragenter', 'dragover']) addEventListener(type, event => { event.preventDefault(); drop.classList.add('over'); });
for (const type of ['dragleave', 'drop']) addEventListener(type, event => { event.preventDefault(); drop.classList.remove('over'); });
addEventListener('drop', event => take(event.dataTransfer.files));
addEventListener('paste', event => { const files = [...event.clipboardData.files]; if (files.length) take(files); });
addEventListener('hashchange', () => show(location.hash.slice(1)));

const langButton = $('#lang');
const paintLanguage = () => { langButton.textContent = language() === 'zh' ? 'EN' : '中文'; };
langButton.addEventListener('click', () => setLanguage(language() === 'zh' ? 'en' : 'zh'));
onLanguage(() => { paintLanguage(); show(app.active); });
document.documentElement.lang = language() === 'zh' ? 'zh-CN' : 'en';
// On a touch screen nothing is dragged: the empty frame says tap.
if (matchMedia('(pointer: coarse)').matches) { $('#drop strong').dataset.i18n = 'drop.title.touch'; $('#drop span').dataset.i18n = 'drop.hint.touch'; }
translate(document);
paintLanguage();
viewer.setPhoto(null);
show(location.hash.slice(1) || 'check');

// Offline: after the first visit the page opens without a connection. Told to the visitor in the footer.
if ('serviceWorker' in navigator && location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
  navigator.serviceWorker?.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => { if ($('#offline').dataset.i18n === 'foot.offline.no') offline('foot.offline.yes'); }).catch(() => {});
}
// For tests driven from outside the page (and for the curious): the photograph can be handed in as a File.
window.bench = { take, app, depth: () => import('./depth.js'), aperture: (settings, long) => aperture.drive(app, settings, long) };
