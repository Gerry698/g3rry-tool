// Gate for the time tool: the New York photographs of the golden set.
// p12 shows the sun just above the horizon. From the sun's height in the frame, the place and the date, the tool must
// find the moment of exposure (the site's notes say 20:17 EDT) and from it how far the camera's clock was off (the notes
// say the batch runs 50 minutes behind local time).
// Inputs a visitor would have: the photograph, its EXIF time and focal length, the place, and two marks on the picture
// (the sun and the horizon). Here the sun is found as the centroid of the brightest pixels and the horizon is the one
// written in the scene model.
import path from 'node:path';
import sharp from 'sharp';
import { site, loadSite } from './site.mjs';
import { altitudeOfPoint, withUncertainty } from '../core/shadow.js';
import { sunAt, timesAtAltitude } from '../core/sun.js';
import { wallToUtc, utcToWall, stampToMs } from '../core/zone.js';
import { shiftStamp } from '../core/exif.js';

const data = await loadSite(), id = 'p12', meta = data.lab.photos[id], scene = data.scenes[id];
const photo = data.photos.find(item => item.id === id), stop = data.lab.atlas.stops.find(item => item.photo === id);
// The camera stood `distance` metres from the statue on the given bearing.
const [lat0, lon0] = stop.vantage.target, bearing = stop.vantage.bearing * Math.PI / 180, distance = stop.vantage.distance;
const lat = lat0 + distance * Math.cos(bearing) / 111320, lon = lon0 + distance * Math.sin(bearing) / (111320 * Math.cos(lat0 * Math.PI / 180));

const { data: pixels, info } = await sharp(path.join(site, photo.source)).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true });
const { width, height } = info;
let sx = 0, sy = 0, n = 0, top = height, bottom = 0;
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
  const i = (y * width + x) * 3;
  if (pixels[i] > 250 && pixels[i + 1] > 250 && pixels[i + 2] > 235) { sx += x; sy += y; n++; if (y < top) top = y; if (y > bottom) bottom = y; }
}
const sun = [(sx / n + .5) / width, (sy / n + .5) / height], horizon = scene.ground.horizon;
console.log(id, width + 'x' + height, meta.focal + ' mm', 'sun disc: ' + n + ' px, centre at', sun.map(v => v.toFixed(4)).join(', '), 'rows ' + top + '-' + bottom + ' (' + ((bottom - top) / height * 2 * (18 / meta.focal) * 180 / Math.PI).toFixed(2) + '° tall; the sun is 0.53° across)', 'horizon at', horizon[0]);
console.log('place', lat.toFixed(4), lon.toFixed(4));

const measure = (h, [p]) => altitudeOfPoint(meta.focal, width, height, h, p);
const altitude = withUncertainty(measure, horizon, [sun], .003, width, height);
console.log('sun centre above the horizon: ' + altitude.value.toFixed(2) + '° (80% range ' + altitude.lo.toFixed(2) + ' to ' + altitude.hi.toFixed(2) + '°); the site\'s notes say 1.3°');

const zone = 'America/New_York', claimed = meta.exif, dayStart = wallToUtc(claimed.slice(0, 10) + 'T00:00:00', zone);
const solve = value => timesAtAltitude(dayStart, lat, lon, value).filter(t => !t.rising)[0];
const at = solve(altitude.value), early = solve(altitude.hi), late = solve(altitude.lo);
const when = utcToWall(at.ms, zone);
console.log('the sun stood there at ' + when.slice(11) + ' local time (' + utcToWall(early.ms, zone).slice(11) + ' to ' + utcToWall(late.ms, zone).slice(11) + '), azimuth ' + at.azimuth.toFixed(1) + '°; the notes say 20:17 at 300.4°');
const offset = Math.round((stampToMs(when) - stampToMs(claimed)) / 1000);
console.log('camera clock showed ' + claimed.slice(11) + ' -> the clock is ' + (offset / 60).toFixed(1) + ' minutes behind local time; the notes say 50');
console.log('check: sun altitude at the solved moment ' + sunAt(at.ms, lat, lon).altitude.toFixed(2) + '°');

console.log('\nThe batch, corrected by ' + (offset >= 0 ? '+' : '') + offset + ' s:');
for (const [key, value] of Object.entries(data.lab.photos)) if (value.trip === meta.trip) console.log(' ', key, value.exif, '->', shiftStamp(value.exif, offset));
const ok = Math.abs(stampToMs(when) - stampToMs(claimed.slice(0, 10) + 'T20:17:00')) <= 3 * 60000 && Math.abs(offset / 60 - 50) <= 3;
console.log(ok ? '\nGATE MET: within 3 minutes of 20:17 and of a 50-minute offset.' : '\nGATE NOT MET.');
process.exitCode = ok ? 0 : 1;
