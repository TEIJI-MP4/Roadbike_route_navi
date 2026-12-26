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
import { TARGET_BBOX, TARGET_PREFECTURES, coordKey, sampleAlongPath, simpleHash, nearestOnPath, haversine, pathDistance, parseOsrmRoute, pointInPolygon, mergeSnapCandidates, routeProfileFor, parseAccessWays } from "./core.js";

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

// ---- Snap candidates (OSRM nearest, bike + car profiles) ----
// The bicycle profile excludes trunk roads (国道248号など highway=trunk),
// so a tap on 国道248号 used to snap to a side street. Candidates therefore
// come from BOTH profiles and are merged in core.js; the UI asks which
// road when two distinct roads are close to the tap. Expressway candidates
// from the car profile are dropped there. Both requests are tiny and the
// merged result is cached for 30 days.
async function nearestCandidates(point, profile) {
  const url =
    `https://routing.openstreetmap.de/routed-${profile}/nearest/v1/driving/` +
    `${point.lon.toFixed(6)},${point.lat.toFixed(6)}?number=5`;
  const data = await fetchJson(url, { service: `osrm-${profile}`, minGapMs: 300, timeoutMs: 8000 });
  if (data.code !== "Ok") return [];
  return (data.waypoints || [])
    .filter((wp) => wp?.location)
    .map((wp) => {
      const [lon, lat] = wp.location;
      return { lat, lon, distance: wp.distance ?? haversine(point, { lat, lon }), name: wp.name || "" };
    });
}

export async function snapCandidates(point) {
  const key = `snap2:${coordKey(point)}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { candidates: cached, fromCache: true }; }
  const [bike, car] = await Promise.allSettled([
    nearestCandidates(point, "bike"),
    nearestCandidates(point, "car"),
  ]);
  const candidates = mergeSnapCandidates(
    bike.status === "fulfilled" ? bike.value : [],
    car.status === "fulfilled" ? car.value : [],
  );
  if (!candidates.length) throw new Error("近くに道が見つかりませんでした");
  await cacheSet(key, candidates, 30 * DAY);
  return { candidates, fromCache: false };
}

// Nearest candidate only (search results / current location, where asking
// "which road?" would be noise).
export async function snapToRoad(point) {
  const { candidates, fromCache } = await snapCandidates(point);
  return { ...candidates[0], fromCache };
}

// ---- Routing (FOSSGIS OSRM): ALL waypoints in ONE request ----
// Profile choice: bicycle normally; car when a pin sits on a trunk /
// national road, because the bicycle profile cannot route on trunk roads
// at all (verified: 瀬戸→多治見 bike 13.3km detour vs car 11.3km straight
// along 国道248号). Car-profile legs can include one-way detours, so they
// are used only for those segments. Whole route is cached per profile.
export async function routeWaypoints(points) {
  const profile = routeProfileFor(points);
  const key = `route3:${profile}:${simpleHash(points.map((p) => coordKey(p)).join(">"))}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { ...cached, profile, fromCache: true }; }
  const coords = points.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
  const url =
    `https://routing.openstreetmap.de/routed-${profile}/route/v1/driving/${coords}` +
    "?overview=full&geometries=geojson&steps=true&annotations=false";
  const data = await fetchJson(url, { service: `osrm-${profile}`, minGapMs: 300, timeoutMs: 20000 });
  if (data.code !== "Ok" || !data.routes?.length) {
    throw new Error("ルートが見つかりませんでした。経由地の位置を少しずらして再試行してください");
  }
  const result = parseOsrmRoute(data.routes[0]);
  if (result.geometry.length < 2) throw new Error("ルートが見つかりませんでした");
  await cacheSet(key, result, 30 * DAY);
  return { ...result, profile, fromCache: false };
}

// ---- Convenience stores / toilets (Overpass) ----
// Two entry points share one parser:
// - fetchPois(routePoints): along a calculated route (~600m).
// - fetchPoisInBounds(bounds, kinds): whatever the map currently shows,
//   so the トイレ / コンビニ chips work before any route exists. The
//   caller clamps an over-wide view to a radius around the centre.
// Toilets are gathered broadly: dedicated public toilets
// (amenity=toilets / building=toilets, e.g. park toilets) plus facilities
// tagged toilets=yes (convenience stores, cafes, ...). For the bounds
// search we also fetch named parks/gardens with geometry so an unnamed
// toilet can be labelled with the park it sits in.
const POI_CLAUSES = {
  convenience: (area) => [`nwr["shop"="convenience"]${area};`],
  toilets: (area) => [
    `nwr["amenity"="toilets"]${area};`,
    `nwr["building"="toilets"]${area};`,
    `nwr["toilets"="yes"]${area};`,
  ],
};

async function overpassQuery(query) {
  return fetchJson("https://overpass-api.de/api/interpreter", {
    service: "overpass",
    minGapMs: 1500,
    timeoutMs: 40000,
    options: {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `data=${encodeURIComponent(query)}`,
    },
  });
}

