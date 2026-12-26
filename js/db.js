// Local-first storage (IndexedDB). Routes, rides, sidewalk checks, settings
// and API response cache all stay on the device. Nothing is uploaded.

const DB_NAME = "roadbike-route-navi";
const DB_VERSION = 1;
export const STORES = ["routes", "rides", "checks", "settings", "apiCache"];

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const os = t.objectStore(store);
        const req = fn(os);
        t.oncomplete = () => resolve(req ? req.result : undefined);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

export const db = {
  put: (store, value) => tx(store, "readwrite", (os) => os.put(value)),
  get: (store, id) => tx(store, "readonly", (os) => os.get(id)),
  all: (store) => tx(store, "readonly", (os) => os.getAll()),
  remove: (store, id) => tx(store, "readwrite", (os) => os.delete(id)),
  clear: (store) => tx(store, "readwrite", (os) => os.clear()),
};

export function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// API response cache with TTL. Keyed by a string the caller builds.
export async function cacheGet(key) {
  try {
    const row = await db.get("apiCache", key);
    if (!row) return null;
    if (row.expiresAt && row.expiresAt < Date.now()) {
      await db.remove("apiCache", key);
      return null;
    }
    return row.value;
  } catch {
    return null;
  }
}

export async function cacheSet(key, value, ttlMs) {
  try {
    await db.put("apiCache", { id: key, value, expiresAt: ttlMs ? Date.now() + ttlMs : null, savedAt: Date.now() });
  } catch {
    // Cache is best-effort; storage pressure must never break the app.
  }
}

export async function getSetting(key, fallback) {
  try {
    const row = await db.get("settings", key);
    return row ? row.value : fallback;
  } catch {
    return fallback;
  }
}

export async function setSetting(key, value) {
  try {
    await db.put("settings", { id: key, value });
  } catch { /* best effort */ }
}
