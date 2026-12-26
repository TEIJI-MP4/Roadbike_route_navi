// Free, no-key public data services. Every call here is user-triggered
// (button press) and cached in IndexedDB to minimise mobile data use.
//
// - Place search / reverse: Nominatim (OpenStreetMap) — max ~1 req/sec policy.
// - Bicycle routing: FOSSGIS OSRM "routed-bike" demo server — reasonable,
//   non-commercial use, ~1 req/sec. For a public App Store release, move to a
//   self-hosted or commercial routing endpoint (see README).
// - Convenience stores / toilets: Overpass API (OpenStreetMap data).
// - Elevation: OpenTopoData public API (SRTM 90m), 100 locations/request.
//   (Open-Meteo elevation was tried first but its shared-IP daily limit was
//   already exhausted during development, so OpenTopoData is the default.)

import { cacheGet, cacheSet } from "./db.js";
import { TARGET_BBOX, TARGET_PREFECTURES, coordKey, sampleAlongPath, simpleHash, nearestOnPath, haversine, pathDistance } from "./core.js";

export const netStats = { requests: 0, bytes: 0, cacheHits: 0 };

const DAY = 24 * 3600 * 1000;
const lastCallAt = new Map();

async function throttle(service, minGapMs) {
  const last = lastCallAt.get(service) || 0;
  const wait = last + minGapMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallAt.set(service, Date.now());
}

async function fetchJson(url, { service, minGapMs = 1100, options = {} } = {}) {
  await throttle(service, minGapMs);
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        // Browsers ignore the User-Agent header (they send their own + Referer,
        // which satisfies Nominatim policy); non-browser runtimes use ours.
        headers: { Accept: "application/json", "User-Agent": "roadbike-route-navi/0.1 (personal PWA)", ...(options.headers || {}) },
      });
      const text = await res.text();
      netStats.requests += 1;
      netStats.bytes += new Blob([text]).size;
      if (!res.ok) throw new Error(`通信エラー (${res.status})`);
      return JSON.parse(text);
    } catch (err) {
      lastError = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1200));
    }
  }
  throw lastError instanceof Error && lastError.message.startsWith("通信エラー")
    ? lastError
    : new Error("通信に失敗しました。電波の良い場所で再試行してください");
}

// ---- Place search (Nominatim), bounded + filtered to Gifu / Aichi ----
export async function searchPlaces(query) {
  const q = query.trim();
  const key = `search:${q.toLowerCase()}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { results: cached, fromCache: true }; }
  const viewbox = `${TARGET_BBOX.minLon},${TARGET_BBOX.maxLat},${TARGET_BBOX.maxLon},${TARGET_BBOX.minLat}`;
  const url =
    "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=10&addressdetails=1" +
    `&countrycodes=jp&viewbox=${viewbox}&bounded=1&accept-language=ja&q=${encodeURIComponent(q)}`;
  const data = await fetchJson(url, { service: "nominatim" });
  const results = data
    .map((d) => {
      const pref = d.address?.province || d.address?.state || "";
      return {
        name: d.name || d.display_name.split(",")[0],
        displayName: d.display_name,
        lat: parseFloat(d.lat),
        lon: parseFloat(d.lon),
        prefecture: pref,
        inArea: TARGET_PREFECTURES.includes(pref),
      };
    })
    .filter((r) => r.inArea);
  await cacheSet(key, results, 30 * DAY);
  return { results, fromCache: false };
}

// Reverse-check which prefecture a point is in (used before route calc / save).
// Cached on a ~100m grid so repeat checks cost no data.
export async function prefectureOf(point) {
  const key = `rev:${coordKey(point, 3)}`;
  const cached = await cacheGet(key);
  if (cached !== null && cached !== undefined) { netStats.cacheHits += 1; return cached; }
  const url =
    `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=5&addressdetails=1&accept-language=ja` +
    `&lat=${point.lat.toFixed(5)}&lon=${point.lon.toFixed(5)}`;
  let pref = "";
  try {
    const data = await fetchJson(url, { service: "nominatim" });
    pref = data.address?.province || data.address?.state || "";
  } catch {
    return null; // unknown (offline etc.) — caller decides how strict to be
  }
  await cacheSet(key, pref, 90 * DAY);
  return pref;
}

// ---- Bicycle routing (FOSSGIS OSRM), cached per segment ----
// Segment caching means adding one waypoint only fetches the new segment.
export async function routeSegment(a, b) {
  const key = `seg:${coordKey(a)}>${coordKey(b)}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { ...cached, fromCache: true }; }
  const coords = `${a.lon.toFixed(6)},${a.lat.toFixed(6)};${b.lon.toFixed(6)},${b.lat.toFixed(6)}`;
  const url =
    `https://routing.openstreetmap.de/routed-bike/route/v1/driving/${coords}` +
    "?overview=full&geometries=geojson&steps=true&annotations=false";
  const data = await fetchJson(url, { service: "osrm", minGapMs: 600 });
  if (data.code !== "Ok" || !data.routes?.length) throw new Error("この区間のルートが見つかりませんでした");
  const route = data.routes[0];
  const geometry = route.geometry.coordinates.map(([lon, lat]) => ({ lat, lon }));
  const steps = [];
  for (const leg of route.legs || []) {
    for (const step of leg.steps || []) {
      const [lon, lat] = step.maneuver.location;
      steps.push({
        lat, lon,
        type: step.maneuver.type,
        modifier: step.maneuver.modifier || "",
        name: step.name || "",
        distance: step.distance,
      });
    }
  }
  const result = { geometry, steps, distance: route.distance, duration: route.duration };
  await cacheSet(key, result, 30 * DAY);
  return { ...result, fromCache: false };
}

