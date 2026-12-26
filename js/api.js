// Free, no-key public data services. Every call here is user-triggered
// (button press) and cached in IndexedDB to minimise mobile data use.
//
// - Place search / reverse: Nominatim (OpenStreetMap) — max ~1 req/sec policy.
// - Bicycle routing: FOSSGIS OSRM "routed-bike" demo server — reasonable,
//   non-commercial use, ~1 req/sec. For a public App Store release, move to a
//   self-hosted or commercial routing endpoint (see README).
// - Convenience stores / toilets: Overpass API (OpenStreetMap data).
// - Elevation: Open-Meteo elevation API (Copernicus DEM, 100 locations/req),
//   falling back to Open-Elevation. NOTE: OpenTopoData was used before but
//   its responses carry no Access-Control-Allow-Origin header, so browsers
//   block reading them (CORS) even though the API itself returns 200 — that
//   was why elevation never arrived in the published app. Both APIs below
//   send "Access-Control-Allow-Origin: *".

import { cacheGet, cacheSet } from "./db.js";
import { TARGET_BBOX, TARGET_PREFECTURES, coordKey, sampleAlongPath, simpleHash, nearestOnPath, haversine, pathDistance, parseOsrmRoute } from "./core.js";

export const netStats = { requests: 0, bytes: 0, cacheHits: 0 };

const DAY = 24 * 3600 * 1000;
const lastCallAt = new Map();

async function throttle(service, minGapMs) {
  const last = lastCallAt.get(service) || 0;
  const wait = last + minGapMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallAt.set(service, Date.now());
}

// Every request has a hard timeout so the UI can never sit on "計算中…"
// forever. Only plain network errors get one short retry; timeouts and
// HTTP errors fail fast with a readable message.
async function fetchJson(url, { service, minGapMs = 1100, timeoutMs = 12000, options = {} } = {}) {
  await throttle(service, minGapMs);
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
        // Browsers ignore the User-Agent header (they send their own + Referer,
        // which satisfies Nominatim policy); non-browser runtimes use ours.
        headers: { Accept: "application/json", "User-Agent": "roadbike-route-navi/0.1 (personal PWA)", ...(options.headers || {}) },
      });
      const text = await res.text();
      netStats.requests += 1;
      netStats.bytes += new Blob([text]).size;
      if (!res.ok) {
        const err = new Error(`通信エラー (${res.status})。少し待って再試行してください`);
        err.noRetry = true;
        throw err;
      }
      return JSON.parse(text);
    } catch (err) {
      if (err?.name === "AbortError") {
        throw new Error(`通信がタイムアウトしました（${Math.round(timeoutMs / 1000)}秒）。電波の良い場所で再試行してください`);
      }
      lastError = err;
      if (err?.noRetry || attempt === 1) break;
      await new Promise((r) => setTimeout(r, 800));
    } finally {
      clearTimeout(timer);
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

// Reverse-check which prefecture a point is in. Kept for optional checks;
// route calculation no longer calls this per waypoint (it was the main
// cause of multi-minute waits). Area limiting is bbox + search filtering.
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

// ---- Snap a point to the nearest rideable road (OSRM nearest) ----
// Waypoint pins must always sit on a road a bicycle can use. The caller
// decides how far is too far; this returns the snapped point + distance.
export async function snapToRoad(point) {
  const key = `snap:${coordKey(point)}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { ...cached, fromCache: true }; }
  const url =
    `https://routing.openstreetmap.de/routed-bike/nearest/v1/driving/${point.lon.toFixed(6)},${point.lat.toFixed(6)}?number=1`;
  const data = await fetchJson(url, { service: "osrm", minGapMs: 300, timeoutMs: 8000 });
  const wp = data.waypoints?.[0];
  if (data.code !== "Ok" || !wp?.location) throw new Error("近くに自転車で走れる道が見つかりませんでした");
  const [lon, lat] = wp.location;
  const result = { lat, lon, distance: wp.distance ?? haversine(point, { lat, lon }), name: wp.name || "" };
  await cacheSet(key, result, 30 * DAY);
  return { ...result, fromCache: false };
}

// ---- Bicycle routing (FOSSGIS OSRM): ALL waypoints in ONE request ----
// The old per-segment serial requests (plus a reverse-geocode per waypoint)
// made a 23-waypoint route take minutes. One request returns every leg;
// steps get cumulative alongM from parseOsrmRoute. Whole route is cached.
export async function routeWaypoints(points) {
  const key = `route2:${simpleHash(points.map((p) => coordKey(p)).join(">"))}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { ...cached, fromCache: true }; }
  const coords = points.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
  const url =
    `https://routing.openstreetmap.de/routed-bike/route/v1/driving/${coords}` +
    "?overview=full&geometries=geojson&steps=true&annotations=false";
  const data = await fetchJson(url, { service: "osrm", minGapMs: 300, timeoutMs: 20000 });
  if (data.code !== "Ok" || !data.routes?.length) {
    throw new Error("ルートが見つかりませんでした。経由地の位置を少しずらして再試行してください");
  }
  const result = parseOsrmRoute(data.routes[0]);
  if (result.geometry.length < 2) throw new Error("ルートが見つかりませんでした");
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
    timeoutMs: 40000,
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

// ---- Elevation profile ----
// Primary: Open-Meteo (CORS-enabled, 100 points in one GET).
// Fallback: Open-Elevation (CORS-enabled, chunked by 50).
// Failures are never cached, and the thrown message names both sources so
// the UI can show a readable reason with a retry button.
async function elevationFromOpenMeteo(samples) {
  const lat = samples.map((s) => s.lat.toFixed(5)).join(",");
  const lon = samples.map((s) => s.lon.toFixed(5)).join(",");
  const url = `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`;
  const data = await fetchJson(url, { service: "openmeteo", minGapMs: 300, timeoutMs: 15000 });
  if (!Array.isArray(data.elevation)) throw new Error("標高データの形式が想定と違いました");
  return data.elevation.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : null));
}