function elementPoint(el) {
  if (typeof el.lat === "number" && typeof el.lon === "number") return { lat: el.lat, lon: el.lon };
  const rings = [];
  if (Array.isArray(el.geometry) && el.geometry.length) rings.push(el.geometry);
  for (const m of el.members || []) {
    if (Array.isArray(m.geometry) && m.geometry.length) rings.push(m.geometry);
  }
  for (const ring of rings) {
    const pts = ring.filter((g) => typeof g.lat === "number" && typeof g.lon === "number");
    if (pts.length) {
      return {
        lat: pts.reduce((a, g) => a + g.lat, 0) / pts.length,
        lon: pts.reduce((a, g) => a + g.lon, 0) / pts.length,
      };
    }
  }
  if (typeof el.center?.lat === "number") return { lat: el.center.lat, lon: el.center.lon };
  return null;
}

function parkPolygons(elements) {
  const parks = [];
  for (const el of elements || []) {
    const tags = el.tags || {};
    if (!["park", "garden"].includes(tags.leisure) || !tags.name) continue;
    const rings = [];
    if (Array.isArray(el.geometry) && el.geometry.length >= 3) rings.push(el.geometry);
    for (const m of el.members || []) {
      if ((m.role === "outer" || !m.role) && Array.isArray(m.geometry) && m.geometry.length >= 3) {
        rings.push(m.geometry);
      }
    }
    if (rings.length) parks.push({ name: tags.name, rings });
  }
  return parks;
}

function parsePois(elements, kinds, parks = []) {
  const seen = new Set();
  const pois = [];
  for (const el of elements || []) {
    const tags = el.tags || {};
    if (["park", "garden"].includes(tags.leisure)) continue; // context only
    const point = elementPoint(el);
    if (!point) continue;
    const isConvenience = tags.shop === "convenience";
    const isToiletPlace = tags.amenity === "toilets" || tags.building === "toilets";
    const hasToilet = isToiletPlace || tags.toilets === "yes";
    let kind = null;
    if (isConvenience && kinds.includes("convenience")) kind = "convenience";
    else if (hasToilet && kinds.includes("toilets")) kind = "toilets";
    else if (isConvenience) kind = "convenience";
    else if (hasToilet) kind = "toilets";
    if (!kind) continue;
    const id = `${el.type}/${el.id}`;
    const dedupeKey = `${kind}:${point.lat.toFixed(4)},${point.lon.toFixed(4)}:${tags.name || ""}`;
    if (seen.has(id) || seen.has(dedupeKey)) continue;
    seen.add(id);
    seen.add(dedupeKey);
    const park = parks.find((pk) => pk.rings.some((ring) => pointInPolygon(point, ring)));
    pois.push({
      id, kind, lat: point.lat, lon: point.lon,
      name: tags.name || tags.brand ||
        (kind === "convenience" ? "コンビニ" : isToiletPlace ? "公衆トイレ" : "トイレのある施設"),
      contextName: park?.name || "",
      hasToilet,
      openingHours: tags.opening_hours || "",
      wheelchair: tags.wheelchair || "",
      fee: tags.fee || "",
      access: tags.access || "",
    });
  }
  return pois;
}

// Along a calculated route: sample every ~3km and search radiusM around
// each sample, so a long route does not become one huge bounding box.
export async function fetchPois(routePoints, { radiusM = 600 } = {}) {
  const routeKm = pathDistance(routePoints) / 1000;
  const sampleCount = Math.max(2, Math.min(21, Math.ceil(routeKm / 3) + 1));
  const samples = sampleAlongPath(routePoints, sampleCount);
  const key = `poi2:${simpleHash(routePoints.map((p) => coordKey(p, 4)).join("|"))}:${radiusM}`;
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { pois: cached, fromCache: true }; }

  const clauses = [];
  for (const s of samples) {
    const a = `(around:${radiusM},${s.lat.toFixed(5)},${s.lon.toFixed(5)})`;
    clauses.push(...POI_CLAUSES.convenience(a), ...POI_CLAUSES.toilets(a));
  }
  const query = `[out:json][timeout:30];(${clauses.join("")});out geom 300;`;
  const data = await overpassQuery(query);
  const pois = [];
  for (const poi of parsePois(data.elements, ["convenience", "toilets"])) {
    const near = nearestOnPath(poi, routePoints);
    if (near.distance > radiusM + 150) continue;
    pois.push({ ...poi, alongM: Math.round(near.progress), fromRouteM: Math.round(near.distance) });
  }
  pois.sort((a, b) => a.alongM - b.alongM || a.fromRouteM - b.fromRouteM);
  await cacheSet(key, pois, 7 * DAY);
  return { pois, fromCache: false };
}

