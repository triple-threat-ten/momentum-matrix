// To Be Frank — Service Worker
// Bump CACHE_NAME on every deploy to force cache refresh for returning users.
const CACHE_NAME = 'tbf-v27-s1e';

const STATIC_FILES = [
  './',
  './index.html',
  './styles.css',
  './logic.js',
  './storage.js',
  './app.js',
  './copy.js',
  './sync.js',
  './manifest.json',
  './fonts/archivo-latin-wght-normal.woff2',
  './fonts/archivo-latin-ext-wght-normal.woff2',
  './icon-192.png'
];

// Install: cache all static files
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(STATIC_FILES))
  );
  self.skipWaiting();
});

// Activate: delete old caches
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// v26.2: the pinned Supabase library never changes at this URL → cache-first, so the
// app (and its change tracking) still starts offline.
const SUPABASE_LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js';

// Fetch: try network first, fall back to cache (ensures fresh deploys load immediately)
self.addEventListener('fetch', event => {
  if (event.request.url === SUPABASE_LIB) {
    event.respondWith(
      caches.match(event.request).then(hit => hit || fetch(event.request).then(res => {
        if (res.ok) { const clone = res.clone(); caches.open(CACHE_NAME).then(c => c.put(event.request, clone)); }
        return res;
      }))
    );
    return;
  }
  // Only handle same-origin GET requests. Supabase API calls (cross-origin) are
  // never touched or cached.
  if (!event.request.url.startsWith(self.location.origin)) return;
  if (event.request.method !== 'GET') return;

  event.respondWith(
    fetch(event.request)
      .then(response => {
        // Update cache with fresh response
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
