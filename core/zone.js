// Wall-clock time <-> UTC for a named time zone, using the platform's own zone database (Intl), so daylight saving is
// handled for any date without shipping a table. Stamps are "YYYY-MM-DDTHH:MM:SS" with no zone, as EXIF stores them.

const formatters = new Map();
function partsAt(ms, zone) {
  if (!formatters.has(zone)) formatters.set(zone, new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const p = Object.fromEntries(formatters.get(zone).formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
}
export const stampToMs = stamp => { const [y, mo, d, h, mi, s = 0] = stamp.split(/[-T:]/).map(Number); return Date.UTC(y, mo - 1, d, h, mi, s); };
export const msToStamp = ms => new Date(ms).toISOString().slice(0, 19);

// Minutes east of UTC in `zone` at the instant `ms`.
export const offsetMinutes = (ms, zone) => Math.round((partsAt(ms, zone) - Math.floor(ms / 1000) * 1000) / 60000);
// The instant at which clocks in `zone` showed `stamp`.
export function wallToUtc(stamp, zone) {
  const wall = stampToMs(stamp);
  let ms = wall - offsetMinutes(wall, zone) * 60000;
  return wall - offsetMinutes(ms, zone) * 60000;
}
// What clocks in `zone` showed at the instant `ms`.
export const utcToWall = (ms, zone) => msToStamp(ms + offsetMinutes(ms, zone) * 60000);
export const formatOffset = minutes => 'UTC' + (minutes < 0 ? '−' : '+') + String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0') + ':' + String(Math.abs(minutes) % 60).padStart(2, '0');
