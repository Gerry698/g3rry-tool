// The page's side of the depth worker: one worker, started the first time a tool needs depth, and the latest
// photograph's results kept so switching tools does not run the network again.
import { t } from './ui.js';

let worker = null, sequence = 0;
const waiting = new Map(), progressListeners = new Set(), notes = [];
let current = { key: null, depth: null, inverse: null };

// A browser that runs out of memory closes the page with no event and no error (iOS does, then reloads it). So while
// the network starts and makes its first depth map, a note of the plan in use stays in localStorage; a normal leave or
// reload removes it (pagehide), a crash leaves it behind. A note found when the page opens means that plan closed the
// page on this device: it is not tried again for a month (plans.js), and the next start says so.
const TRIAL = 'depth-trial', AVOID = 'depth-avoid', MONTH = 30 * 864e5;
const saved = {
  get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
  set(key, value) { try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch { /* no storage */ } }
};
const crashed = saved.get(TRIAL);
const avoid = Object.fromEntries(Object.entries(saved.get(AVOID) || {}).filter(([, entry]) => Date.now() - entry.at < MONTH));
if (crashed && crashed.plan) avoid[crashed.plan] = { at: Date.now() };
saved.set(TRIAL, null);
saved.set(AVOID, Object.keys(avoid).length ? avoid : null);
addEventListener('pagehide', () => saved.set(TRIAL, null));
// The plan that closed the page last time, or null.
export const lastCrash = () => crashed && crashed.plan ? crashed.plan : null;
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

function start() {
  if (worker) return;
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      if (data.phase === 'start' && data.plan) saved.set(TRIAL, { plan: data.plan });
      for (const listener of progressListeners) listener(data);
      return;
    }
    if (data.type === 'note') { notes.push(data.text); console.warn(data.text); return; }
    const entry = waiting.get(data.id);
    if (!entry) return;
    waiting.delete(data.id);
    // The first depth map is back, or the network failed with an error (not a crash): either way the trial is over.
    if (entry.type === 'depth') saved.set(TRIAL, null);
    data.error ? entry.reject(new Error(data.error === 'crashes' ? t('model.crashes') : data.error)) : entry.resolve(data.result);
  };
  worker.onerror = event => { saved.set(TRIAL, null); for (const entry of waiting.values()) entry.reject(new Error(event.message || 'worker failed')); waiting.clear(); worker = null; };
}
function call(type, payload, transfer) {
  start();
  return new Promise((resolve, reject) => { const id = ++sequence; waiting.set(id, { resolve, reject, type }); worker.postMessage({ id, type, payload }, transfer || []); });
}

// listener({ phase: 'download' | 'start' | 'ready', loaded, total, found, kept, plan }): bytes on this device or in
// flight, bytes an earlier visit had kept, whether the browser is keeping them, and the plan starting or started.
export const onProgress = listener => { progressListeners.add(listener); return () => progressListeners.delete(listener); };
export const engineNotes = () => notes;

// Relative depth for a photograph (runs the network once per photograph). -> { ms, device, dtype, net }
export function depthFor(photo) {
  if (current.key !== photo.key) {
    const query = new URLSearchParams(location.search), want = { device: query.get('device'), dtype: query.get('dtype'), ios, avoid: Object.keys(avoid) };
    current = { key: photo.key, inverse: null, depth: call('depth', { key: photo.key, width: photo.work.width, height: photo.work.height, rgba: photo.work.rgba, netLong: +query.get('net') || undefined, want }) };
    current.depth.catch(() => { if (current.key === photo.key) current = { key: null, depth: null, inverse: null }; });
  }
  return current.depth;
}
// The worker keeps one photograph. A request that was waiting for an earlier one when the visitor opened another is
// dropped here (callers ignore `superseded`), not sent on to fail against the new photograph's data.
function latest(photo) { if (current.key !== photo.key) throw Object.assign(new Error('superseded'), { superseded: true }); }
// Edge-snapped inverse depth for the blur renderer, its zero placed for the given 35 mm-equivalent focal length.
// -> { inv, width, height, zero }
export async function inverseFor(photo, focal35) {
  await depthFor(photo);
  latest(photo);
  if (!current.inverse || current.focal35 !== focal35) { current.inverse = call('inverse', { key: photo.key, focal35 }); current.focal35 = focal35; }
  return current.inverse;
}
export const benchFor = (photo, netLong, runs) => call('bench', { key: photo.key, netLong, runs });
// The metric fit for the measuring tool.
export async function fitFor(photo, args) {
  await depthFor(photo);
  latest(photo);
  return call('fit', { key: photo.key, ...args });
}
