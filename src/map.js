// A small world map with no tiles and no network: land drawn from a mask shipped with the site (Natural Earth, public
// domain), a pin for a place, and optional click-to-pick. Good for "roughly where on Earth", which is what it is for.
let land = null, landW = 0, landH = 0, loading = null;
async function loadLand() {
  if (!loading) loading = (async () => {
    const response = await fetch('/land.bin');
    const buffer = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer(), head = new DataView(buffer);
    landW = head.getUint16(0, true); landH = head.getUint16(2, true); land = new Uint8Array(buffer, 4);
  })().catch(() => { land = null; });
  return loading;
}
const isLand = (lat, lon) => {
  const row = Math.min(landH - 1, Math.max(0, Math.floor((90 - lat) / 180 * landH))), col = ((Math.floor((lon + 180) / 360 * landW) % landW) + landW) % landW;
  return land[row * landW + col] > 0;
};

// Draws into `canvas`. pin: { lat, lon } or null. span: degrees of longitude across the canvas (360 = whole world).
// onPick(lat, lon) makes the map clickable.
export async function drawMap(canvas, pin, { span = 360, onPick = null } = {}) {
  await loadLand();
  const box = canvas.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1), w = Math.max(200, Math.round(box.width)), h = Math.round(w / 2);
  canvas.width = w * dpr; canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const ppd = w / span, centre = pin && span < 360 ? { lat: Math.max(-90 + span / 4, Math.min(90 - span / 4, pin.lat)), lon: pin.lon } : { lat: 0, lon: 0 };
  const toGeo = (x, y) => [centre.lat - (y - h / 2) / ppd, ((centre.lon + (x - w / 2) / ppd + 540) % 360) - 180];
  ctx.fillStyle = '#050607'; ctx.fillRect(0, 0, w, h);
  if (land) {
    ctx.fillStyle = '#3d444a';
    const step = 3;
    for (let y = step / 2; y < h; y += step) for (let x = step / 2; x < w; x += step) { const [lat, lon] = toGeo(x, y); if (Math.abs(lat) <= 90 && isLand(lat, lon)) ctx.fillRect(x - 1, y - 1, 2, 2); }
  }
  if (pin) {
    let dl = pin.lon - centre.lon; dl = ((dl + 540) % 360) - 180;
    const x = w / 2 + dl * ppd, y = h / 2 + (centre.lat - pin.lat) * ppd;
    ctx.strokeStyle = 'rgba(255, 207, 125, .5)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    ctx.fillStyle = '#ffcf7d'; ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#0b0c0e'; ctx.lineWidth = 2; ctx.stroke();
  }
  canvas.classList.toggle('pick', !!onPick);
  canvas.onclick = onPick ? event => { const r = canvas.getBoundingClientRect(), [lat, lon] = toGeo((event.clientX - r.left) / r.width * w, (event.clientY - r.top) / r.height * h); onPick(+Math.max(-89, Math.min(89, lat)).toFixed(2), +lon.toFixed(2)); } : null;
}

// Decimal degrees, degrees-minutes-seconds, or a maps link that carries coordinates. -> { lat, lon } or null
export function parseCoords(text) {
  const s = text.trim(), ok = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
  if (!s) return null;
  let m = s.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/) || s.match(/@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/) || s.match(/[?&](?:q|query|ll|center|destination)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i);
  if (m) return ok(+m[1], +m[2]);
  const dms = [...s.matchAll(/(\d+(?:\.\d+)?)\s*°\s*(?:(\d+(?:\.\d+)?)\s*['′]\s*)?(?:(\d+(?:\.\d+)?)\s*(?:"|″|'')\s*)?([NSEW])/gi)];
  if (dms.length >= 2) {
    const value = d => (+d[1] + (+d[2] || 0) / 60 + (+d[3] || 0) / 3600) * (/[SW]/i.test(d[4]) ? -1 : 1);
    const lat = dms.find(d => /[NS]/i.test(d[4])), lon = dms.find(d => /[EW]/i.test(d[4]));
    if (lat && lon) return ok(value(lat), value(lon));
  }
  m = s.match(/(-?\d{1,3}(?:\.\d+)?)\s*[,，\s]\s*(-?\d{1,3}(?:\.\d+)?)/);
  return m ? ok(+m[1], +m[2]) : null;
}