// In the visible map bounds (already clamped by the caller when the view
// is very wide). kinds is a subset of ["convenience", "toilets"].
export async function fetchPoisInBounds(bounds, kinds) {
  const bbox = [bounds.south, bounds.west, bounds.north, bounds.east]
    .map((v) => v.toFixed(5)).join(",");
  const key = `poib1:${kinds.slice().sort().join("+")}:` +
    [bounds.south, bounds.west, bounds.north, bounds.east].map((v) => v.toFixed(3)).join(",");
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { pois: cached, fromCache: true }; }

  const area = `(${bbox})`;
  const clauses = kinds.flatMap((k) => POI_CLAUSES[k](area));
  let query = `[out:json][timeout:30];(${clauses.join("")});out geom 300;`;
  if (kinds.includes("toilets")) {
    // Named parks/gardens, to label park toilets (「鶴舞公園」など).
    query += `(way["leisure"~"^(park|garden)$"]["name"]${area};` +
      `relation["leisure"~"^(park|garden)$"]["name"]${area};);out geom 80;`;
  }
  const data = await overpassQuery(query);
  const center = { lat: (bounds.south + bounds.north) / 2, lon: (bounds.west + bounds.east) / 2 };
  const pois = parsePois(data.elements, kinds, parkPolygons(data.elements))
    .map((poi) => ({ ...poi, centerDistM: Math.round(haversine(center, poi)) }))
    .sort((a, b) => a.centerDistM - b.centerDistM);
  await cacheSet(key, pois, 7 * DAY);
  return { pois, fromCache: false };
}

// ---- Underpasses, bicycle access & rail overbridges (Overpass) ----
// Only the visible bounds (clamped by the caller), only on chip press,
// cached 7 days. Tag-derived classification lives in core.js
// (classifyAccessWay): tunnel=yes/building_passage underpasses,
// bicycle=yes/designated/permissive, cycleway lanes, sidewalk:bicycle,
// highway=cycleway, and bicycle=no/dismount. Missing tags = unknown;
// this never claims every underpass or sidewalk is recorded.
export async function fetchAccessWays(bounds) {
  const bbox = [bounds.south, bounds.west, bounds.north, bounds.east]
    .map((v) => v.toFixed(5)).join(",");
  const key = `access4:` +
    [bounds.south, bounds.west, bounds.north, bounds.east].map((v) => v.toFixed(3)).join(",");
  const cached = await cacheGet(key);
  if (cached) { netStats.cacheHits += 1; return { ways: cached, fromCache: true }; }
  const a = `(${bbox})`;
  const query = `[out:json][timeout:30];(` +
    `way["highway"]["tunnel"~"^(yes|building_passage)$"]${a};` +
    `way["highway"]["covered"="yes"]["layer"~"^-"]${a};` +
    // Underpass candidates mapped only as below-ground (layer<0) without
    // a tunnel tag, plus ways named 地下道 etc. (core.js filters culverts,
    // indoor/escalator and service ways out of the candidate rule).
    `way["highway"~"^(footway|path|cycleway|pedestrian|steps|unclassified|residential|track)$"]["layer"~"^-"]${a};` +
    `way["highway"]["name"~"地下道|地下歩道|アンダーパス"]${a};` +
    `way["highway"]["bicycle"~"^(yes|designated|permissive|official|no|private|dismount)$"]${a};` +
    `way["highway"="cycleway"]${a};` +
    `way["highway"]["cycleway"~"^(track|lane|shared_lane|opposite|opposite_lane|opposite_track|share_busway|crossing)$"]${a};` +
    `way["highway"]["cycleway:left"~"^(track|lane|shared_lane|opposite|opposite_lane|opposite_track)$"]${a};` +
    `way["highway"]["cycleway:right"~"^(track|lane|shared_lane|opposite|opposite_lane|opposite_track)$"]${a};` +
    `way["highway"]["sidewalk:bicycle"~"^(yes|designated)$"]${a};` +
    `way["highway"]["sidewalk:left:bicycle"~"^(yes|designated)$"]${a};` +
    `way["highway"]["sidewalk:right:bicycle"~"^(yes|designated)$"]${a};` +
    `way["highway"~"^(footway|path|cycleway|pedestrian|steps)$"]["bridge"~"^(yes|viaduct)$"]${a};` +
    `way["highway"~"^(footway|path|cycleway|pedestrian|steps)$"]["footway"="bridge"]${a};` +
    `way["highway"="steps"]["ramp"="yes"]${a};` +
    // Rail overbridges: every highway bridge (incl. trunk road bridges
    // like Route 21) plus the railway ways themselves, so core.js can
    // keep only bridges that actually cross a railway. Named 跨線橋・
    // 陸橋 and man_made=bridge outlines are included too.
    `way["highway"]["bridge"~"^(yes|viaduct)$"]${a};` +
    `way["highway"]["name"~"跨線橋|陸橋"]${a};` +
    `way["highway"]["bridge:name"~"跨線橋|陸橋"]${a};` +
    `way["man_made"="bridge"]["name"~"跨線橋|陸橋"]${a};` +
    `way["railway"~"^(rail|light_rail|subway|tram|narrow_gauge)$"]${a};` +
    `);out geom 1200;`;
  const data = await overpassQuery(query);
  const ways = parseAccessWays(data.elements, 600);
  await cacheSet(key, ways, 7 * DAY);
  return { ways, fromCache: false, truncated: (data.elements || []).length >= 1200 };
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
