const CACHE_NAME = 'rww-assets-v1';

const PRECACHE_URLS = [
  '/assets/gun-rifel.png',
  '/assets/gun-smg.png',
  '/assets/gun-pistol.png',
  '/assets/gun-scope.png',
  '/assets/fire.webp',
  '/assets/btn-reload.webp',
];

function isCacheableAsset(pathname) {
  const isModel = pathname.startsWith('/models/') && pathname.endsWith('.onnx');
  const isWeaponImg =
    pathname.startsWith('/assets/') &&
    (pathname.endsWith('.webp') || pathname.endsWith('.png'));
  return isModel || isWeaponImg;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        PRECACHE_URLS.map((url) =>
          cache.match(url).then((existing) => (existing ? existing : cache.add(url))),
        ),
      ),
    ),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

// Cache-First strategy for /models/*.onnx and /assets/*.webp
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !isCacheableAsset(url.pathname)) {
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(req).then((cached) => {
        if (cached) {
          return cached;
        }
        return fetch(req).then((response) => {
          if (response && response.ok) {
            cache.put(req, response.clone());
          }
          return response;
        });
      }),
    ),
  );
});
