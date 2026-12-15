// Large files (the depth network's weights, the inference runtime) are published as pieces of a few megabytes and kept
// in Cache Storage one piece at a time, the moment each piece is complete. Leaving or reloading the page mid-download
// loses at most the pieces in flight; the next visit fetches only what is missing.
//
// Why pieces: a whole file is saved only once complete, so anything that ends the tab late in a 50 MB download loses all
// of it, and on phones a reload after the full download fetched it again (cause not pinned down; desktop Chromium and
// WebKit saved it at once). One measured candidate: the host compresses on the fly, so Content-Length can be the
// compressed size, and transformers.js sizes its buffer from it and copies the buffer whole on every chunk past it (321
// copies over the live connection under Node). Pieces are saved on arrival and read at their exact size. Why separate
// files rather than HTTP ranges: the same host answers a range request with a slice of the compressed stream, which a
// browser cannot decode.
//
// Pure apart from what is handed in (a Cache-like store and fetch), so it runs under Node in the tests.

export const STORE = 'pieces-v1';
// Caches written by earlier versions of this page, holding whole files under their old addresses.
export const LEGACY = name => name === 'transformers-cache' || name.startsWith('runtime-');

export const pieceCount = file => Math.ceil(file.bytes / file.piece);
export const pieceSize = (file, i) => Math.min(file.piece, file.bytes - i * file.piece);
export const pieceUrl = (file, i) => file.path + String(i).padStart(3, '0') + '.bin';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const stored = blob => new Response(blob, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(blob.size) } });

// Which pieces of `file` are already kept, as Blobs (read from disk only when used). A piece of the wrong size is
// dropped: it was cut short by a crash or written by something else.
export async function keptPieces(file, store) {
  const parts = new Array(pieceCount(file)).fill(null);
  if (!store) return parts;
  await Promise.all(parts.map(async (_, i) => {
    try {
      const hit = await store.match(pieceUrl(file, i));
      if (!hit) return;
      const blob = await hit.blob();
      if (blob.size === pieceSize(file, i)) parts[i] = blob; else await store.delete(pieceUrl(file, i));
    } catch { /* unreadable: fetched again */ }
  }));
  return parts;
}

// A whole file an earlier version kept under its old address: cut into pieces instead of downloading it again.
async function adopt(file, parts, store, legacy) {
  if (!store || !legacy || parts.every(Boolean)) return 0;
  for (const { cache, url } of legacy) {
    let whole = null;
    try { const hit = await cache.match(url); whole = hit && await hit.blob(); } catch { whole = null; }
    if (!whole || whole.size !== file.bytes) continue;
    let taken = 0;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]) continue;
      const piece = whole.slice(i * file.piece, i * file.piece + pieceSize(file, i));
      try { await store.put(pieceUrl(file, i), stored(piece)); } catch { return taken; }
      parts[i] = piece; taken += piece.size;
    }
    return taken;
  }
  return 0;
}

// The whole file as one Blob. `onProgress({ loaded, total, kept })` counts bytes on this device or in flight.
// Resolves to { blob, found, kept }: `found` bytes were already here, `kept` is false when the browser refused to store
// (storage full, private browsing); the file still works for this visit then.
export async function fetchPieces(file, { store = null, fetch = globalThis.fetch, onProgress, lanes = 3, tries = 4, legacy = null, pause = wait } = {}) {
  const parts = await keptPieces(file, store);
  const found = parts.reduce((sum, part) => sum + (part ? part.size : 0), 0) + await adopt(file, parts, store, legacy);
  const live = new Map();
  let kept = !!store;
  const report = () => {
    let loaded = 0;
    for (const part of parts) if (part) loaded += part.size;
    for (const value of live.values()) loaded += value;
    onProgress?.({ loaded, total: file.bytes, kept });
  };
  report();

  async function one(i) {
    const url = pieceUrl(file, i), size = pieceSize(file, i);
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url);
        if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + url);
        const reader = response.body.getReader(), chunks = [];
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); got += value.length; live.set(i, got); report();
          if (got > size) throw new Error(url + ' is longer than ' + size + ' bytes');
        }
        if (got !== size) throw new Error(url + ' has ' + got + ' bytes, expected ' + size);
        let blob = new Blob(chunks);
        if (kept) {
          try {
            await store.put(url, stored(blob));
            // Hold the kept copy (on disk) rather than the downloaded one (in memory).
            const back = await store.match(url), again = back && await back.blob();
            if (again && again.size === size) blob = again;
          } catch { kept = false; }
        }
        parts[i] = blob; live.delete(i); report();
        return;
      } catch (error) {
        live.delete(i); report();
        if (attempt >= tries) throw error;
        await pause(attempt * 1500);
      }
    }
  }

  const missing = parts.map((part, i) => part ? -1 : i).filter(i => i >= 0);
  let next = 0;
  const lane = async () => { while (next < missing.length) await one(missing[next++]); };
  await Promise.all(Array.from({ length: Math.min(lanes, missing.length) }, lane));
  return { blob: new Blob(parts), found, kept };
}

// Removes what lies under none of the `keep` path prefixes (pieces of an earlier model or runtime) and the caches of
// earlier versions.
export async function tidy(keep, { store, cacheStorage }) {
  if (store) for (const request of await store.keys()) {
    const path = new URL(request.url).pathname;
    if (!keep.some(prefix => path.startsWith(prefix))) await store.delete(request);
  }
  if (cacheStorage) for (const name of await cacheStorage.keys()) if (LEGACY(name)) await cacheStorage.delete(name);
}
