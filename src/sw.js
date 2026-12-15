// Offline support. The application shell (this version's scripts and styles, and the inference runtime's JavaScript) is
// stored at install; the WebAssembly runtime and the model are stored piece by piece by the depth worker when a tool
// first needs them (store.js), and their requests pass through here untouched. Nothing is ever sent anywhere: this
// worker only answers requests for this site's own files.
const VERSION = '{{VERSION}}', SHELL = "{{SHELL}}", NAME = 'shell-' + VERSION;

self.addEventListener('install', event => {
  event.waitUntil(caches.open(NAME).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('shell-') && key !== NAME).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const { request } = event, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/blobs/')) return;
  if (request.mode === 'navigate') {
    // The page itself: fresh when there is a connection, the stored copy when there is not.
    event.respondWith(fetch(request).then(response => {
      if (response.ok && url.pathname === '/') { const copy = response.clone(); caches.open(NAME).then(cache => cache.put('/', copy)); }
      return response;
    }).catch(() => caches.match('/', { cacheName: NAME }).then(hit => hit || Response.error())));
    return;
  }
  // Versioned files never change under the same address, so a stored copy is always right.
  event.respondWith(caches.match(request, { ignoreVary: true }).then(hit => hit || fetch(request)));
});
