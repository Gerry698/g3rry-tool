// The golden set: every photograph of the g3rry.com lab is developed again by the extracted core and compared with the
// depth model the site ships. The comparison is on the stored 12-bit codes, pixel by pixel, plus the header and the
// compressed bytes. This is the gate for any change to the core: equal means behaviour did not move.
//   node cli/golden.mjs            all photographs
//   node cli/golden.mjs p05 p07    only these
// Exit code 1 if any photograph differs. Differences are reported, never tuned away.
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { site, loadSite, develop } from './site.mjs';
import { encodeScene } from './depth.mjs';
import { unpack } from '../core/codec.js';

const data = await loadSite();
const ids = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(data.scenes).sort();
let failed = 0;
for (const id of ids) {
  const stored = await readFile(path.join(site, 'content/phantom/scenes', id + '.bin'));
  const was = unpack(gunzipSync(stored));
  const result = await develop(data, id), encoded = encodeScene(result), now = unpack(encoded.packed);
  const sameHead = JSON.stringify(was.head) === JSON.stringify(now.head), sameBytes = Buffer.compare(stored, encoded.file) === 0;
  let differ = 0, worst = 0, sum = 0;
  if (was.q.length === now.q.length) {
    for (let i = 0; i < now.q.length; i++) {
      const d = Math.abs(was.q[i] - now.q[i]) / 16;
      if (d) { differ++; sum += d; if (d > worst) worst = d; }
    }
  } else differ = Math.max(was.q.length, now.q.length);
  const ok = sameHead && !differ;
  if (!ok) failed++;
  // One 12-bit step is span/4095 in log depth; report the worst difference as a percentage of distance too.
  const step = (Math.log(was.head.far) - Math.log(was.head.near)) / 4095;
  console.log(id, was.head.width + 'x' + was.head.height, ok ? 'EQUAL' : 'DIFFERENT', sameBytes ? 'file bytes identical' : 'file bytes differ',
    sameHead ? '' : 'header ' + JSON.stringify(was.head) + ' -> ' + JSON.stringify(now.head),
    differ ? differ + ' px differ (' + (differ / now.q.length * 100).toFixed(3) + '%), worst ' + worst + ' steps = ' + (Math.expm1(worst * step) * 100).toFixed(2) + '% of distance, mean of differing ' + (sum / differ).toFixed(2) + ' steps' : '');
}
console.log(failed ? failed + ' of ' + ids.length + ' photographs differ from the stored models.' : 'All ' + ids.length + ' photographs match the stored models after 12-bit quantisation.');
process.exitCode = failed ? 1 : 0;
