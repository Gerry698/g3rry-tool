// Where the sun stood, and when it stood at a given height. NOAA's solar position algorithm (good to a few hundredths
// of a degree) with Saemundsson's refraction, which holds the sun on the horizon while it is truly just below it.
const rad = Math.PI / 180, clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ms: UTC milliseconds. lat north-positive, lon east-positive, in degrees.
// -> { azimuth (degrees clockwise from north), altitude (apparent, with refraction), geometric (without) }
export function sunAt(ms, lat, lon) {
  const jd = ms / 86400000 + 2440587.5, T = (jd - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * .0003032)) % 360, M = 357.52911 + T * (35999.05029 - .0001537 * T);
  const e = .016708634 - T * (.000042037 + .0000001267 * T);
  const C = Math.sin(M * rad) * (1.914602 - T * (.004817 + .000014 * T)) + Math.sin(2 * M * rad) * (.019993 - .000101 * T) + Math.sin(3 * M * rad) * .000289;
  const omega = 125.04 - 1934.136 * T, lambda = L0 + C - .00569 - .00478 * Math.sin(omega * rad);
  const eps = 23 + (26 + (21.448 - T * (46.815 + T * (.00059 - T * .001813))) / 60) / 60 + .00256 * Math.cos(omega * rad);
  const decl = Math.asin(Math.sin(eps * rad) * Math.sin(lambda * rad)), y = Math.tan(eps * rad / 2) ** 2;
  const eqTime = 4 / rad * (y * Math.sin(2 * L0 * rad) - 2 * e * Math.sin(M * rad) + 4 * e * y * Math.sin(M * rad) * Math.cos(2 * L0 * rad) - .5 * y * y * Math.sin(4 * L0 * rad) - 1.25 * e * e * Math.sin(2 * M * rad));
  const date = new Date(ms), minutes = date.getUTCHours() * 60 + date.getUTCMinutes() + (date.getUTCSeconds() + date.getUTCMilliseconds() / 1000) / 60;
  const ha = (((minutes + eqTime + 4 * lon) / 4 - 180) % 360 + 540) % 360 - 180;
  const zen = Math.acos(clamp(Math.sin(lat * rad) * Math.sin(decl) + Math.cos(lat * rad) * Math.cos(decl) * Math.cos(ha * rad), -1, 1));
  const azimuth = Math.acos(clamp((Math.sin(lat * rad) * Math.cos(zen) - Math.sin(decl)) / (Math.cos(lat * rad) * Math.sin(zen)), -1, 1)) / rad;
  const geometric = 90 - zen / rad;
  const refraction = geometric > -1 ? 1.02 / Math.tan((geometric + 10.3 / (geometric + 5.11)) * rad) / 60 : 0;
  return { azimuth: ha > 0 ? (azimuth + 180) % 360 : (540 - azimuth) % 360, altitude: geometric + refraction, geometric };
}

// Every moment in [from, from + hours] when the sun's apparent altitude crosses `altitude` degrees.
// -> [{ ms, rising, azimuth }], in time order. Scans minute by minute and refines each crossing to under a second.
export function timesAtAltitude(from, lat, lon, altitude, hours = 24) {
  const out = [], f = ms => sunAt(ms, lat, lon).altitude - altitude;
  let previous = f(from);
  for (let step = 1; step <= hours * 60; step++) {
    const t = from + step * 60000, value = f(t);
    if ((previous < 0) !== (value < 0)) {
      let lo = t - 60000, hi = t, flo = previous;
      for (let i = 0; i < 20; i++) { const mid = (lo + hi) / 2, fm = f(mid); if ((flo < 0) !== (fm < 0)) hi = mid; else { lo = mid; flo = fm; } }
      const ms = Math.round((lo + hi) / 2);
      out.push({ ms, rising: value > previous, azimuth: sunAt(ms, lat, lon).azimuth });
    }
    previous = value;
  }
  return out;
}

// The day's highest sun, to say when an altitude can never be reached.
export function highestSun(from, lat, lon, hours = 24) {
  let best = { ms: from, altitude: -90 };
  for (let step = 0; step <= hours * 12; step++) { const ms = from + step * 300000, altitude = sunAt(ms, lat, lon).altitude; if (altitude > best.altitude) best = { ms, altitude }; }
  return best;
}