async function elevationFromOpenElevation(samples) {
  const out = [];
  for (let i = 0; i < samples.length; i += 50) {
    const chunk = samples.slice(i, i + 50);
    const locations = chunk.map((s) => `${s.lat.toFixed(5)},${s.lon.toFixed(5)}`).join("|");
    const url = `https://api.open-elevation.com/api/v1/lookup?locations=${encodeURIComponent(locations)}`;
    const data = await fetchJson(url, { service: "openelevation", minGapMs: 300, timeoutMs: 20000 });
    if (!Array.isArray(data.results)) throw new Error("標高データの形式が想定と違いました");
    for (const r of data.results) out.push(typeof r?.elevation === "number" ? r.elevation : null);
  }
  return out;
}

export async function fetchElevation(routePoints) {
  const samples = sampleAlongPath(routePoints, 100);
  const key = `ele2:${simpleHash(samples.map((s) => coordKey(s, 4)).join("|"))}`;
  const cached = await cacheGet(key);
  if (Array.isArray(cached) && cached.some((p) => typeof p.ele === "number")) {
    netStats.cacheHits += 1;
    return { profile: cached, fromCache: true };
  }
  const errors = [];
  for (const [label, fn] of [["Open-Meteo", elevationFromOpenMeteo], ["Open-Elevation", elevationFromOpenElevation]]) {
    try {
      const eles = await fn(samples);
      const valid = eles.filter((v) => typeof v === "number").length;
      if (eles.length < samples.length || valid < Math.max(2, samples.length * 0.8)) {
        throw new Error(`標高が${valid}/${samples.length}地点しか取れませんでした`);
      }
      const profile = samples.map((s, i) => ({ lat: s.lat, lon: s.lon, dist: s.dist, ele: eles[i] ?? null }));
      await cacheSet(key, profile, 90 * DAY);
      return { profile, fromCache: false, source: label };
    } catch (err) {
      errors.push(`${label}: ${err.message || "失敗"}`);
    }
  }
  throw new Error(`標高を取得できませんでした（${errors.join("／")}）。電波の良い場所で「標高を再取得」を押してください`);
}

export function streetViewUrl(point) {
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${point.lat.toFixed(6)},${point.lon.toFixed(6)}`;
}

export { haversine };
