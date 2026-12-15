// The piece store (src/store.js) with an in-memory stand-in for Cache Storage and a scripted server: a download cut off
// by a reload resumes from the pieces already kept, pieces of the wrong length are never kept, a refusing store still
// yields the file, and a whole file kept by an earlier version is cut into pieces instead of downloaded again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPieces, keptPieces, pieceCount, pieceUrl, tidy } from '../src/store.js';

const ORIGIN = 'https://tool.example';
const key = request => new URL(typeof request === 'string' ? request : request.url, ORIGIN).href;
class MemoryCache {
  constructor({ refuse = false } = {}) { this.map = new Map(); this.refuse = refuse; }
  async match(request) { const hit = this.map.get(key(request)); return hit ? new Response(hit) : undefined; }
  async put(request, response) { if (this.refuse) throw new DOMException('full', 'QuotaExceededError'); this.map.set(key(request), await response.blob()); }
  async delete(request) { return this.map.delete(key(request)); }
  async keys() { return [...this.map.keys()].map(url => new Request(url)); }
}
class MemoryStorage {
  constructor() { this.caches = new Map(); }
  async open(name) { if (!this.caches.has(name)) this.caches.set(name, new MemoryCache()); return this.caches.get(name); }
  async keys() { return [...this.caches.keys()]; }
  async delete(name) { return this.caches.delete(name); }
}

const bytes = Uint8Array.from({ length: 10_000 }, (_, i) => (i * 7919) % 251);
const file = { path: '/blobs/abc/', bytes: bytes.length, piece: 3_000 };
// A server for the pieces, in chunks of 512 bytes. `cut` ends a piece's body early; `stop` makes a request hang up
// halfway through, as a reload would.
function server({ cut = new Set(), stop = () => false } = {}) {
  const asked = [];
  const fetch = async url => {
    const i = +url.match(/(\d+)\.bin$/)[1], start = i * file.piece, end = Math.min(bytes.length, start + file.piece);
    asked.push(i);
    let body = bytes.subarray(start, cut.has(i) ? end - 100 : end);
    const halt = stop(i);
    return new Response(new ReadableStream({
      pull(controller) {
        if (!body.length) return controller.close();
        if (halt && body.length < (end - start) / 2) return controller.error(new Error('reload'));
        controller.enqueue(body.subarray(0, 512)); body = body.subarray(512);
      }
    }));
  };
  return { fetch, asked };
}
const whole = async blob => new Uint8Array(await blob.arrayBuffer());
const pieceUrls = () => Array.from({ length: pieceCount(file) }, (_, i) => key(pieceUrl(file, i)));

test('pieces are kept as they arrive; a reload mid-download resumes from them', async () => {
  const store = new MemoryCache();
  // First visit: piece 2 is cut off halfway (the page reloads); the others finish and are kept.
  const first = server({ stop: i => i === 2 });
  await assert.rejects(fetchPieces(file, { store, fetch: first.fetch, lanes: 1, tries: 1 }), /reload/);
  assert.deepEqual([...store.map.keys()].sort(), pieceUrls().filter((_, i) => i !== 2 && i < 3).sort());
  // Second visit: only what is missing is asked for, and the file is whole.
  const second = server(), progress = [];
  const result = await fetchPieces(file, { store, fetch: second.fetch, onProgress: p => progress.push(p) });
  assert.deepEqual(second.asked.sort(), [2, 3]);
  assert.equal(result.found, 6_000);
  assert.equal(result.kept, true);
  assert.deepEqual(await whole(result.blob), bytes);
  assert.equal(progress[0].loaded, 6_000);
  assert.equal(progress.at(-1).loaded, bytes.length);
  // Third visit: nothing is asked for.
  const third = server();
  assert.deepEqual(await whole((await fetchPieces(file, { store, fetch: third.fetch })).blob), bytes);
  assert.deepEqual(third.asked, []);
});

test('a piece of the wrong length is fetched again, never kept', async () => {
  const store = new MemoryCache(), short = server({ cut: new Set([1]) });
  await assert.rejects(fetchPieces(file, { store, fetch: short.fetch, tries: 2, pause: async () => {} }), /expected 3000/);
  assert.ok(!store.map.has(key(pieceUrl(file, 1))));
  assert.equal(short.asked.filter(i => i === 1).length, 2);
  // A stored piece that is somehow the wrong size is dropped when read.
  store.map.set(key(pieceUrl(file, 0)), new Blob([new Uint8Array(10)]));
  const parts = await keptPieces(file, store);
  assert.equal(parts[0], null);
  assert.ok(!store.map.has(key(pieceUrl(file, 0))));
});

test('a store that refuses still yields the file, and says so', async () => {
  const result = await fetchPieces(file, { store: new MemoryCache({ refuse: true }), fetch: server().fetch });
  assert.equal(result.kept, false);
  assert.deepEqual(await whole(result.blob), bytes);
  const none = await fetchPieces(file, { store: null, fetch: server().fetch });
  assert.equal(none.kept, false);
  assert.deepEqual(await whole(none.blob), bytes);
});

test('a whole file kept by an earlier version is cut into pieces, not downloaded', async () => {
  const storage = new MemoryStorage(), old = await storage.open('transformers-cache'), store = await storage.open('pieces-v1');
  await old.put('/models/x/onnx/model.onnx', new Response(bytes));
  const net = server(), result = await fetchPieces(file, { store, fetch: net.fetch, legacy: [{ cache: old, url: '/models/x/onnx/model.onnx' }] });
  assert.deepEqual(net.asked, []);
  assert.equal(result.found, bytes.length);
  assert.deepEqual(await whole(result.blob), bytes);
  assert.deepEqual([...store.map.keys()].sort(), pieceUrls().sort());
  // A whole file of another size is not taken.
  const other = new MemoryCache(), net2 = server();
  await old.put('/models/x/onnx/model.onnx', new Response(bytes.subarray(1)));
  await fetchPieces(file, { store: other, fetch: net2.fetch, legacy: [{ cache: old, url: '/models/x/onnx/model.onnx' }] });
  assert.deepEqual(net2.asked.sort(), [0, 1, 2, 3]);
  // Tidying keeps what is listed and drops the rest, with the earlier whole-file caches.
  await store.put('/blobs/old/000.bin', new Response('x'));
  await store.put('/models/x/config.json', new Response('{}'));
  await storage.open('runtime-/vendor/t1/');
  await tidy(['/blobs/abc/', '/models/x/'], { store, cacheStorage: storage });
  assert.ok(!store.map.has(key('/blobs/old/000.bin')));
  assert.ok(store.map.has(key('/models/x/config.json')));
  assert.equal(store.map.size, pieceCount(file) + 1);
  assert.deepEqual(await storage.keys(), ['pieces-v1']);
});
