/* App-shell cache only. Live data (/api/*) is never cached: every bill and stock change goes to the server. */
const V = "stockdesk-shell-v2";
const SHELL = ["/", "/manifest.json", "/icon.svg", "/shim.js", "/icons/icon-192.png", "/icons/icon-512.png", "/vendor/html5-qrcode.min.js", "/vendor/qrcode.js"];
self.addEventListener("install", e => e.waitUntil(caches.open(V).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return; // network only
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(V).then(ch => ch.put(e.request, c)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match("/"))));
});
