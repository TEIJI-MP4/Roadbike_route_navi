// Service worker: app-shell caching + bounded cache of map tiles actually viewed.
// It never prefetches or bulk-downloads tiles (OpenStreetMap tile policy).
const SHELL_CACHE = "shell-v20";
const TILE_CACHE = "tiles-v6";
const TILE_CACHE_MAX = 400; // ~400 tiles is roughly 6-12 MB depending on area

const SHELL_FILES = [
  "./",
  "./index.html",
  "./css/styles.css?v=20",
  "./js/app.js?v=20",
  "./js/core.js?v=20",
  "./js/db.js?v=20",
  "./js/api.js?v=20",
  "./js/sync.js?v=20",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js",
  "https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css",
  "https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js",
  "https://unpkg.com/@maplibre/maplibre-gl-leaflet@0.1.4/leaflet-maplibre-gl.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => Promise.allSettled(SHELL_FILES.map((url) => cache.add(new Request(url, { cache: "reload" })))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((n) => ![SHELL_CACHE, TILE_CACHE].includes(n)).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

async function trimTileCache() {
  const cache = await caches.open(TILE_CACHE);
  const keys = await cache.keys();
  if (keys.length <= TILE_CACHE_MAX) return;
  // Oldest entries first (insertion order).
  for (const key of keys.slice(0, keys.length - TILE_CACHE_MAX)) {
    await cache.delete(key);
  }
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return; // API POSTs (Overpass) go to network; app caches results in IndexedDB.

  // Firebase Auth/Firestore and its SDK are never cached by this worker:
  // credentials, tokens and synced personal data must not enter Cache
  // Storage. The SDK is also loaded only when sync is used.
  if (url.hostname === "www.gstatic.com" ||
      url.hostname.endsWith(".googleapis.com") ||
      url.hostname.endsWith(".firebaseapp.com") ||
      url.hostname.endsWith(".firebaseio.com")) {
    return;
  }

  // Map tiles / vector assets: only what was viewed. Tiles, glyphs and
  // sprites are immutable -> cache-first. The style JSON and TileJSON are
  // unversioned and change upstream -> network-first (cache as offline
  // fallback) so a stale/broken style can never stick around.
  if (url.hostname === "tiles.openfreemap.org" ||
      url.hostname === "tile.openstreetmap.jp" || url.hostname === "tile.openstreetmap.org") {
    const mutable = url.pathname.startsWith("/styles/") || url.pathname === "/planet";
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const hit = await cache.match(event.request);
        if (hit && !mutable) return hit;
        try {
          const res = await fetch(event.request);
          if (res.ok || res.type === "opaque") {
            cache.put(event.request, res.clone()).then(trimTileCache);
          }
          return res;
        } catch (err) {
          if (hit) return hit;
          throw err;
        }
      })
    );
    return;
  }

  // App shell (same origin): network-first with a short timeout so updates
  // arrive immediately, falling back to cache offline. Leaflet CDN:
  // cache-first (pinned version).
  const isShell = url.origin === self.location.origin;
  const isCdn = url.hostname === "unpkg.com";
  if (isShell || isCdn) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        // Exact-URL match only: "?v=20" assets must never be answered with a
        // cached unversioned (old) file. Versioned assets and the pinned
        // CDN files are immutable -> cache-first. The HTML shell and other
        // unversioned files are network-first with cache only as an
        // offline fallback (no timeout race: a slow network must not
        // resurrect a stale shell).
        const hit = await cache.match(event.request);
        if ((isCdn || url.searchParams.has("v")) && hit) return hit;
        try {
          const res = await fetch(event.request);
          if (res.ok || res.type === "opaque") {
            cache.put(event.request, res.clone());
          }
          return res;
        } catch (err) {
          if (hit) return hit;
          throw err;
        }
      })
    );
    return;
  }

  // Everything else (search / routing / elevation APIs): network only.
  // The app layer caches those results in IndexedDB with explicit TTLs.
});