// ---- Convenience stores / toilets along the route (Overpass) ----
// Samples the route every ~4km and searches 700m around each sample, so a
// long route does not become one huge bounding-box query.
export async function fetchPois(routePoints, { radiusM = 600 } = {}) {
  const routeKm = pathDistance(routePoints) / 1000;
  const sampleCount = Math.max(2, Math.min(21, Math.ceil(routeKm / 3) + 1));
  const samples = sampleAlongPath(routePoints, sampleCount);
  const key = `poi:${simpleHash(routePoints.map((p) => coordKey(p, 4)).join("|"))}:${radiusM}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { pois: cached, fromCache: true }; }

  const around = samples.map((s) => `(around:${radiusM},${s.lat.toFixed(5)},${s.lon.toFixed(5)})`).join("");
  const clauses = [];
  for (const s of samples) {
    const a = `(around:${radiusM},${s.lat.toFixed(5)},${s.lon.toFixed(5)})`;
    clauses.push(`node["shop"="convenience"]${a};way["shop"="convenience"]${a};`);
    clauses.push(`node["amenity"="toilets"]${a};way["amenity"="toilets"]${a};`);
  }
  void around;
  const query = `[out:json][timeout:30];(${clauses.join("")});out center tags 200;`;
  const data = await fetchJson("https://overpass-api.de/api/interpreter", {
    service: "overpass",
    minGapMs: 1500,
    options: {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `data=${encodeURIComponent(query)}`,
    },
  });
  const seen = new Set();
  const pois = [];
  for (const el of data.elements || []) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (typeof lat !== "number" || typeof lon !== "number") continue;
    const id = `${el.type}/${el.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const kind = el.tags?.shop === "convenience" ? "convenience" : "toilets";
    const near = nearestOnPath({ lat, lon }, routePoints);
    if (near.distance > radiusM + 150) continue;
    pois.push({
      id, kind, lat, lon,
      name: el.tags?.name || el.tags?.brand || (kind === "convenience" ? "コンビニ" : "トイレ"),
      openingHours: el.tags?.opening_hours || "",
      alongM: Math.round(near.progress),
      fromRouteM: Math.round(near.distance),
    });
  }
  pois.sort((a, b) => a.alongM - b.alongM || a.fromRouteM - b.fromRouteM);
  await cacheSet(key, pois, 7 * DAY);
  return { pois, fromCache: false };
}

// ---- Elevation profile (OpenTopoData SRTM90m), max 100 points/request ----
export async function fetchElevation(routePoints) {
  const samples = sampleAlongPath(routePoints, 100);
  const key = `ele:${simpleHash(samples.map((s) => coordKey(s, 4)).join("|"))}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { profile: cached, fromCache: true }; }
  const locations = samples.map((s) => `${s.lat.toFixed(5)},${s.lon.toFixed(5)}`).join("|");
  const url = `https://api.opentopodata.org/v1/srtm90m?locations=${encodeURIComponent(locations)}`;
  const data = await fetchJson(url, { service: "opentopodata" });
  if (data.status !== "OK" || !Array.isArray(data.results)) throw new Error("標高を取得できませんでした");
  const profile = samples.map((s, i) => ({
    lat: s.lat, lon: s.lon, dist: s.dist,
    ele: typeof data.results[i]?.elevation === "number" ? data.results[i].elevation : null,
  }));
  await cacheSet(key, profile, 90 * DAY);
  return { profile, fromCache: false };
}

export function streetViewUrl(point) {
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${point.lat.toFixed(6)},${point.lon.toFixed(6)}`;
}

export { haversine };
