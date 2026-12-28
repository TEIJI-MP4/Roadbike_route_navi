// UI + map + navigation. Pure calculations live in core.js,
// network access in api.js, persistence in db.js.
import {
  TARGET_BBOX, haversine, pathDistance, bearing, inTargetBbox,
  sampleAlongPath, elevationGainLoss, nearestOnPath, PauseResumeDetector, isStoppedSpeed, RideSampleFilter, averageSpeedKmh,
  summarizeRides, thinTrack, rideTrackMapData, toGpx, parseGpx, formatDistance, formatDuration,
  turnLabel, turnArrowDeg, estimateDurationS, compassLabel, snapThresholdM, snapAllowanceM, refineSnapCandidates, roadShields,
  planRouteSegments, buildStraightSteps, combineRouteParts,
  encodeShareRoute, decodeShareRoute, visibleSyncRecords, makeSyncTombstone, touchSyncRecord, mergeSyncRecords,
  clampInsertIndex, insertWaypointAt, buildSavedRouteRecord, detectRouteBacktrack, routeProfileFor,
  HeadingSmoother, unwrapAngleDeg, navZoomForSpeed, headingUpCenter,
} from "./core.js?v=29";
import { db, newId, getSetting, setSetting } from "./db.js?v=29";
import { searchPlaces, snapCandidates, routeWaypoints, fetchPois, fetchPoisInBounds, fetchAccessWays, fetchElevation, streetViewUrl, netStats } from "./api.js?v=29";
import { createSyncManager } from "./sync.js?v=29";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));

let toastTimer = null;
function toast(msg, ms = 3200) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
}

async function withBusy(btn, label, fn) {
  const btns = Array.isArray(btn) ? btn : [btn];
  const originals = btns.map((b) => b.textContent);
  const setLabel = (text) => btns.forEach((b) => { b.textContent = text; });
  btns.forEach((b) => { b.disabled = true; });
  setLabel(label);
  try {
    return await fn(setLabel);
  } catch (err) {
    console.error(err);
    toast(err.message || "エラーが発生しました");
  } finally {
    btns.forEach((b, i) => { b.disabled = false; b.textContent = originals[i]; });
    updateNetIndicator();
  }
}

function download(filename, text, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// ---------------- Firebase sync (optional, local-first) ----------------
const syncManager = createSyncManager({
  toast,
  onState: renderSyncState,
  onDataChanged: async () => {
    state.checks = visibleSyncRecords(await db.all("checks"));
    renderChecks();
    await renderSavedRoutes();
    await renderHistory();
  },
});

function renderSyncState(syncState) {
  const account = $("sync-account");
  const status = $("sync-status");
  if (!account || !status) return;
  const user = syncState.user;
  const restoring = !user && syncState.status === "loading";
  const providerLabel = user?.provider === "password" ? "メール方式"
    : user?.provider === "google.com" ? "Google方式" : "";
  account.textContent = user
    ? `ログイン中: ${user.displayName || user.email || "アカウント"}${user.displayName && user.email ? `（${user.email}）` : ""}${providerLabel ? `・${providerLabel}` : ""}`
    : restoring ? "ログイン状態を確認しています…" : "未ログイン";
  const last = syncState.lastSyncAt
    ? ` 最終同期: ${new Date(syncState.lastSyncAt).toLocaleString("ja-JP")}`
    : "";
  status.textContent = `${syncState.message}${last}`;
  // Hide login controls while a previous session is being restored, so
  // an update never looks like a forced re-login. Email + app-specific
  // password is primary; Google popup is desktop-only and is hidden in
  // an installed PWA, where redirect sign-in cannot work.
  const standalone = window.matchMedia?.("(display-mode: standalone)")?.matches ||
    window.navigator.standalone === true;
  $("sync-email-form").classList.toggle("hidden", !!user || restoring);
  $("sync-login-btn").classList.toggle("hidden", !!user || restoring || standalone);
  $("sync-google-note").classList.toggle("hidden", !!user || restoring);
  $("sync-google-note").textContent = standalone
    ? "ホーム画面アプリではGoogleログインは使えないため表示していません。上のメールアドレス＋専用パスワード方式を使ってください。"
    : "Googleログインはパソコン向けの補助です。ホーム画面に追加したアプリでは、上のメールアドレス＋専用パスワード方式を使ってください。";
  const authBusy = syncState.status === "loading";
  for (const id of ["sync-login-btn", "sync-email-submit", "sync-reset-btn",
    "sync-mode-login", "sync-mode-register", "sync-email", "sync-password",
    "sync-password-confirm"]) {
    $(id).disabled = authBusy;
  }
  $("sync-now-btn").classList.toggle("hidden", !user);
  $("sync-now-btn").disabled = syncState.status === "syncing" || syncState.status === "loading";
  $("sync-now-btn").textContent = syncState.status === "error" || syncState.status === "pending"
    ? "同期を再試行" : "今すぐ同期";
  $("sync-logout-btn").classList.toggle("hidden", !user);
}

// ---------------- State ----------------
const state = {
  mode: "waypoint", // "waypoint" | "manual" | "check"
  waypoints: [], // {lat, lon, name, manual?} manual = 歩道・手動ピン（スナップなし）
  geometry: [], // routed polyline [{lat, lon}]
  steps: [], // maneuvers {lat, lon, type, modifier, name, alongM}
  distanceM: 0,
  durationS: 0,
  elevationProfile: null,
  pois: [],
  accessWays: [],
  accessVisible: false,
  checks: [],
  routeName: "",
  insertAtIndex: null, // null = append; otherwise insert next pin at this position
  openWaypointIndex: null, // accordion: only this waypoint card is open
  editingRouteId: null, // saved route being edited (overwrite target)
  editingRouteName: "",
  undoStack: [],
  dataSaver: true,
  avgSpeedKmh: 20,
  fullscreen: false,
};

function snapshot() {
  state.undoStack.push(JSON.stringify({
    waypoints: state.waypoints, geometry: state.geometry, steps: state.steps,
    distanceM: state.distanceM, durationS: state.durationS, elevationProfile: state.elevationProfile,
    routeName: state.routeName, insertAtIndex: state.insertAtIndex,
    editingRouteId: state.editingRouteId, editingRouteName: state.editingRouteName,
  }));
  if (state.undoStack.length > 30) state.undoStack.shift();
}

function invalidateRoute() {
  state.geometry = [];
  state.steps = [];
  state.distanceM = 0;
  state.durationS = 0;
  state.elevationProfile = null;
  state.pois = state.pois.filter((poi) => poi.centerDistM != null)
    .map(({ alongM, fromRouteM, ...rest }) => rest);
  if (!state.pois.length) $("poi-section").classList.add("hidden");
  else renderPois();
  renderRouteStats();
  drawRouteLine();
}

// ---------------- Map ----------------
const map = L.map("map", {
  center: [35.32, 136.95],
  zoom: 9,
  minZoom: 8,
  // Zoom right in to 19 so a narrow street running alongside a big road
  // can be tapped precisely. Vector tiles top out at z14 and are simply
  // overzoomed (no extra downloads); the raster fallback overzooms its
  // z18 tiles the same way.
  maxZoom: 19,
  // Half-level zooms so navigation can sit at z17.5 (about 270m across a
  // phone screen) instead of jumping between z17 and z18.
  zoomSnap: 0.5,
  zoomDelta: 0.5,
  maxBounds: [[TARGET_BBOX.minLat - 0.15, TARGET_BBOX.minLon - 0.15], [TARGET_BBOX.maxLat + 0.15, TARGET_BBOX.maxLon + 0.15]],
  zoomControl: true,
});
map.zoomControl.setPosition("bottomleft"); // right side is for the FAB column
const MAP_ATTRIBUTION =
  '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> ' +
  '&copy; <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> ' +
  'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
map.attributionControl.setPrefix(false);
map.attributionControl.addAttribution(MAP_ATTRIBUTION);

// Modern, pale vector basemap: OpenFreeMap Liberty recoloured toward the
// reference photo (mint-green mountains/forest/parks, blue-grey arterials,
// white minor streets, pale land, light-blue water, Noto Sans labels,
// blue hexagon prefectural shields / blue national shields). Buildings,
// minor streets, paths and neighbourhood labels are held back until higher
// zooms so the map does not turn into speckles when zoomed out.
// Leaflet still owns markers/dragging/popups; MapLibre only draws the base.
// If WebGL / the style is unavailable, fall back to OSM Japan raster tiles.
// (CARTO raster basemaps now require an API key, so they are not used.)
const MAP_STYLE_URLS = {
  standard: "https://tiles.openfreemap.org/styles/liberty",
  pale: "https://tiles.openfreemap.org/styles/positron",
};
let baseLayer = null;
let mapStyleName = "standard";
const mapStyleCache = new Map();
// The history detail has its own small Leaflet map. Keep its lifecycle
// separate from the main map so opening/closing a ride never moves the
// route-creation map or leaves a second GL map behind.
let rideDetailMap = null;
let rideDetailBaseLayer = null;
let rideDetailBaseKind = null;
let rideDetailStyleName = null;
let rideDetailMapGeneration = 0;
let rideDetailTrackData = null;

function modernizeMapStyle(style, pale = false) {
  const out = JSON.parse(JSON.stringify(style));
  delete out.sources?.ne2_shaded;
  out.layers = (out.layers || []).filter((layer) => layer.id !== "natural_earth" &&
    layer.id !== "highway-shield-us-interstate" && layer.id !== "road_shield_us");
  const setPaint = (layer, key, value) => {
    layer.paint = layer.paint || {};
    layer.paint[key] = value;
  };
  const setLayout = (layer, key, value) => {
    layer.layout = layer.layout || {};
    layer.layout[key] = value;
  };
  const cloneLayer = (template, id, changes = {}) => {
    if (!template) return null;
    const layer = JSON.parse(JSON.stringify(template));
    layer.id = id;
    Object.assign(layer, changes);
    return layer;
  };
  // Smooth zoom interpolation from [[zoom, value], …] stops. Used for road
  // widths / opacities so lines grow gradually instead of jumping (and so
  // casings stay thin and pale while zoomed out).
  const zoomStops = (stops) => {
    const last = stops[stops.length - 1];
    const capped = last[0] < 24 ? [...stops, [24, last[1]]] : stops;
    return ["interpolate", ["linear"], ["zoom"],
      ...capped.flatMap(([zoom, value]) => [zoom, value])];
  };
  const fadeIn = (startZoom, from, to, span = 0.8) =>
    zoomStops([[startZoom, from], [startZoom + span, to]]);
  const delayLayer = (layer, minzoom) => {
    layer.minzoom = Math.max(layer.minzoom || 0, minzoom);
  };

  // Land-use classes the stock styles do not draw (commercial / retail /
  // industrial / farmland …), cloned from the residential fill so the
  // source and geometry filter stay valid for both Liberty and Positron.
  const residential = out.layers.find((l) => l.id === "landuse_residential" && l.type === "fill");
  if (residential) {
    const extras = [
      ["landuse_commercial", "landuse", ["commercial", "retail"], "#fdf6df"],
      ["landuse_industrial", "landuse", ["industrial", "railway", "construction"], "#f2efe6"],
      ["landcover_farmland", "landcover", ["farmland"], "#fbf3d9"],
    ].map(([id, sourceLayer, classes, color]) => {
      const layer = cloneLayer(residential, id, {
        "source-layer": sourceLayer,
        filter: ["all",
          ["match", ["geometry-type"], ["MultiPolygon", "Polygon"], true, false],
          ["match", ["get", "class"], classes, true, false]],
        paint: { "fill-color": color, "fill-opacity": 0.9 },
      });
      delete layer.minzoom;
      return layer;
    }).filter(Boolean);
    out.layers.splice(out.layers.indexOf(residential) + 1, 0, ...extras);
  }

  // Railway line names along the line (e.g. 名鉄小牧線 in the reference),
  // cloned from the major-road name layer.
  const majorName = out.layers.find((l) => l.id === "highway-name-major" && l.type === "symbol");
  if (majorName && !out.layers.some((l) => l.id === "railway-name")) {
    const railway = cloneLayer(majorName, "railway-name", {
      minzoom: 11.5,
      filter: ["all",
        ["match", ["geometry-type"], ["LineString", "MultiLineString"], true, false],
        ["match", ["get", "class"], ["rail", "transit"], true, false]],
    });
    out.layers.splice(out.layers.indexOf(majorName), 0, railway);
  }

  // Road-number shields split by network so they can be drawn like the
  // reference: prefectural = blue hexagon, national = blue rounded plate,
  // expressway = green plate. The plate images are generated locally and
  // registered through styleimagemissing (see addVectorBaseMap), because
  // the stock sprite shields are white/grey. Municipal refs are hidden.
  const shieldTemplate = out.layers.find((l) => l.id === "highway-shield-non-us" && l.type === "symbol");
  if (shieldTemplate) {
    const network = ["coalesce", ["get", "route_1_network"], ""];
    const isNational = ["any",
      ["==", network, "JP:national"],
      ["in", "国道", ["coalesce", ["get", "name"], ""]]];
    const isExpressway = ["any",
      ["==", ["get", "class"], "motorway"],
      [">=", ["index-of", "expressway", network], 0],
      ["==", ["slice", ["coalesce", ["get", "ref"], ""], 0, 1], "E"]];
    const shieldLayer = (id, iconPrefix, minzoom, condition) => {
      const layer = cloneLayer(shieldTemplate, id, { minzoom });
      layer.filter = ["all",
        ["<=", ["get", "ref_length"], 6],
        ["match", ["geometry-type"], ["LineString", "MultiLineString"], true, false],
        condition];
      setLayout(layer, "icon-image", ["concat", iconPrefix, ["to-string", ["get", "ref_length"]]]);
      setLayout(layer, "symbol-placement", ["step", ["zoom"], "point", 11, "line"]);
      setLayout(layer, "symbol-spacing", 300);
      setLayout(layer, "text-font", ["Noto Sans Bold"]);
      setLayout(layer, "text-size", ["interpolate", ["linear"], ["zoom"], 10, 10, 14, 11.5, 18, 12.5, 19, 13]);
      setLayout(layer, "text-padding", 2);
      setLayout(layer, "icon-padding", 2);
      setPaint(layer, "text-color", "#ffffff");
      setPaint(layer, "text-halo-color", "rgba(255,255,255,0)");
      setPaint(layer, "text-halo-width", 0);
      return layer;
    };
    const shields = [
      shieldLayer("jp-shield-prefectural", "jp-pref-shield-", 10, ["all",
        ["!", isNational], ["!", isExpressway],
        ["match", ["get", "class"], ["primary", "secondary", "tertiary", "trunk"], true, false],
        ["any",
          ["==", ["index-of", "JP:prefectural", network], 0],
          ["<=", ["get", "ref_length"], 3]]]),
      shieldLayer("jp-shield-national", "jp-national-shield-", 10,
        ["all", isNational, ["!", isExpressway]]),
      shieldLayer("jp-shield-expressway", "jp-expressway-shield-", 8, isExpressway),
    ];
    out.layers.splice(out.layers.indexOf(shieldTemplate), 1, ...shields);
  }

  // Neighbourhood labels (町名・丁目) are dense in Japanese cities and make
  // the map look speckled when zoomed out, so split them out of label_other
  // and only show them once sufficiently zoomed in (see the label branch).
  const labelOther = out.layers.find((l) => l.id === "label_other" && l.type === "symbol");
  if (labelOther && !out.layers.some((l) => l.id === "label_neighbourhood")) {
    const neighbourhoodClasses = ["neighbourhood", "suburb", "quarter"];
    const neighbourhood = cloneLayer(labelOther, "label_neighbourhood", {
      minzoom: 14.8,
      filter: ["match", ["get", "class"], neighbourhoodClasses, true, false],
    });
    labelOther.filter = ["all", labelOther.filter,
      ["match", ["get", "class"], neighbourhoodClasses, false, true]];
    out.layers.splice(out.layers.indexOf(labelOther) + 1, 0, neighbourhood);
  }

  for (const layer of out.layers) {
    const id = layer.id || "";
    // Japanese labels first. OpenFreeMap serves Noto Sans Regular / Bold /
    // Italic glyphs (verified incl. Japanese ranges); the reference uses a
    // clean gothic, so drop the italic faces for place/POI/water labels.
    const textField = layer.layout?.["text-field"];
    if (textField && JSON.stringify(textField).includes('"name"') && !id.includes("shield")) {
      layer.layout["text-field"] = ["coalesce", ["get", "name:ja"], ["get", "name"], ["get", "name_en"]];
    }
    if (id.startsWith("highway-name")) {
      const routeIs = (network) => ["any",
        ...[1, 2, 3].map((n) => ["==", ["get", `route_${n}_network`], network])];
      const englishRouteName = ["any",
        ["in", "Rte", ["coalesce", ["get", "name"], ""]],
        ["in", "Route", ["coalesce", ["get", "name"], ""]]];
      layer.layout["text-field"] = ["case",
        ["all", ["has", "name:ja"], ["!=", ["get", "name:ja"], ""]], ["get", "name:ja"],
        ["all", routeIs("JP:national"), ["has", "ref"], englishRouteName],
          ["concat", "国道", ["to-string", ["get", "ref"]], "号"],
        ["all", routeIs("JP:prefectural"), ["has", "ref"], englishRouteName],
          ["concat", "県道", ["to-string", ["get", "ref"]], "号"],
        ["coalesce", ["get", "name"], ["get", "name_en"]]];
    }
    if (layer.type === "symbol" && textField) {
      const bold = id.includes("shield") || id === "label_city_capital" || id.startsWith("label_country");
      setLayout(layer, "text-font", [bold ? "Noto Sans Bold" : "Noto Sans Regular"]);
      delete layer.layout["text-transform"];
      if (layer.layout["text-letter-spacing"] !== undefined) {
        setLayout(layer, "text-letter-spacing", id.includes("water") ? 0.08 : 0.01);
      }
    }
    // NOTE: guard every paint property by layer type. Setting e.g.
    // line-color on the symbol layer "waterway_line_label" makes MapLibre
    // reject the whole style and the map renders blank.
    if (id === "background" && layer.type === "background") {
      setPaint(layer, "background-color", pale ? "#f7f7f4" : "#f4f4f1");
    } else if (id === "water" && layer.type === "fill") {
      setPaint(layer, "fill-color", pale ? "#b7e2f5" : "#9fd8f2");
    } else if (id.startsWith("waterway") && layer.type === "line") {
      setPaint(layer, "line-color", "#7fc7e8");
      setLayout(layer, "line-cap", "round");
      setLayout(layer, "line-join", "round");
    } else if ((id === "park" || id.includes("wood")) && layer.type === "fill") {
      // Mountains / forest / parks: pale mint green like the reference.
      setPaint(layer, "fill-color", "#c9f2d8");
      setPaint(layer, "fill-opacity", 1);
      setPaint(layer, "fill-outline-color", "#b9e8cb");
    } else if (id === "park_outline" && layer.type === "line") {
      setPaint(layer, "line-color", "#a8dfbc");
      setLayout(layer, "line-cap", "round");
      setLayout(layer, "line-join", "round");
    } else if ((id.includes("grass") || id.includes("cemetery") || id.includes("wetland")) && layer.type === "fill") {
      setPaint(layer, "fill-color", "#dcf6df");
      setPaint(layer, "fill-opacity", 0.95);
    } else if ((id.includes("pitch") || id.includes("landuse_track")) && layer.type === "fill") {
      setPaint(layer, "fill-color", "#c9f2d8");
    } else if (id.includes("sand") && layer.type === "fill") {
      setPaint(layer, "fill-color", "#f7efcf");
    } else if (id.includes("residential") && layer.type === "fill") {
      setPaint(layer, "fill-color", "#f1f1ee");
    } else if (id.includes("hospital") && layer.type === "fill") {
      setPaint(layer, "fill-color", "#fdeef2");
    } else if (id.includes("school") && layer.type === "fill") {
      setPaint(layer, "fill-color", "#f7f3d9");
    } else if (id.startsWith("aeroway") && layer.type === "fill") {
      setPaint(layer, "fill-color", "#eef0ee");
    } else if (id === "road_area_pattern" && layer.type === "fill") {
      setPaint(layer, "fill-color", "#ffffff");
    } else if (id.startsWith("building")) {
      // Buildings turn into speckles at low zoom: hide them until the map
      // is zoomed well in, then fade in a flat, outline-free pale fill as
      // a landmark cue only.
      if (layer.type === "fill") {
        delayLayer(layer, 15.5);
        setPaint(layer, "fill-color", "#e9eae7");
        if (layer.paint) delete layer.paint["fill-outline-color"];
        setPaint(layer, "fill-opacity", fadeIn(15.5, 0, 0.55, 1));
      } else if (layer.type === "fill-extrusion") {
        delayLayer(layer, 16.5);
        setPaint(layer, "fill-extrusion-color", "#e6e8e5");
        setPaint(layer, "fill-extrusion-opacity", fadeIn(16.5, 0, 0.3, 0.5));
      }
    } else if (id.startsWith("boundary") && layer.type === "line") {
      setPaint(layer, "line-color", "#b6c4ce");
      setLayout(layer, "line-cap", "round");
      setLayout(layer, "line-join", "round");
    } else if (layer.type === "line" &&
        (id.includes("road_") || id.includes("bridge_") || id.includes("tunnel_") ||
         id.startsWith("highway_") || id.startsWith("railway") ||
         id.startsWith("aeroway"))) {
      // Round caps/joins everywhere, and hold the fine road classes back
      // until higher zooms: at low zoom their dense white lines + casings
      // are what made the map look rough and speckled. Widths grow by
      // smooth zoom interpolation, and casings stay thin/pale while
      // zoomed out (roughly Google Maps density).
      setLayout(layer, "line-cap", "round");
      setLayout(layer, "line-join", "round");
      const casing = id.includes("casing");
      const subtle = id.includes("subtle");
      let color = null;
      let minzoom = null;
      let dash = null;
      let widths = null; // [casing stops, fill stops]
      let casingOpacity = null;
      let fillOpacity = null;
      if (id.includes("rail")) {
        // Railways must read as railways at a glance, not as wide pale
        // roads: dark line with a white dashed centre (sleeper ticks).
        // This branch must come first — ids like road_major_rail also
        // contain "major" and would otherwise get trunk-road widths.
        const ticks = id.includes("hatching") || id.includes("dash");
        const tunnelRail = id.includes("tunnel");
        color = ticks ? "#ffffff" : tunnelRail ? "#78909c" : "#37474f";
        minzoom = id.includes("transit") || id.includes("service") ? 13 : 10.5;
        widths = ticks
          ? [[[10.5, 0.7], [12, 1], [14, 1.5], [16, 2.2], [18, 3.2], [19, 4.2]],
             [[10.5, 0.7], [12, 1], [14, 1.5], [16, 2.2], [18, 3.2], [19, 4.2]]]
          : [[[10.5, 1.2], [12, 1.7], [14, 2.5], [16, 3.6], [18, 5.2], [19, 6.8]],
             [[10.5, 1.2], [12, 1.7], [14, 2.5], [16, 3.6], [18, 5.2], [19, 6.8]]];
        dash = ticks ? [1.6, 1.6] : tunnelRail ? [2.5, 2] : null;
        fillOpacity = ticks ? 0.95 : 0.92;
      } else if (id.includes("path") || id.includes("pedestrian")) {
        color = casing ? "#d7e0e6" : "#c8d3da";
        minzoom = 14.5;
        widths = [[[14.5, 1.3], [15, 1.7], [16, 2.5], [17, 3.8], [18, 5.1], [19, 6.9]],
                  [[14.5, 0.7], [15, 1], [16, 1.7], [17, 2.8], [18, 3.8], [19, 5.1]]];
        casingOpacity = fadeIn(14.5, 0.25, 0.5);
        fillOpacity = 0.8;
      } else if (id.includes("service") || id.includes("track")) {
        color = casing ? "#d3dde4" : "#ffffff";
        minzoom = 14.5;
        widths = [[[14.5, 1.2], [15, 1.8], [16, 3], [17, 5], [18, 6.8], [19, 9.2]],
                  [[14.5, 0.7], [15, 1.1], [16, 2.2], [17, 4], [18, 5.4], [19, 7.3]]];
        casingOpacity = fadeIn(14.5, 0.3, 0.55);
        fillOpacity = fadeIn(14.5, 0.75, 1);
      } else if (id.includes("minor") || id.includes("street")) {
        color = casing ? "#c7d2da" : "#ffffff";
        minzoom = 13.5;
        widths = [[[13.5, 1.4], [14, 2.4], [15, 3.8], [16, 6], [17, 9], [18, 12.2], [19, 16.5]],
                  [[13.5, 0.8], [14, 1.5], [15, 2.8], [16, 4.8], [17, 7.5], [18, 10.1], [19, 13.7]]];
        casingOpacity = fadeIn(13.5, 0, 0.65, 1.2);
        fillOpacity = fadeIn(13.5, 0.55, 1, 1);
      } else if (id.includes("link")) {
        color = casing ? "#a7bccb" : "#dbe7f0";
        minzoom = 12.5;
        widths = [[[12.5, 1.6], [13, 2.2], [14, 3.2], [15, 4.6], [16, 7], [17, 10], [18, 13.5], [19, 18.2]],
                  [[12.5, 0.8], [13, 1.3], [14, 2.2], [15, 3.5], [16, 5.7], [17, 8.5], [18, 11.5], [19, 15.5]]];
        casingOpacity = fadeIn(12.5, 0.45, 0.75, 1.5);
      } else if (id.includes("secondary") || id.includes("tertiary")) {
        color = casing ? "#a7bccb" : "#c9d8e3";
        widths = [[[9, 1.6], [11, 2.2], [13, 3.2], [14, 4.4], [15, 6.2], [16, 8.8], [17, 12.5], [18, 16.9], [19, 22.8]],
                  [[9, 0.9], [11, 1.4], [13, 2.3], [14, 3.3], [15, 4.9], [16, 7.3], [17, 10.8], [18, 14.6], [19, 19.7]]];
        casingOpacity = zoomStops([[9, 0.5], [14, 0.85]]);
      } else if (id.includes("motorway")) {
        color = casing ? "#87a3ba" : "#a9c0d4";
        widths = [[[6, 1.2], [8, 1.9], [10, 2.8], [12, 4.3], [14, 6.8], [15, 9.2], [16, 12.5], [17, 16.5], [18, 22.3], [19, 30.1]],
                  [[6, 0.7], [8, 1.2], [10, 2], [12, 3.3], [14, 5.4], [15, 7.6], [16, 10.7], [17, 14.5], [18, 19.6], [19, 26.4]]];
        casingOpacity = zoomStops([[6, 0.6], [14, 0.9]]);
      } else if (id.includes("trunk") || id.includes("primary") || id.includes("major")) {
        color = casing ? "#8fa6ba" : subtle ? "#cbd9e4" : "#aec2d3";
        widths = [[[8, 1.7], [10, 2.5], [12, 3.9], [14, 6.2], [15, 8.4], [16, 11.5], [17, 15.5], [18, 20.9], [19, 28.3]],
                  [[8, 1], [10, 1.7], [12, 2.9], [14, 4.8], [15, 6.8], [16, 9.7], [17, 13.5], [18, 18.2], [19, 24.6]]];
        casingOpacity = zoomStops([[8, 0.6], [14, 0.9]]);
      } else if (id.includes("pier")) {
        color = "#d3dde4";
        minzoom = 15;
      } else if (id.startsWith("aeroway")) {
        color = "#e3e7e4";
        minzoom = 12;
        fillOpacity = 0.8;
      }
      if (color) setPaint(layer, "line-color", pale && !casing && color !== "#ffffff" && !id.includes("rail") ? "#d3e0ea" : color);
      if (minzoom !== null) { delayLayer(layer, minzoom); if (id.includes("rail")) layer.minzoom = minzoom; }
      if (widths) setPaint(layer, "line-width", zoomStops(widths[casing || subtle ? 0 : 1]));
      if (dash) setPaint(layer, "line-dasharray", dash);
      else if (id.includes("rail") && layer.paint) delete layer.paint["line-dasharray"];
      const opacity = subtle ? 0.3 : casing ? casingOpacity : fillOpacity;
      if (opacity !== null && opacity !== undefined) setPaint(layer, "line-opacity", opacity);
    } else if (layer.type === "symbol") {
      if (id.includes("shield")) {
        // Colours/spacing already set when the shield layers were built.
      } else if (id.startsWith("highway-name") || id === "railway-name") {
        const major = id === "highway-name-major" || id === "railway-name";
        layer.minzoom = id === "highway-name-major" ? 11.5
          : id === "railway-name" ? 11.5
          : id === "highway-name-minor" ? 14.5 : 15.5;
        setLayout(layer, "symbol-placement", "line");
        setLayout(layer, "symbol-spacing", major ? 340 : 280);
        setLayout(layer, "text-rotation-alignment", "map");
        setLayout(layer, "text-size",
          ["interpolate", ["linear"], ["zoom"], 11, 11, 14, 12.5, 16, 13.5, 19, 14.5]);
        setLayout(layer, "text-padding", 2);
        setPaint(layer, "text-color", id === "railway-name" ? "#546e7a" : "#5b6b76");
        setPaint(layer, "text-halo-color", "#ffffff");
        setPaint(layer, "text-halo-width", 1.6);
        setPaint(layer, "text-halo-blur", 0.5);
      } else if (id.includes("water")) {
        setPaint(layer, "text-color", "#5b9bc4");
        setPaint(layer, "text-halo-color", "rgba(255,255,255,.85)");
        setPaint(layer, "text-halo-width", 1.4);
      } else if (id.startsWith("poi")) {
        if (id === "poi_r1") layer.minzoom = 14;
        if (id === "poi_r7") layer.minzoom = 15;
        if (id === "poi_r20") layer.minzoom = 16.5;
        setLayout(layer, "text-size", 12.5);
        setPaint(layer, "text-color", id === "poi_transit" ? "#46657a" : "#5f6b73");
        setPaint(layer, "text-halo-color", "#ffffff");
        setPaint(layer, "text-halo-width", 1.5);
        setPaint(layer, "text-halo-blur", 0.5);
      } else if (id.startsWith("label_") || id === "airport") {
        if (id === "label_neighbourhood") {
          // 町名・丁目: only once zoomed in, with wide collision padding
          // so they stay sparse instead of speckling the map.
          layer.minzoom = 14.8;
          setLayout(layer, "text-size", zoomStops([[14.8, 10.5], [16, 11.5], [17, 12], [19, 12.5]]));
          setLayout(layer, "text-padding", 10);
        } else if (id === "label_other") {
          layer.minzoom = Math.max(layer.minzoom || 0, 11.5);
          setLayout(layer, "text-padding", 6);
        } else if (id === "label_village") {
          setLayout(layer, "text-padding", 6);
        }
        setPaint(layer, "text-color",
          id.startsWith("label_city") || id.startsWith("label_town") ? "#455a64" : "#546e7a");
        setPaint(layer, "text-halo-color", "rgba(255,255,255,.95)");
        setPaint(layer, "text-halo-width", 1.6);
        setPaint(layer, "text-halo-blur", 0.5);
      } else if (!id.includes("arrow")) {
        setPaint(layer, "text-color", "#5f6b73");
        setPaint(layer, "text-halo-color", "rgba(255,255,255,.92)");
        setPaint(layer, "text-halo-width", 1.4);
      }
    }
  }
  // Safety net: never leave a stock (white/grey sprite) shield layer or a
  // building outline behind, whatever the upstream style contains.
  out.layers = out.layers.filter((layer) =>
    !(layer.id.includes("shield") && !layer.id.startsWith("jp-shield")));
  for (const layer of out.layers) {
    if ((layer.id.startsWith("building") || layer["source-layer"] === "building") && layer.paint) {
      delete layer.paint["fill-outline-color"];
    }
  }
  return out;
}

// Locally drawn road-shield plates (blue hexagon / blue rounded / green
// rounded, each with a white edge), registered on demand when MapLibre
// asks for a jp-*-shield-N image that is not in the sprite.
function drawShieldImage(kind, refLength) {
  const scale = 2;
  const width = [22, 28, 34, 40, 46, 52][Math.min(Math.max(refLength, 1), 6) - 1];
  const height = 24;
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  const plate = (inset, fill) => {
    ctx.beginPath();
    if (kind === "pref") {
      const x = inset, y = inset, w = width - inset * 2, h = height - inset * 2, cut = 7;
      ctx.moveTo(x + cut, y);
      ctx.lineTo(x + w - cut, y);
      ctx.lineTo(x + w, y + h / 2);
      ctx.lineTo(x + w - cut, y + h);
      ctx.lineTo(x + cut, y + h);
      ctx.lineTo(x, y + h / 2);
      ctx.closePath();
    } else {
      ctx.roundRect(inset, inset, width - inset * 2, height - inset * 2, 5);
    }
    ctx.fillStyle = fill;
    ctx.fill();
  };
  plate(0, "#ffffff");
  plate(1.6, kind === "expressway" ? "#0a7d3b" : "#1e63b6");
  return { width: canvas.width, height: canvas.height, data: ctx.getImageData(0, 0, canvas.width, canvas.height).data };
}
async function loadMapStyle(name) {
  if (mapStyleCache.has(name)) return mapStyleCache.get(name);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(MAP_STYLE_URLS[name], { signal: controller.signal });
    if (!res.ok) throw new Error(`map style ${res.status}`);
    const style = modernizeMapStyle(await res.json(), name === "pale");
    mapStyleCache.set(name, style);
    return style;
  } finally {
    clearTimeout(timer);
  }
}

// Basemap watchdog: never leave a blank map. If the vector map does not
// finish loading (style error, WebGL failure, tiles never arrive) within
// MAP_LOAD_TIMEOUT_MS, swap in OSM Japan raster tiles and tell the user.
// The layer button cycles 標準ベクター -> 淡色ベクター -> ラスタ -> 標準…
const MAP_LOAD_TIMEOUT_MS = 7000;
let baseKind = null; // "vector" | "raster"
let baseGeneration = 0; // invalidates watchdogs of replaced layers

function setMapStatus(text) {
  const el = $("map-status");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}

function removeBaseLayer() {
  if (baseLayer) { map.removeLayer(baseLayer); baseLayer = null; }
  baseKind = null;
}

function createRasterBaseLayer() {
  return L.tileLayer("https://tile.openstreetmap.jp/styles/osm-bright-ja/{z}/{x}/{y}.png", {
    maxZoom: 19,
    maxNativeZoom: 18, // z19 reuses enlarged z18 tiles (no extra data)
    detectRetina: false, // retina tiles double data use; keep off
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
}

function createVectorBaseLayer(style) {
  return L.maplibreGL({
    style,
    // Render at up to 2x device pixels: vector tiles are fetched once
    // either way, so this costs no extra mobile data, and lines/labels
    // stop looking rough on retina iPhones. Capped at 2 (not the full
    // devicePixelRatio of 3) to bound GPU/battery use while navigating.
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    attributionControl: false,
  });
}

function attachShieldImages(glMap) {
  // Supply the locally drawn shield plates when the style asks for them.
  glMap.on("styleimagemissing", (e) => {
    const match = /^jp-(pref|national|expressway)-shield-(\d+)$/.exec(e.id || "");
    if (!match || glMap.hasImage(e.id)) return;
    glMap.addImage(e.id, drawShieldImage(match[1], Number(match[2])), { pixelRatio: 2 });
  });
}

function addRasterFallback(reason) {
  baseGeneration++;
  removeBaseLayer();
  baseLayer = createRasterBaseLayer().addTo(map);
  baseKind = "raster";
  $("layer-btn")?.setAttribute("aria-pressed", "false");
  setMapStatus("ラスタ地図で表示中（レイヤーボタンで切替）");
  if (reason) toast(reason);
}

// Resolves true once the GL map has rendered (idle), false on error/timeout.
function watchGlMap(glMap, isCurrent = () => true) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (!done) { done = true; clearTimeout(timer); resolve(ok); } };
    const timer = setTimeout(() => finish(false), MAP_LOAD_TIMEOUT_MS);
    glMap.once("idle", () => finish(true));
    glMap.on("error", (e) => {
      console.warn("basemap", e?.error?.message || e);
      // Errors before the first render (invalid style, source failure)
      // mean a blank map: fail fast. Later tile hiccups are tolerated.
      if (!glMap.loaded()) finish(false);
    });
    // A replaced layer must not resolve the new layer's watchdog.
    const stale = setInterval(() => {
      if (!isCurrent()) { clearInterval(stale); finish(true); }
      if (done) clearInterval(stale);
    }, 500);
  });
}

async function addVectorBaseMap(name = mapStyleName) {
  if (!L.maplibreGL || !window.maplibregl) throw new Error("MapLibre unavailable");
  const style = await loadMapStyle(name);
  const generation = ++baseGeneration;
  removeBaseLayer();
  baseLayer = createVectorBaseLayer(style).addTo(map);
  baseKind = "vector";
  mapStyleName = name;
  const glMap = baseLayer.getMaplibreMap?.();
  if (!glMap) throw new Error("MapLibre map unavailable");
  attachShieldImages(glMap);
  const ok = await watchGlMap(glMap, () => generation === baseGeneration);
  if (generation !== baseGeneration) return; // superseded while loading
  if (!ok) {
    addRasterFallback("地図を読み込めなかったため、ラスタ地図に切り替えました");
    return;
  }
  setMapStatus("");
  $("layer-btn")?.setAttribute("aria-pressed", String(name === "pale"));
}

addVectorBaseMap().catch((err) => {
  console.warn("Vector basemap unavailable; using raster fallback", err);
  addRasterFallback("地図を読み込めなかったため、ラスタ地図に切り替えました");
});

$("layer-btn").addEventListener("click", async () => {
  const btn = $("layer-btn");
  btn.disabled = true;
  try {
    if (baseKind === "vector" && mapStyleName === "standard") {
      await addVectorBaseMap("pale");
      if (baseKind === "vector") toast("淡色地図にしました");
    } else if (baseKind === "vector") {
      addRasterFallback();
      toast("ラスタ地図にしました");
    } else {
      await addVectorBaseMap("standard");
      if (baseKind === "vector") toast("標準地図にしました");
    }
  } catch {
    addRasterFallback("地図を読み込めなかったため、ラスタ地図に切り替えました");
  } finally {
    btn.disabled = false;
    refreshRideDetailBaseMap();
    if (typeof updateAttributionOverlay === "function") updateAttributionOverlay();
  }
});

const routeCasing = L.polyline([], { color: "#ffffff", weight: 9, opacity: 0.95 }).addTo(map);
const routeLine = L.polyline([], { color: "#1565c0", weight: 5, opacity: 0.95 }).addTo(map);
const trackCasing = L.polyline([], { color: "#ffffff", weight: 8, opacity: 0.9 }).addTo(map);
// Recorded track is orange so it stays distinct from the blue planned route.
const trackLine = L.polyline([], { color: "#ef6c00", weight: 5, opacity: 0.95 }).addTo(map);
const shieldLayer = L.layerGroup().addTo(map);
const manualPreview = L.polyline([], {
  color: "#ef6c00", weight: 4, opacity: 0.85, dashArray: "2 8", lineCap: "round",
}).addTo(map);
const waypointLayer = L.layerGroup().addTo(map);
const poiLayer = L.layerGroup().addTo(map);
const checkLayer = L.layerGroup().addTo(map);
const accessLayer = L.layerGroup().addTo(map);
let currentMarker = null;

function drawRouteLine() {
  const latlngs = state.geometry.map((p) => [p.lat, p.lon]);
  routeCasing.setLatLngs(latlngs);
  routeLine.setLatLngs(latlngs);
  renderRoadShields();
}

// 国道・県道の番号標識をルート上のところどころに表示する。
// 番号はOSRMのstep.ref由来なので追加通信なし。国道=青い角丸標識、
// 県道=青い六角形標識、高速=E番号の緑標識（いずれも白縁・白数字）。
function renderRoadShields() {
  shieldLayer.clearLayers();
  for (const sh of roadShields(state.steps, state.geometry)) {
    const title = sh.kind === "national" ? `国道${sh.label}号`
      : sh.kind === "expressway" ? sh.label : `県道${sh.label}号`;
    L.marker([sh.lat, sh.lon], {
      interactive: true,
      keyboard: false,
      icon: L.divIcon({
        className: "",
        html: `<div class="road-shield ${sh.kind}" title="${esc(title)}${sh.name ? " " + esc(sh.name) : ""}">${esc(sh.label)}</div>`,
        iconSize: [34, 22], iconAnchor: [17, 11],
      }),
    }).addTo(shieldLayer).bindPopup(`<strong>${esc(title)}</strong>${sh.name ? `<br>${esc(sh.name)}` : ""}`);
  }
}

// ---- Insert-a-pin mode + overwrite editing state ----
function insertPositionLabel(index) {
  const at = clampInsertIndex(index, state.waypoints.length);
  if (state.waypoints.length === 0) return "先頭";
  if (at === 0) return "先頭（1の前）";
  if (at >= state.waypoints.length) return `最後（${state.waypoints.length}の後）`;
  return `${at}と${at + 1}の間`;
}

function renderInsertMode() {
  const active = state.insertAtIndex !== null;
  document.body.classList.toggle("insert-mode", active);
  $("insert-mode-banner").classList.toggle("hidden", !active);
  if (active) {
    $("insert-mode-text").textContent =
      `挿入モード：${insertPositionLabel(state.insertAtIndex)}に追加します。地図タップ・検索・現在地で置いてください`;
  }
  $("add-current").textContent = active ? "現在地をここへ挿入" : "現在地を追加";
  // Refresh the hint lines without recursing through setMode/renderWaypoints.
  const hint = active
    ? `挿入モード：${insertPositionLabel(state.insertAtIndex)}に追加します（キャンセルは上のボタン）`
    : state.mode === "waypoint"
      ? "道をクリック／タップして経由地を追加（国道も選べます。歩道は右クリック・長押しで手動ピン）"
      : state.mode === "manual"
        ? "手動ピン：タップした場所にそのまま置かれます（歩道の上をタップしてなぞってください）"
        : "地図をタップして歩道チェック地点を追加";
  $("map-hint").textContent = hint;
  $("fs-hint").textContent = hint;
}

function startInsertMode(index) {
  if (state.mode === "check") setMode("waypoint");
  state.insertAtIndex = clampInsertIndex(index, state.waypoints.length);
  renderInsertMode();
  renderWaypoints();
  toast(`挿入モード：${insertPositionLabel(state.insertAtIndex)}に追加します。地図をタップするか、場所検索・現在地を使ってください`, 4500);
  $("map-wrap").scrollIntoView({ behavior: "smooth", block: "start" });
}

function cancelInsertMode({ rerender = true } = {}) {
  if (state.insertAtIndex === null) return;
  state.insertAtIndex = null;
  renderInsertMode();
  if (rerender) renderWaypoints();
}

function renderEditingRoute() {
  const editing = !!state.editingRouteId;
  const banner = $("editing-route-banner");
  banner.classList.toggle("hidden", !editing);
  if (editing) {
    banner.textContent = `編集中：「${state.editingRouteName}」を開いています。保存するとこのルートへ上書きできます（別名で保存も選べます）`;
  }
  const note = $("editing-route-note");
  note.classList.toggle("hidden", !editing);
  if (editing) {
    note.textContent = `「上書き保存」は元の「${state.editingRouteName}」を置き換えます。名前を変えて上書きすると名前も変わります。元のルートを残したいときは「別名で保存」を使ってください。`;
  }
  $("save-route-open-btn").textContent = editing ? "上書き保存" : "名前を付けて保存";
  $("save-route-as-open-btn").classList.toggle("hidden", !editing);
  $("save-route-btn").textContent = editing ? "上書き保存" : "保存";
  $("save-route-as-btn").classList.toggle("hidden", !editing);
}

function setEditingRoute(id, name) {
  state.editingRouteId = id || null;
  state.editingRouteName = id ? (name || "") : "";
  renderEditingRoute();
}

function renderWaypoints() {
  waypointLayer.clearLayers();
  // Dashed preview of the hand-traced (manual) stretches, so tracing a
  // sidewalk is visible before pressing ルート計算.
  const previewRuns = [];
  for (let i = 1; i < state.waypoints.length; i++) {
    if (state.waypoints[i].manual || state.waypoints[i - 1].manual) {
      previewRuns.push([[state.waypoints[i - 1].lat, state.waypoints[i - 1].lon],
        [state.waypoints[i].lat, state.waypoints[i].lon]]);
    }
  }
  manualPreview.setLatLngs(previewRuns);
  state.waypoints.forEach((wp, i) => {
    const cls = wp.manual ? "gpin manual"
      : i === 0 ? "gpin start" : i === state.waypoints.length - 1 && i > 0 ? "gpin goal" : "gpin";
    const marker = L.marker([wp.lat, wp.lon], {
      draggable: true,
      title: wp.manual ? "歩道・手動ピン" : "経由地",
      icon: L.divIcon({
        className: "",
        html: wp.manual
          ? `<div class="${cls}"><span>${i + 1}</span></div>`
          : `<div class="${cls}"><svg viewBox="0 0 24 32" width="30" height="40" aria-hidden="true"><path d="M12 0C5.9 0 1 4.9 1 11c0 7.6 9.4 19.4 9.8 19.9a1.6 1.6 0 0 0 2.4 0C13.6 30.4 23 18.6 23 11 23 4.9 18.1 0 12 0z"/></svg><span>${i + 1}</span></div>`,
        iconSize: wp.manual ? [28, 28] : [30, 40],
        iconAnchor: wp.manual ? [14, 14] : [15, 38],
      }),
    }).addTo(waypointLayer);
    marker.on("dragstart", () => snapshot());
    marker.on("dragend", async () => {
      const ll = marker.getLatLng();
      if (wp.manual) {
        // Hand-traced pins stay exactly where they are dropped.
        if (!inTargetBbox({ lat: ll.lat, lon: ll.lng })) {
          toast("対象範囲は岐阜県・愛知県です。その地点は追加できません");
          renderWaypoints();
          return;
        }
        state.waypoints[i] = { ...state.waypoints[i], lat: ll.lat, lon: ll.lng };
        invalidateRoute();
        renderWaypoints();
        return;
      }
      const snapped = await snapPoint({ lat: ll.lat, lon: ll.lng }, snapThresholdM(map.getZoom()), { askChoice: true });
      if (!snapped) { renderWaypoints(); return; } // revert to previous spot
      state.waypoints[i] = { ...state.waypoints[i], lat: snapped.lat, lon: snapped.lon,
        roadName: snapped.name || "", roadProfile: snapped.profile || "bike" };
      invalidateRoute();
      renderWaypoints();
      warnSnapOffset(snapped.distance);
    });
  });

  const list = $("waypoint-list");
  // Accordion list: closed rows show the number only (plus a small +
  // insert button between rows), so a long route stays scannable on a
  // phone. Tapping a number opens just that waypoint's detail/actions.
  if (state.openWaypointIndex !== null &&
      (state.openWaypointIndex < 0 || state.openWaypointIndex >= state.waypoints.length)) {
    state.openWaypointIndex = null;
  }
  const insertRow = (at) => {
    const active = state.insertAtIndex === at;
    return `<li class="insert-row"><button class="insert-here-btn${active ? " active" : ""}" data-insert-at="${at}" aria-pressed="${active}" aria-label="${esc(insertPositionLabel(at))}にピンを追加" title="${esc(insertPositionLabel(at))}に追加">${active ? `挿入モード中：${insertPositionLabel(at)}に追加（もう一度押すとキャンセル）` : "＋"}</button></li>`;
  };
  list.innerHTML = state.waypoints.length
    ? insertRow(0) + state.waypoints.map((wp, i) => {
      const open = state.openWaypointIndex === i;
      return `
      <li class="waypoint-item${open ? " open" : ""}">
        <button class="waypoint-number-btn" data-toggle-wp="${i}" aria-expanded="${open}" aria-label="経由地${i + 1}の詳細を${open ? "閉じる" : "開く"}">
          <span class="waypoint-number${wp.manual ? " manual" : ""}">${i + 1}</span>
          <span class="waypoint-chevron" aria-hidden="true">${open ? "▾" : "▸"}</span>
        </button>
        ${open ? `<div class="waypoint-detail">
          <div class="card-main"><strong>${esc(wp.name || "地図上の地点")}</strong>${wp.manual ? ' <span class="manual-badge">手動</span>' : ""}${!wp.manual && wp.roadName && wp.roadName !== wp.name ? ` <span class="road-badge">${esc(wp.roadName)}</span>` : ""}
            <span class="sub">${wp.lat.toFixed(5)}, ${wp.lon.toFixed(5)}</span></div>
          <div class="card-actions">
            <button class="btn small-btn ${wp.manual ? "manual-toggle-btn is-manual" : "manual-toggle-btn"}" data-toggle-manual-wp="${i}">${wp.manual ? "通常に戻す" : "手動に変える"}</button>
            <button class="btn small-btn" data-focus-wp="${i}">地図</button>
            <a class="btn small-btn" target="_blank" rel="noopener" href="${streetViewUrl(wp)}">ストリートビュー</a>
            <button class="btn small-btn danger" data-delete-wp="${i}">削除</button>
          </div>
        </div>` : ""}
      </li>${insertRow(i + 1)}`;
    }).join("")
    : `<li>まだ経由地がありません。地図をタップするか、場所を検索してください。</li>`;
  list.querySelectorAll("[data-toggle-wp]").forEach((b) => b.addEventListener("click", () => {
    const index = Number(b.dataset.toggleWp);
    state.openWaypointIndex = state.openWaypointIndex === index ? null : index;
    renderWaypoints();
  }));
  list.querySelectorAll("[data-insert-at]").forEach((b) => b.addEventListener("click", () => {
    const at = Number(b.dataset.insertAt);
    if (state.insertAtIndex === at) {
      cancelInsertMode();
      toast("挿入モードをキャンセルしました");
    } else {
      startInsertMode(at);
    }
  }));
  list.querySelectorAll("[data-delete-wp]").forEach((b) => b.addEventListener("click", () => {
    snapshot();
    const index = Number(b.dataset.deleteWp);
    state.waypoints.splice(index, 1);
    if (state.openWaypointIndex === index) state.openWaypointIndex = null;
    else if (state.openWaypointIndex !== null && index < state.openWaypointIndex) state.openWaypointIndex -= 1;
    // Keep an armed insert target pointing at the same gap.
    if (state.insertAtIndex !== null && index < state.insertAtIndex) state.insertAtIndex -= 1;
    if (state.insertAtIndex !== null) {
      state.insertAtIndex = clampInsertIndex(state.insertAtIndex, state.waypoints.length);
      renderInsertMode();
    }
    invalidateRoute();
    renderWaypoints();
  }));
  list.querySelectorAll("[data-toggle-manual-wp]").forEach((b) => b.addEventListener("click", () => {
    toggleWaypointManual(Number(b.dataset.toggleManualWp));
  }));
  list.querySelectorAll("[data-focus-wp]").forEach((b) => b.addEventListener("click", () => {
    const wp = state.waypoints[Number(b.dataset.focusWp)];
    map.setView([wp.lat, wp.lon], Math.max(map.getZoom(), 15));
  }));
}

// Normal pins must land on a rideable road: snap via OSRM nearest, refuse
// when the tapped point is too far from any road (with extra allowance on
// wide arterial roads, whose sidewalks sit far from the centreline).
// Sidewalks themselves are traced with manual pins instead (no snap).
// Ignore rapid repeat taps while a snap request is in flight.
let snapInFlight = false;

// "Which road?" picker: shown when two distinct roads are close to the
// tap (e.g. 国道248号 and the side street beside it). Mouse- and
// touch-friendly buttons; cancel leaves no pin.
function chooseSnapCandidate(candidates, point) {
  return new Promise((resolve) => {
    const modal = $("snap-modal");
    const list = $("snap-candidate-list");
    list.innerHTML = candidates.slice(0, 3).map((c, i) => {
      const direction = point && c.distance >= 3
        ? `${compassLabel(bearing(point, c))}側・`
        : "";
      return `
      <button class="btn snap-candidate" data-snap-choice="${i}">
        <span class="grow"><strong>${esc(c.name || "名前のない道")}</strong>
        <span class="sub">${direction}タップ位置から約${Math.round(c.distance)}m${c.profile === "car" ? "・国道などの幹線道路" : ""}${c.name && candidates.filter((o) => o.name === c.name).length > 1 ? "・反対車線の可能性（進行方向側を選んでね）" : ""}</span></span>
      </button>`;
    }).join("");
    const done = (value) => {
      modal.classList.add("hidden");
      list.querySelectorAll("[data-snap-choice]").forEach((b) => b.removeEventListener("click", onPick));
      $("snap-modal-cancel").removeEventListener("click", onCancel);
      modal.removeEventListener("click", onBackdrop);
      resolve(value);
    };
    const onPick = (e) => done(candidates[Number(e.currentTarget.dataset.snapChoice)]);
    const onCancel = () => done(null);
    const onBackdrop = (e) => { if (e.target === modal) done(null); };
    list.querySelectorAll("[data-snap-choice]").forEach((b) => b.addEventListener("click", onPick));
    $("snap-modal-cancel").addEventListener("click", onCancel);
    modal.addEventListener("click", onBackdrop);
    modal.classList.remove("hidden");
    list.querySelector("[data-snap-choice]")?.focus();
  });
}

async function snapPoint(point, maxSnapM, { askChoice = false } = {}) {
  if (!inTargetBbox(point)) {
    toast("対象範囲は岐阜県・愛知県です。その地点は追加できません");
    return null;
  }
  if (snapInFlight) { toast("道を確認中です。少し待ってね"); return null; }
  snapInFlight = true;
  try {
    const { candidates } = await snapCandidates(point);
    const usable = candidates.filter((c) =>
      inTargetBbox(c) && c.distance <= snapAllowanceM(maxSnapM, c.name, map.getZoom()));
    if (!usable.length) {
      const nearest = candidates[0];
      toast(`道から約${Math.round(nearest?.distance ?? 0)}m離れています。道の近くをクリック／タップするか、歩道の上を右クリック・長押し／「歩道・手動ピン」でなぞってください`, 4500);
      return null;
    }
    const refined = refineSnapCandidates(usable, map.getZoom());
    if (askChoice && refined.length > 1) {
      return await chooseSnapCandidate(refined, point);
    }
    return refined[0];
  } catch (err) {
    toast(err.message || "道を確認できませんでした");
    return null;
  } finally {
    snapInFlight = false;
    updateNetIndicator();
  }
}

function warnSnapOffset(distanceM) {
  if (distanceM >= (map.getZoom() >= 18 ? 18 : 40)) {
    toast(`近くの道へ約${Math.round(distanceM)}m寄せました。歩道に置くときは長押し／手動ピンを使ってね`, 5000);
  }
}

async function addWaypoint(point, name = "", maxSnapM = snapThresholdM(map.getZoom()), { warnOffset = false, askChoice = false } = {}) {
  const snapped = await snapPoint(point, maxSnapM, { askChoice });
  if (!snapped) return false; // insert mode stays armed so the user can retry
  snapshot();
  const insertAt = state.insertAtIndex;
  const waypoint = { lat: snapped.lat, lon: snapped.lon, name: name || snapped.name || "",
    roadName: snapped.name || "", roadProfile: snapped.profile || "bike" };
  state.waypoints = insertAt === null
    ? [...state.waypoints, waypoint]
    : insertWaypointAt(state.waypoints, insertAt, waypoint);
  state.insertAtIndex = null;
  renderInsertMode();
  invalidateRoute();
  renderWaypoints();
  if (insertAt !== null) {
    toast(`${clampInsertIndex(insertAt, state.waypoints.length - 1) + 1}番目にピンを挿入しました。「ルート計算」を押してください`, 4500);
  } else if (warnOffset) {
    warnSnapOffset(snapped.distance);
  }
  return true;
}

// Manual (歩道・手動) pins: placed exactly where tapped, no road snap, so
// a sidewalk along a wide road like 国道248号 can be traced by hand.
function addManualWaypoint(point) {
  if (!inTargetBbox(point)) {
    toast("対象範囲は岐阜県・愛知県です。その地点は追加できません");
    return false;
  }
  snapshot();
  const insertAt = state.insertAtIndex;
  const waypoint = { lat: point.lat, lon: point.lon, name: "歩道・手動ピン", manual: true };
  state.waypoints = insertAt === null
    ? [...state.waypoints, waypoint]
    : insertWaypointAt(state.waypoints, insertAt, waypoint);
  state.insertAtIndex = null;
  renderInsertMode();
  invalidateRoute();
  renderWaypoints();
  if (insertAt !== null) {
    toast(`${clampInsertIndex(insertAt, state.waypoints.length - 1) + 1}番目に手動ピンを挿入しました。「ルート計算」を押してください`, 4500);
  }
  return true;
}

// Convert an already-placed pin between normal (road-snapped) and manual
// (exact position). Converting back to normal snaps it to the nearest road;
// if no road is close enough it stays manual so the pin is never lost.
async function toggleWaypointManual(index) {
  const wp = state.waypoints[index];
  if (!wp) return;
  if (!wp.manual) {
    snapshot();
    state.waypoints[index] = { ...wp, manual: true };
    invalidateRoute();
    renderWaypoints();
    setMode("manual");
    toast("手動ピンに変えました。ドラッグでそのまま移動できます", 4200);
    return;
  }
  const snapped = await snapPoint({ lat: wp.lat, lon: wp.lon }, snapThresholdM(map.getZoom()), { askChoice: true });
  if (!snapped) return; // stays manual; snapPoint already explained why
  snapshot();
  state.waypoints[index] = {
    ...wp,
    lat: snapped.lat,
    lon: snapped.lon,
    name: wp.name === "歩道・手動ピン" ? (snapped.name || "") : wp.name,
    roadName: snapped.name || "",
    roadProfile: snapped.profile || "bike",
    manual: false,
  };
  invalidateRoute();
  renderWaypoints();
  setMode("waypoint");
  toast("通常ピンに戻しました（近くの道の上に置かれています）", 4200);
}

// Long-press on the map drops a manual pin exactly there, without needing
// to find the mode switch first (the v11 feedback: pins kept snapping to a
// side street because normal mode was still active). iPhone Safari does not
// reliably fire contextmenu for a long press, so this is a pointer timer:
// one still finger for ~550ms. Movement (pan), a second finger, or starting
// on a marker/control cancels it, and the click Leaflet fires on release is
// suppressed so a long press never also adds a normal pin.
const LONG_PRESS_MS = 550;
let pressState = null; // {pointerId, x, y, timer, indicatorTimer, fired}
let suppressMapClickUntil = 0;
let suppressMapClickPoint = null;
let lastLongPressAt = 0;

function longPressLatLng(clientX, clientY) {
  const rect = map.getContainer().getBoundingClientRect();
  return map.containerPointToLatLng(L.point(clientX - rect.left, clientY - rect.top));
}

function showLongPressIndicator(clientX, clientY) {
  const el = $("long-press-indicator");
  const wrapRect = $("map-wrap").getBoundingClientRect();
  el.style.left = `${clientX - wrapRect.left}px`;
  el.style.top = `${clientY - wrapRect.top}px`;
  el.classList.remove("hidden");
  // Restart the grow animation for each press.
  el.classList.remove("growing");
  void el.offsetWidth;
  el.classList.add("growing");
}

function hideLongPressIndicator() {
  const el = $("long-press-indicator");
  el.classList.add("hidden");
  el.classList.remove("growing");
}

function cancelLongPress() {
  if (!pressState) return;
  clearTimeout(pressState.timer);
  clearTimeout(pressState.indicatorTimer);
  pressState = null;
  hideLongPressIndicator();
}

function fireLongPress(clientX, clientY) {
  const now = Date.now();
  if (now - lastLongPressAt < 700) return; // contextmenu + timer dedupe
  lastLongPressAt = now;
  suppressMapClickUntil = now + 1000;
  hideLongPressIndicator();
  const ll = longPressLatLng(clientX, clientY);
  suppressMapClickPoint = { lat: ll.lat, lon: ll.lng };
  const wasInserting = state.insertAtIndex !== null;
  if (addManualWaypoint({ lat: ll.lat, lon: ll.lng })) {
    setMode("manual"); // keep tracing with plain taps from here
    if (!wasInserting) toast("手動ピンを置きました。このままタップで続けられます", 4200);
  }
}

const mapEl = map.getContainer();
mapEl.addEventListener("pointerdown", (e) => {
  if (nav.running) return; // no pin editing while recording/navigating
  if (e.button !== undefined && e.button !== 0) return; // primary button / touch only
  if (pressState) { cancelLongPress(); return; } // second finger: pinch, not a press
  if (e.target.closest(".leaflet-marker-icon, .leaflet-control, .leaflet-popup")) return;
  const press = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, fired: false, timer: null, indicatorTimer: null };
  pressState = press;
  press.indicatorTimer = setTimeout(() => {
    if (pressState === press) showLongPressIndicator(press.x, press.y);
  }, 180);
  press.timer = setTimeout(() => {
    if (pressState !== press) return;
    press.fired = true;
    map.dragging.disable(); // releasing/moving now must not pan the map
    fireLongPress(press.x, press.y);
  }, LONG_PRESS_MS);
});
mapEl.addEventListener("pointermove", (e) => {
  if (!pressState || e.pointerId !== pressState.pointerId || pressState.fired) return;
  if (Math.hypot(e.clientX - pressState.x, e.clientY - pressState.y) > 12) cancelLongPress();
});
for (const type of ["pointerup", "pointercancel"]) {
  mapEl.addEventListener(type, (e) => {
    if (!pressState || e.pointerId !== pressState.pointerId) return;
    const wasFired = pressState.fired;
    cancelLongPress();
    if (wasFired) {
      suppressMapClickUntil = Date.now() + 1000;
      map.dragging.enable();
    }
  });
}
map.on("movestart", () => { if (pressState && !pressState.fired) cancelLongPress(); });
// Desktop right-click / Android long-press fallback. preventDefault stops
// the browser menu; the dedupe in fireLongPress stops double pins when
// both this and the pointer timer fire for the same press.
mapEl.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  if (nav.running) return;
  if (e.target.closest(".leaflet-marker-icon, .leaflet-control, .leaflet-popup")) return;
  if (pressState) pressState.fired = true;
  fireLongPress(e.clientX, e.clientY);
});

map.on("click", async (e) => {
  if (nav.running) return; // taps while riding must not drop pins
  // The release after a long press also fires a Leaflet click at (nearly)
  // the same spot: ignore that one, but not a deliberate tap elsewhere.
  if (Date.now() < suppressMapClickUntil && suppressMapClickPoint &&
      haversine({ lat: e.latlng.lat, lon: e.latlng.lng }, suppressMapClickPoint) < 50) return;
  const point = { lat: e.latlng.lat, lon: e.latlng.lng };
  if (state.mode === "manual") {
    addManualWaypoint(point);
    return;
  }
  if (state.mode === "check") {
    if (!inTargetBbox(point)) { toast("対象範囲は岐阜県・愛知県です"); return; }
    const now = new Date().toISOString();
    const check = { id: newId("check"), ...point, status: "unknown", memo: "", createdAt: now, updatedAt: now };
    await db.put("checks", check);
    syncManager.markDirty();
    state.checks.push(check);
    renderChecks();
    toast("歩道チェック地点を追加しました");
    return;
  }
  await addWaypoint(point, "", snapThresholdM(map.getZoom()), { warnOffset: true, askChoice: true });
});

// ---------------- Tabs / modes ----------------
function activateTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
  if (name === "history") renderHistory();
  if (name === "settings") renderSettings();
  setTimeout(() => {
    map.invalidateSize();
    // A Leaflet map inside a hidden panel has no size; refresh it when
    // the history tab becomes visible again without resetting the view.
    rideDetailMap?.invalidateSize({ pan: false });
    if (rideDetailMap && baseKind &&
        (rideDetailBaseKind !== baseKind ||
          (baseKind === "vector" && rideDetailStyleName !== mapStyleName))) {
      refreshRideDetailBaseMap();
    }
  }, 50);
}
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => activateTab(tab.dataset.tab));
});

function setMode(mode) {
  state.mode = mode;
  if (mode === "check" && state.insertAtIndex !== null) {
    state.insertAtIndex = null;
    renderInsertMode();
    renderWaypoints();
  }
  $("mode-waypoint").classList.toggle("active", mode === "waypoint");
  $("mode-manual").classList.toggle("active", mode === "manual");
  $("mode-check").classList.toggle("active", mode === "check");
  document.querySelectorAll("[data-mode-btn]").forEach((b) => {
    b.classList.toggle("active", b.dataset.modeBtn === mode);
    b.setAttribute("aria-pressed", String(b.dataset.modeBtn === mode));
  });
  document.querySelectorAll("[data-chip]").forEach((b) => {
    if (["waypoint", "manual", "check"].includes(b.dataset.chip)) {
      b.classList.toggle("active", b.dataset.chip === mode);
      b.setAttribute("aria-pressed", String(b.dataset.chip === mode));
    }
  });
  for (const [id, m] of [["mode-waypoint", "waypoint"], ["mode-manual", "manual"], ["mode-check", "check"]]) {
    $(id).setAttribute("aria-pressed", String(mode === m));
  }
  document.body.classList.toggle("manual-mode", mode === "manual");
  $("manual-mode-banner").classList.toggle("hidden", mode !== "manual");
  renderInsertMode(); // also refreshes both hint lines (insert-aware)
}
$("insert-cancel-btn").addEventListener("click", () => {
  cancelInsertMode();
  toast("挿入モードをキャンセルしました");
});
$("mode-waypoint").addEventListener("click", () => setMode("waypoint"));
$("mode-manual").addEventListener("click", () => setMode("manual"));
$("mode-check").addEventListener("click", () => setMode("check"));
document.querySelectorAll("[data-mode-btn]").forEach((b) =>
  b.addEventListener("click", () => setMode(b.dataset.modeBtn)));

function doUndo() {
  const prev = state.undoStack.pop();
  if (!prev) { toast("戻せる操作がありません"); return; }
  Object.assign(state, JSON.parse(prev));
  if (state.insertAtIndex !== null) {
    state.insertAtIndex = clampInsertIndex(state.insertAtIndex, state.waypoints.length);
  }
  $("route-name").value = state.routeName || "";
  renderInsertMode();
  renderEditingRoute();
  renderWaypoints();
  drawRouteLine();
  renderRouteStats();
}
$("undo-btn").addEventListener("click", doUndo);
$("fs-undo").addEventListener("click", doUndo);

// CSS-based fullscreen map (iPhone Safari has no element Fullscreen API).
function setMapFullscreen(on) {
  state.fullscreen = on;
  document.body.classList.toggle("map-fullscreen", on);
  $("fs-overlay").classList.toggle("hidden", !on);
  setTimeout(() => map.invalidateSize(), 60);
  setTimeout(() => map.invalidateSize(), 350);
  // Heading-up rotation box is sized from the wrap; refit it too.
  setTimeout(() => { if (typeof refreshHeadingLayout === "function") refreshHeadingLayout(); }, 70);
}
$("fullscreen-btn").addEventListener("click", () => setMapFullscreen(true));
$("map-fullscreen-btn").addEventListener("click", () => setMapFullscreen(!state.fullscreen));
$("locate-btn").addEventListener("click", () => {
  if (nav.running) {
    // While riding, locate = re-centre on the rider + back to auto zoom.
    nav.manualZoom = false;
    $("nav-zoom-auto").classList.add("hidden");
    if (nav.lastRawPoint) followRider(nav.lastRawPoint, nav.speedKmh);
    return;
  }
  if (currentMarker) {
    map.setView(currentMarker.getLatLng(), Math.max(map.getZoom(), 15));
    return;
  }
  if (!navigator.geolocation) { toast("このブラウザでは位置情報が使えません"); return; }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const p = { lat: pos.coords.latitude, lon: pos.coords.longitude };
      onPosition(pos);
      map.setView([p.lat, p.lon], Math.max(map.getZoom(), 15));
    },
    () => toast("現在地を取得できませんでした。位置情報の許可を確認してください"),
    { enableHighAccuracy: true, timeout: 10000 }
  );
});
$("fs-exit").addEventListener("click", () => setMapFullscreen(false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.fullscreen) setMapFullscreen(false);
});

$("clear-btn").addEventListener("click", () => {
  snapshot();
  state.waypoints = [];
  state.insertAtIndex = null;
  state.routeName = "";
  $("route-name").value = "";
  setEditingRoute(null, "");
  renderInsertMode();
  invalidateRoute();
  renderWaypoints();
});

$("reverse-btn").addEventListener("click", () => {
  if (state.waypoints.length < 2) return;
  snapshot();
  state.waypoints.reverse();
  state.insertAtIndex = null;
  renderInsertMode();
  invalidateRoute();
  renderWaypoints();
  toast("逆向きにしました。「ルート計算」を押してください");
});

$("loop-btn").addEventListener("click", () => {
  if (state.waypoints.length < 2) { toast("経由地を2つ以上置いてください"); return; }
  const first = state.waypoints[0];
  const last = state.waypoints[state.waypoints.length - 1];
  if (haversine(first, last) < 30) { toast("すでに周回になっています"); return; }
  snapshot();
  state.waypoints.push({ ...first, name: first.name ? `${first.name}（戻る）` : "" });
  state.insertAtIndex = null;
  renderInsertMode();
  invalidateRoute();
  renderWaypoints();
});

$("add-current").addEventListener("click", () => {
  if (!navigator.geolocation) { toast("このブラウザでは位置情報が使えません"); return; }
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const p = { lat: pos.coords.latitude, lon: pos.coords.longitude };
      if (await addWaypoint(p, "現在地", 200)) map.setView([p.lat, p.lon], Math.max(map.getZoom(), 14));
    },
    () => toast("現在地を取得できませんでした。位置情報の許可を確認してください"),
    { enableHighAccuracy: true, timeout: 10000 }
  );
});

// ---------------- Search ----------------
async function doSearch() {
  const q = $("search-input").value.trim();
  if (q.length < 2) { toast("2文字以上で検索してください"); return; }
  await withBusy($("search-btn"), "検索中…", async () => {
    const { results, fromCache } = await searchPlaces(q);
    const list = $("search-results");
    list.innerHTML = results.length
      ? results.map((r, i) => `
        <li><div class="card-row">
          <span class="card-main"><strong>${esc(r.name)}</strong><span class="sub">${esc(r.displayName)}</span></span>
          <span class="card-actions"><button class="btn small-btn primary" data-add-result="${i}">${state.insertAtIndex !== null ? "ここへ挿入" : "経由地に追加"}</button></span>
        </div></li>`).join("")
      : `<li>岐阜県・愛知県の中で見つかりませんでした。別の名前で試してください。</li>`;
    list.querySelectorAll("[data-add-result]").forEach((b) => b.addEventListener("click", async () => {
      const r = results[Number(b.dataset.addResult)];
      b.disabled = true;
      try {
        if (await addWaypoint(r, r.name, 250)) { $("search-results").innerHTML = ""; map.setView([r.lat, r.lon], Math.max(map.getZoom(), 14)); }
      } finally { b.disabled = false; }
    }));
    if (fromCache) toast("保存済みの検索結果を表示しました（通信なし）");
  });
}
$("search-btn").addEventListener("click", doSearch);
$("search-input").addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });

// ---------------- Route calculation ----------------
function renderRouteStats() {
  const has = state.geometry.length > 1;
  $("route-stats").classList.toggle("hidden", !has);
  if (!has) { $("elevation-chart").classList.add("hidden"); $("elevation-note").classList.add("hidden"); return; }
  $("stat-distance").textContent = formatDistance(state.distanceM);
  state.durationS = estimateDurationS(state.distanceM, state.avgSpeedKmh);
  $("stat-duration-label").textContent = `目安時間（平均${state.avgSpeedKmh}km/h・停止時間除く）`;
  $("stat-duration").textContent = formatDuration(state.durationS * 1000);
  if (state.elevationProfile) {
    const { gain, loss, min, max } = elevationGainLoss(state.elevationProfile.map((p) => p.ele));
    $("stat-gain").textContent = `${Math.round(gain)} m`;
    $("stat-loss").textContent = `下り合計 ${Math.round(loss)} m`;
    $("stat-ele-range").textContent = min === null ? "--" : `${Math.round(min)}〜${Math.round(max)} m`;
  } else {
    $("elevation-chart").classList.add("hidden");
    $("elevation-note").classList.add("hidden");
    $("stat-gain").textContent = "未取得";
    $("stat-loss").textContent = "";
    $("stat-ele-range").textContent = "未取得";
  }
}

// Road runs go to OSRM (one request per run of normal pins); stretches
// touching a manual （歩道・手動） pin connect straight, exactly as traced.
// Parts are joined with combineRouteParts, then elevation runs in the
// same flow. Area limiting is the bbox check on every pin
// (snap/search/current/manual) plus prefecture filtering of search results.
async function doCalc() {
  if (state.waypoints.length < 2) { toast("経由地を2つ以上置いてください"); return; }
  await withBusy([$("calc-btn"), $("fs-calc")], "ルート計算中…", async (setLabel) => {
    const style = $("route-style").value;
    const segments = planRouteSegments(state.waypoints, style);
    const parts = [];
    let usedCache = false;
    let usedCarProfile = false;
    let backtrackFixed = 0;
    for (const seg of segments) {
      if (seg.kind === "road") {
        // Arterial (car-profile) runs are routed pin-to-pin so a pin on
        // the reverse carriageway can be detected per pair: the car
        // profile would drive past it, U-turn and come back, drawing a
        // route that returns on itself. Such a pair is replaced with a
        // straight (sidewalk-assumed) connection plus a warning, instead
        // of drawing a movement a bicycle cannot make. Ordinary bicycle
        // runs keep the single fast request.
        const pairs = routeProfileFor(seg.points) === "car"
          ? seg.points.slice(0, -1).map((p, i) => ({
            fromIndex: seg.fromIndex + i, toIndex: seg.fromIndex + i + 1,
            points: [p, seg.points[i + 1]],
          }))
          : [{ fromIndex: seg.fromIndex, toIndex: seg.toIndex, points: seg.points }];
        for (const pair of pairs) {
          const route = await routeWaypoints(pair.points);
          if (route.fromCache) usedCache = true;
          if (route.profile === "car") usedCarProfile = true;
          const a = pair.points[0];
          const b = pair.points[pair.points.length - 1];
          if (pair.points.length === 2 &&
              detectRouteBacktrack(route.geometry, a, b).backtrack) {
            backtrackFixed += 1;
            const geometry = [{ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }];
            parts.push({
              geometry,
              distance: pathDistance(geometry),
              steps: buildStraightSteps(state.waypoints,
                { fromIndex: pair.fromIndex, toIndex: pair.toIndex }),
            });
          } else {
            parts.push(route);
          }
        }
      } else {
        const geometry = seg.points.map((w) => ({ lat: w.lat, lon: w.lon }));
        parts.push({
          geometry,
          distance: pathDistance(geometry),
          steps: buildStraightSteps(state.waypoints, { fromIndex: seg.fromIndex, toIndex: seg.toIndex }),
        });
      }
    }
    const joined = combineRouteParts(parts);
    state.geometry = joined.geometry;
    state.steps = joined.steps;
    state.distanceM = joined.distance;
    if (backtrackFixed) toast("反対車線側のピンでルートが戻ってしまう区間を、歩道想定の直線接続に置き換えました。歩道を通れるか標識で確認してください", 6500);
    else if (usedCarProfile) toast("国道など幹線道路を通る区間を含みます。自転車通行可否は現地の標識で確認してください", 5500);
    else if (usedCache) toast("保存済みルートを再利用しました（通信なし）");
    state.durationS = estimateDurationS(state.distanceM, state.avgSpeedKmh);
    state.elevationProfile = null;
    state.pois = state.pois.filter((poi) => poi.centerDistM != null)
      .map(({ alongM, fromRouteM, ...rest }) => rest);
    if (!state.pois.length) $("poi-section").classList.add("hidden");
    else renderPois();
    drawRouteLine();
    renderRouteStats();
    map.fitBounds(routeLine.getBounds(), { padding: [30, 30], maxZoom: 17 });

    setLabel("標高取得中…");
    await loadElevation();
  });
}
$("calc-btn").addEventListener("click", doCalc);
$("fs-calc").addEventListener("click", doCalc);

$("avg-speed").addEventListener("change", async (e) => {
  state.avgSpeedKmh = Number(e.target.value) || 20;
  await setSetting("avgSpeedKmh", state.avgSpeedKmh);
  renderRouteStats();
});

// ---------------- Elevation ----------------
// Runs automatically right after route calculation; on failure the reason
// stays visible under the stats card and the button becomes a retry.
async function loadElevation() {
  const errBox = $("elevation-error");
  try {
    const { profile, fromCache } = await fetchElevation(state.geometry);
    state.elevationProfile = profile;
    errBox.classList.add("hidden");
    errBox.textContent = "";
    $("elevation-btn").textContent = "標高を取得";
    renderRouteStats();
    drawElevationChart(profile);
    if (fromCache) toast("保存済みの標高を表示しました（通信なし）");
    return true;
  } catch (err) {
    console.error(err);
    state.elevationProfile = null;
    renderRouteStats();
    errBox.textContent = err.message || "標高を取得できませんでした";
    errBox.classList.remove("hidden");
    $("elevation-btn").textContent = "標高を再取得";
    toast("標高は取得できませんでした（ルートは表示しています）");
    return false;
  } finally {
    updateNetIndicator();
  }
}
$("elevation-btn").addEventListener("click", async () => {
  if (state.geometry.length < 2) { toast("先にルート計算をしてください"); return; }
  await withBusy($("elevation-btn"), "取得中…", loadElevation);
});

function drawElevationChart(profile) {
  const canvas = $("elevation-chart");
  canvas.classList.remove("hidden");
  $("elevation-note").classList.remove("hidden");
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 640;
  const height = 120;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const vals = profile.map((p) => p.ele).filter((v) => typeof v === "number");
  if (vals.length < 2) return;
  const min = Math.min(...vals), max = Math.max(...vals);
  const maxDist = profile[profile.length - 1].dist || 1;
  const pad = 8;
  ctx.clearRect(0, 0, width, height);
  ctx.beginPath();
  profile.forEach((p, i) => {
    if (typeof p.ele !== "number") return;
    const x = pad + (p.dist / maxDist) * (width - pad * 2);
    const y = height - pad - ((p.ele - min) / Math.max(1, max - min)) * (height - pad * 2);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = "#039be5";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.lineTo(width - pad, height - pad);
  ctx.lineTo(pad, height - pad);
  ctx.closePath();
  ctx.fillStyle = "rgba(41,182,232,.18)";
  ctx.fill();
  ctx.fillStyle = "#607d8b";
  ctx.font = "11px sans-serif";
  ctx.fillText(`${Math.round(max)}m`, pad + 2, 14);
  ctx.fillText(`${Math.round(min)}m`, pad + 2, height - 4);
  ctx.fillText(formatDistance(maxDist), width - 58, height - 4);
}

// Single-colour line icons (stroke = currentColor), Google-Maps style.
// No emoji or filled pictograms anywhere in the UI.
const lineIcon = (inner, size = 16) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const SVG_STORE = lineIcon('<path d="M4 10.5 5.2 4h13.6L20 10.5"/><path d="M4 10.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0"/><path d="M5.5 13.5V20h13v-6.5"/><path d="M9.5 20v-4h5v4"/>');
const SVG_WC = lineIcon('<circle cx="7" cy="4.5" r="1.8"/><path d="M7 8v5M4.8 10.5h4.4M7 13l-1.6 7M7 13l1.6 7"/><circle cx="16.5" cy="4.5" r="1.8"/><path d="M14.8 20l.8-5.5h1.8l.8 5.5M14.6 14.5 16.5 8l1.9 6.5M13.9 11h5.2"/>');
const SVG_WALK = lineIcon('<circle cx="13" cy="4.2" r="1.8"/><path d="M12.5 7.5 10 11l2 2.5.8 4.5M12 13.5 9.5 17l-2 3.5M10 11l-2.8 1.8M12.5 7.5l2.3 2 2.7.8"/>', 15);
function poiIconHtml(kind) {
  return `<div class="poi-icon ${kind}">${kind === "convenience" ? SVG_STORE : SVG_WC}</div>`;
}

// ---------------- POIs ----------------
// The トイレ / コンビニ chips search the visible map area even before a
// route exists; when a route is calculated, route-side POIs (~600m) are
// merged in as well. A very wide view is clamped to a 3km radius around
// the centre so Overpass stays fast and data use stays small.
const POI_MAX_RADIUS_M = 3000;

function currentSearchBounds() {
  const b = map.getBounds();
  const center = b.getCenter();
  const c = { lat: center.lat, lon: center.lng };
  if (!inTargetBbox(c)) throw new Error("対象範囲は岐阜県・愛知県です。地図をその範囲へ動かしてください");
  const corner = b.getNorthEast();
  const radiusM = haversine(c, { lat: corner.lat, lon: corner.lng });
  let bounds = { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() };
  let clamped = false;
  if (radiusM > POI_MAX_RADIUS_M) {
    clamped = true;
    const dLat = POI_MAX_RADIUS_M / 111320;
    const dLon = POI_MAX_RADIUS_M / (111320 * Math.max(0.2, Math.cos((c.lat * Math.PI) / 180)));
    bounds = { south: c.lat - dLat, west: c.lon - dLon, north: c.lat + dLat, east: c.lon + dLon };
  }
  bounds = {
    south: Math.max(bounds.south, TARGET_BBOX.minLat),
    west: Math.max(bounds.west, TARGET_BBOX.minLon),
    north: Math.min(bounds.north, TARGET_BBOX.maxLat),
    east: Math.min(bounds.east, TARGET_BBOX.maxLon),
  };
  return { bounds, clamped, radiusM: Math.min(radiusM, POI_MAX_RADIUS_M) };
}

async function searchPois(kinds) {
  let ok = false;
  await withBusy($("poi-btn"), "検索中…", async () => {
    const { bounds, clamped, radiusM } = currentSearchBounds();
    const hasRoute = state.geometry.length >= 2;
    const jobs = [fetchPoisInBounds(bounds, kinds)];
    if (hasRoute) jobs.push(fetchPois(state.geometry));
    const settled = await Promise.allSettled(jobs);
    if (settled.every((r) => r.status === "rejected")) throw settled[0].reason;
    const byId = new Map();
    const boundsRes = settled[0].status === "fulfilled" ? settled[0].value : null;
    const routeRes = hasRoute && settled[1].status === "fulfilled" ? settled[1].value : null;
    for (const poi of boundsRes?.pois || []) byId.set(poi.id, { ...poi });
    for (const poi of routeRes?.pois || []) {
      if (!kinds.includes(poi.kind) && !(poi.hasToilet && kinds.includes("toilets"))) continue;
      const prev = byId.get(poi.id);
      byId.set(poi.id, { ...prev, ...poi, contextName: poi.contextName || prev?.contextName || "",
        centerDistM: prev?.centerDistM });
    }
    state.pois = [...byId.values()].sort((a, b) =>
      (a.alongM ?? Infinity) - (b.alongM ?? Infinity) ||
      (a.centerDistM ?? Infinity) - (b.centerDistM ?? Infinity));
    const radiusText = `中心から約${(radiusM / 1000).toFixed(1)}km`;
    $("poi-heading").textContent = hasRoute
      ? `コンビニ・トイレ（表示範囲 ${radiusText}＋ルート沿い約600m）`
      : `コンビニ・トイレ（表示範囲 ${radiusText}）`;
    $("poi-section").classList.remove("hidden");
    renderPois();
    ok = true;
    const counts = kinds.map((k) => {
      const n = state.pois.filter((poi) => poi.kind === k || (k === "toilets" && poi.hasToilet)).length;
      return `${k === "toilets" ? "トイレ" : "コンビニ"}${n}件`;
    }).join("・");
    const fromCache = (boundsRes?.fromCache ?? true) && (!hasRoute || (routeRes?.fromCache ?? true));
    if (!state.pois.length) {
      toast(`この範囲（${radiusText}）では見つかりませんでした。地図を動かすか、もう少し拡大して再検索してください`, 5200);
    } else {
      toast(`${counts}見つかりました${clamped ? `（広い表示のため${radiusText}で検索）` : ""}${fromCache ? "（保存済み・通信なし）" : ""}`, 4200);
    }
    if (settled.some((r) => r.status === "rejected")) {
      toast("一部の検索に失敗しました。表示分だけ出しています", 4200);
    }
  });
  return ok;
}

$("poi-btn").addEventListener("click", async () => {
  $("show-convenience").checked = true;
  $("show-toilets").checked = true;
  if (await searchPois(["convenience", "toilets"])) {
    $("poi-section").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
});
document.querySelectorAll("[data-chip]").forEach((chip) => {
  chip.addEventListener("click", async () => {
    const kind = chip.dataset.chip;
    if (kind === "waypoint" || kind === "manual" || kind === "check") { setMode(kind); return; }
    if (kind === "access") {
      if (state.accessVisible) hideAccessWays();
      else await loadAccessWays();
      return;
    }
    $("show-convenience").checked = kind === "convenience";
    $("show-toilets").checked = kind === "toilets";
    document.querySelectorAll("[data-chip]").forEach((b) => {
      if (b.dataset.chip === "convenience" || b.dataset.chip === "toilets") {
        b.classList.toggle("active", b.dataset.chip === kind);
      }
    });
    if (await searchPois([kind])) {
      $("poi-section").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });
});
$("show-convenience").addEventListener("change", renderPois);
$("show-toilets").addEventListener("change", renderPois);

function poiDetailText(poi) {
  const parts = [];
  if (poi.contextName) parts.push(poi.contextName);
  if (poi.alongM != null) parts.push(`スタートから約${formatDistance(poi.alongM)}・ルートから約${poi.fromRouteM}m`);
  else if (poi.centerDistM != null) parts.push(`地図の中心から約${formatDistance(poi.centerDistM)}`);
  if (poi.kind === "convenience" && poi.hasToilet) parts.push("トイレあり");
  if (poi.wheelchair === "yes") parts.push("車椅子対応");
  else if (poi.wheelchair === "limited") parts.push("車椅子一部対応");
  else if (poi.wheelchair === "no") parts.push("車椅子対応なし");
  if (poi.fee === "no") parts.push("無料");
  else if (poi.fee === "yes") parts.push("有料");
  if (poi.access === "customers") parts.push("利用客向け");
  else if (poi.access === "private") parts.push("関係者向けの可能性");
  if (poi.openingHours) parts.push(`営業: ${poi.openingHours}`);
  return parts.join("・");
}

function renderPois() {
  poiLayer.clearLayers();
  const showConv = $("show-convenience").checked;
  const showToi = $("show-toilets").checked;
  const visible = state.pois.filter((p) =>
    (p.kind === "convenience" && showConv) || (p.hasToilet && showToi) || (p.kind === "toilets" && showToi));
  for (const poi of visible) {
    L.marker([poi.lat, poi.lon], {
      icon: L.divIcon({ className: "", html: poiIconHtml(poi.kind), iconSize: [28, 28], iconAnchor: [14, 14] }),
    }).addTo(poiLayer).bindPopup(`<strong>${esc(poi.name)}</strong>${poiDetailText(poi) ? `<br>${esc(poiDetailText(poi))}` : ""}`);
  }
  $("poi-list").innerHTML = visible.length
    ? visible.map((poi) => `
      <li><div class="card-row">
        <span class="card-main"><span class="poi-list-icon">${poiIconHtml(poi.kind)}</span> <strong>${esc(poi.name)}</strong>
          <span class="sub">${esc(poiDetailText(poi))}</span></span>
        <span class="card-actions"><button class="btn small-btn" data-focus-poi="${poi.id}">地図</button></span>
      </div></li>`).join("")
    : `<li>表示できる施設がありませんでした。地図を動かして「トイレ」や「コンビニ」を押し直すか、範囲を変えて再検索してください（OpenStreetMap未登録の場合もあります）。</li>`;
  $("poi-list").querySelectorAll("[data-focus-poi]").forEach((b) => b.addEventListener("click", () => {
    const poi = state.pois.find((p) => p.id === b.dataset.focusPoi);
    if (poi) map.setView([poi.lat, poi.lon], Math.max(map.getZoom(), 16));
  }));
}

// ---------------- Underpasses & bicycle access ----------------
// Visible-area only, on chip press, cached 7 days in api.js. Colours:
// underpass = purple dashed, bicycle-ok = green, dismount = orange,
// bicycle-ng = red. Tag-derived only (OpenStreetMap); missing tags mean
// unknown, and signs on the ground always win.
const ACCESS_STYLE = {
  "underpass": { color: "#7b1fa2", weight: 5, opacity: 0.9, dashArray: "7 5" },
  "bike-ok": { color: "#2e9e4f", weight: 4, opacity: 0.85 },
  "dismount": { color: "#ef6c00", weight: 4, opacity: 0.9, dashArray: "3 6" },
  "ng": { color: "#d32f2f", weight: 4, opacity: 0.9 },
  "bridge-ramp": { color: "#00838f", weight: 5, opacity: 0.92 },
  "bridge-steps": { color: "#8d6e63", weight: 4, opacity: 0.85, dashArray: "2 6" },
  "rail-bridge-ok": { color: "#00838f", weight: 6, opacity: 0.95 },
  "rail-bridge-steps": { color: "#8d6e63", weight: 5, opacity: 0.9, dashArray: "2 6" },
  "rail-bridge-road": { color: "#546e7a", weight: 5, opacity: 0.85, dashArray: "8 4" },
};
const ACCESS_MIN_ZOOM = 14;

function renderAccessWays() {
  accessLayer.clearLayers();
  if (!state.accessVisible) return;
  const show = {
    "underpass": $("show-underpass").checked,
    "bike-ok": $("show-bike-ok").checked,
    "dismount": $("show-bike-ng").checked,
    "ng": $("show-bike-ng").checked,
    "bridge-ramp": $("show-bridge-ramp").checked,
    "bridge-steps": $("show-bridge-steps").checked,
    "rail-bridge-ok": $("show-rail-bridge-ok").checked,
    "rail-bridge-steps": $("show-rail-bridge-ng").checked,
    "rail-bridge-road": $("show-rail-bridge-ng").checked,
  };
  for (const way of state.accessWays) {
    if (!show[way.kind]) continue;
    const title = way.name || way.label;
    const popup = `<strong>${esc(title)}</strong><br>${esc(way.label)}${way.detail ? `<br>${esc(way.detail)}` : ""}` +
      `<br>OpenStreetMapのタグ由来です。未登録の地下道・歩道橋・跨線橋もあり、現地の標識が優先です。`;
    L.polyline(way.geometry.map((p) => [p.lat, p.lon]), ACCESS_STYLE[way.kind])
      .addTo(accessLayer)
      .bindPopup(popup);
    if (way.kind === "underpass") {
      // Many underpasses are mapped as 10-20m segments that hide under the
      // wide road above; a midpoint dot keeps them visible and tappable.
      const mid = way.geometry[Math.floor(way.geometry.length / 2)];
      L.circleMarker([mid.lat, mid.lon], {
        radius: 6, color: "#ffffff", weight: 2, fillColor: "#7b1fa2", fillOpacity: 0.95,
      }).addTo(accessLayer).bindPopup(popup);
    }
  }
  const count = (kind) => state.accessWays.filter((w) => w.kind === kind).length;
  $("access-counts").textContent = state.accessWays.length
    ? `地下道${count("underpass")}・通行可${count("bike-ok")}・跨線橋通れる候補${count("rail-bridge-ok")}・跨線橋階段/車道のみ${count("rail-bridge-steps") + count("rail-bridge-road")}・歩道橋スロープあり${count("bridge-ramp")}・階段のみ/不明${count("bridge-steps")}・降りて通行${count("dismount")}・通行不可${count("ng")}（表示範囲内）`
    : "この範囲では見つかりませんでした（未登録の場合もあります）";
}

async function loadAccessWays() {
  if (map.getZoom() < ACCESS_MIN_ZOOM) {
    toast("地下道・自転車通行の表示は、地図をもう少し拡大してから押してください（通信と描画を抑えるため）", 5000);
    return false;
  }
  let ok = false;
  await withBusy($("access-refresh-btn"), "取得中…", async () => {
    const { bounds, clamped, radiusM } = currentSearchBounds();
    const { ways, fromCache, truncated } = await fetchAccessWays(bounds);
    state.accessWays = ways;
    state.accessVisible = true;
    $("access-legend").classList.remove("hidden");
    document.querySelector('[data-chip="access"]')?.classList.add("active");
    renderAccessWays();
    ok = true;
    toast(`地下道・自転車通行 ${ways.length}件を表示しました` +
      `${clamped ? `（広い表示のため中心から約${(radiusM / 1000).toFixed(1)}km）` : ""}` +
      `${truncated ? "（多いため一部のみ）" : ""}${fromCache ? "（保存済み・通信なし）" : ""}`, 4500);
  });
  return ok;
}

function hideAccessWays() {
  state.accessVisible = false;
  accessLayer.clearLayers();
  $("access-legend").classList.add("hidden");
  document.querySelector('[data-chip="access"]')?.classList.remove("active");
}
$("access-refresh-btn").addEventListener("click", loadAccessWays);
$("access-close-btn").addEventListener("click", hideAccessWays);
for (const id of ["show-underpass", "show-bike-ok", "show-bike-ng", "show-bridge-ramp", "show-bridge-steps", "show-rail-bridge-ok", "show-rail-bridge-ng"]) {
  $(id).addEventListener("change", renderAccessWays);
}

// ---------------- Sidewalk checks ----------------
const STATUS_LABEL = { ok: "通行可", ng: "不可", unknown: "未確認" };

function renderChecks() {
  checkLayer.clearLayers();
  for (const check of state.checks) {
    L.marker([check.lat, check.lon], {
      icon: L.divIcon({
        className: "",
        html: `<div class="check-icon ${check.status === "ok" ? "ok" : check.status === "ng" ? "ng" : ""}">${SVG_WALK}</div>`,
        iconSize: [26, 26], iconAnchor: [13, 13],
      }),
    }).addTo(checkLayer).bindPopup(`歩道: ${STATUS_LABEL[check.status]}${check.memo ? `<br>${esc(check.memo)}` : ""}`);
  }
  $("check-list").innerHTML = state.checks.length
    ? state.checks.map((check) => `
      <li><div class="card-row">
        <span class="card-main"><strong>${STATUS_LABEL[check.status]}</strong>
          <span class="sub">${check.lat.toFixed(5)}, ${check.lon.toFixed(5)}</span></span>
        <span class="card-actions">
          <a class="btn small-btn" target="_blank" rel="noopener" href="${streetViewUrl(check)}">ストリートビューで確認</a>
          <button class="btn small-btn" data-focus-check="${check.id}">地図</button>
          <button class="btn small-btn danger" data-delete-check="${check.id}">削除</button>
        </span>
      </div>
      <div class="check-edit-row">
        <select class="status-select" data-check-status="${check.id}" aria-label="歩道通行可否">
          <option value="unknown" ${check.status === "unknown" ? "selected" : ""}>未確認</option>
          <option value="ok" ${check.status === "ok" ? "selected" : ""}>通行可（標識あり等）</option>
          <option value="ng" ${check.status === "ng" ? "selected" : ""}>不可</option>
        </select>
        <input class="memo-input" data-check-memo="${check.id}" placeholder="メモ（例: 標識あり・車道寄り徐行）" value="${esc(check.memo)}">
      </div></li>`).join("")
    : `<li>まだチェック地点がありません。</li>`;

  $("check-list").querySelectorAll("[data-check-status]").forEach((sel) => sel.addEventListener("change", async () => {
    const check = state.checks.find((c) => c.id === sel.dataset.checkStatus);
    check.status = sel.value;
    Object.assign(check, touchSyncRecord(check));
    await db.put("checks", check);
    syncManager.markDirty();
    renderChecks();
  }));
  $("check-list").querySelectorAll("[data-check-memo]").forEach((input) => input.addEventListener("change", async () => {
    const check = state.checks.find((c) => c.id === input.dataset.checkMemo);
    check.memo = input.value;
    Object.assign(check, touchSyncRecord(check));
    await db.put("checks", check);
    syncManager.markDirty();
    toast("メモを保存しました");
  }));
  $("check-list").querySelectorAll("[data-delete-check]").forEach((b) => b.addEventListener("click", async () => {
    await db.put("checks", makeSyncTombstone(b.dataset.deleteCheck));
    syncManager.markDirty();
    state.checks = state.checks.filter((c) => c.id !== b.dataset.deleteCheck);
    renderChecks();
  }));
  $("check-list").querySelectorAll("[data-focus-check]").forEach((b) => b.addEventListener("click", () => {
    const check = state.checks.find((c) => c.id === b.dataset.focusCheck);
    if (check) map.setView([check.lat, check.lon], Math.max(map.getZoom(), 16));
  }));
}

// ---------------- Saved routes / GPX ----------------
async function renderSavedRoutes() {
  const routes = visibleSyncRecords(await db.all("routes")).sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || ""));
  if (state.editingRouteId && !routes.some((r) => r.id === state.editingRouteId)) {
    setEditingRoute(null, "");
  }
  $("saved-routes").innerHTML = routes.length
    ? routes.map((r) => `
      <li><div class="card-row">
        <span class="card-main"><strong>${esc(r.name)}</strong>${state.editingRouteId === r.id ? ' <span class="manual-badge">編集中</span>' : ""}
          <span class="sub">${formatDistance(r.distanceM || 0)}${routeGainText(r)}・経由地${r.waypoints?.length || 0}点${r.avgSpeedKmh ? `・平均${r.avgSpeedKmh}km/h` : ""}・保存日 ${(r.savedAt || "").slice(0, 10)}</span></span>
        <span class="card-actions">
          <button class="btn small-btn primary" data-load-route="${r.id}">開く</button>
          <button class="btn small-btn" data-share-route="${r.id}">リンクをコピー</button>
          <button class="btn small-btn" data-gpx-route="${r.id}">GPX</button>
          <button class="btn small-btn danger" data-delete-route="${r.id}">削除</button>
        </span>
      </div></li>`).join("")
    : `<li>保存したルートはまだありません。</li>`;

  $("saved-routes").querySelectorAll("[data-load-route]").forEach((b) => b.addEventListener("click", async () => {
    const r = await db.get("routes", b.dataset.loadRoute);
    if (!r) return;
    snapshot();
    state.waypoints = r.waypoints || [];
    state.geometry = r.geometry || [];
    state.steps = r.steps || [];
    state.distanceM = r.distanceM || 0;
    state.durationS = r.durationS || 0;
    state.elevationProfile = r.elevationProfile || null;
    state.routeName = r.name;
    state.insertAtIndex = null;
    renderInsertMode();
    setEditingRoute(r.id, r.name);
    $("route-name").value = r.name;
    if (r.style) $("route-style").value = r.style;
    if (r.avgSpeedKmh) { state.avgSpeedKmh = r.avgSpeedKmh; $("avg-speed").value = String(r.avgSpeedKmh); }
    renderWaypoints();
    drawRouteLine();
    renderRouteStats();
    if (state.elevationProfile) drawElevationChart(state.elevationProfile);
    if (state.geometry.length) map.fitBounds(routeLine.getBounds(), { padding: [30, 30], maxZoom: 17 });
    renderSavedRoutes();
    toast(`「${r.name}」を編集中です。保存すると上書きできます（別名で保存も選べます）`, 4500);
  }));
  $("saved-routes").querySelectorAll("[data-share-route]").forEach((b) => b.addEventListener("click", async () => {
    const r = await db.get("routes", b.dataset.shareRoute);
    if (r) openShareModal(r);
  }));
  $("saved-routes").querySelectorAll("[data-gpx-route]").forEach((b) => b.addEventListener("click", async () => {
    const r = await db.get("routes", b.dataset.gpxRoute);
    if (r) download(`${r.name || "route"}.gpx`, toGpx({ name: r.name, points: r.geometry?.length ? r.geometry : r.waypoints }), "application/gpx+xml");
  }));
  $("saved-routes").querySelectorAll("[data-delete-route]").forEach((b) => b.addEventListener("click", async () => {
    await db.put("routes", makeSyncTombstone(b.dataset.deleteRoute));
    syncManager.markDirty();
    if (state.editingRouteId === b.dataset.deleteRoute) {
      // The overwrite target is gone; keep the pins as a new route.
      setEditingRoute(null, "");
      toast("編集中のルートを削除しました。作成中のピンは新規ルートとして保存できます", 4500);
    }
    renderSavedRoutes();
  }));
}

function routeGainText(r) {
  const gain = r.gainM ?? (r.elevationProfile
    ? Math.round(elevationGainLoss(r.elevationProfile.map((p) => p.ele)).gain) : null);
  return gain === null || gain === undefined ? "" : `・獲得標高 ${gain} m`;
}

function suggestedRouteName() {
  const names = state.waypoints.map((w) => (w.name || "").trim()).filter(Boolean);
  const date = new Date().toLocaleDateString("ja-JP", { month: "numeric", day: "numeric" });
  if (names.length >= 2) return `${names[0]} から ${names[names.length - 1]}`;
  if (names.length === 1) return `${names[0]} ルート（${date}）`;
  return `ルート ${date}`;
}

function openSaveModal() {
  if (state.geometry.length < 2) {
    toast("先に「ルート計算」を押してルートを作ってください");
    return;
  }
  const gain = state.elevationProfile
    ? `・獲得標高 ${Math.round(elevationGainLoss(state.elevationProfile.map((p) => p.ele)).gain)} m` : "";
  const editing = !!state.editingRouteId;
  $("save-modal-title").textContent = editing
    ? `「${state.editingRouteName}」を上書き保存`
    : "ルートに名前を付けて保存";
  $("save-modal-summary").textContent =
    `${formatDistance(state.distanceM)}${gain}・経由地${state.waypoints.length}点` +
    (editing ? "。上書きすると元のルートが置き換わります（名前の変更も反映されます）。元のルートを残すときは「別名で保存」を選んでください。" : "");
  $("save-modal-confirm").textContent = editing ? "上書き保存" : "保存する";
  $("save-modal-save-as").classList.toggle("hidden", !editing);
  const input = $("save-modal-name");
  input.value = $("route-name").value.trim() || state.routeName || suggestedRouteName();
  $("save-modal").classList.remove("hidden");
  setTimeout(() => { input.focus(); input.select(); }, 60);
}
function closeSaveModal() { $("save-modal").classList.add("hidden"); }

async function saveCurrentRoute(name, { overwrite = false } = {}) {
  const gainM = state.elevationProfile
    ? Math.round(elevationGainLoss(state.elevationProfile.map((p) => p.ele)).gain) : null;
  let existing = null;
  if (overwrite) {
    if (!state.editingRouteId) {
      toast("上書き先のルートがありません。「別名で保存」を使ってください", 4500);
      return false;
    }
    existing = await db.get("routes", state.editingRouteId);
    if (!existing || existing.deleted) {
      setEditingRoute(null, "");
      toast("上書き先のルートが見つかりませんでした。「別名で保存」を使ってください", 5000);
      renderSavedRoutes();
      return false;
    }
  }
  // Overwrite keeps the same id + savedAt and advances updatedAt, so the
  // sync merge treats it as the newest copy of the same route instead of
  // creating a duplicate on other devices.
  const record = buildSavedRouteRecord({
    existing,
    id: newId("route"),
    name,
    now: new Date(),
    fields: {
      waypoints: state.waypoints, geometry: state.geometry, steps: state.steps,
      distanceM: state.distanceM, durationS: state.durationS, gainM,
      elevationProfile: state.elevationProfile, style: $("route-style").value,
      avgSpeedKmh: state.avgSpeedKmh,
    },
  });
  await db.put("routes", record);
  syncManager.markDirty();
  state.routeName = name;
  $("route-name").value = name;
  // From here the saved record is the editing target, so the next save
  // can overwrite it (or still save under another name).
  setEditingRoute(record.id, name);
  renderSavedRoutes();
  toast(overwrite
    ? `「${name}」へ上書き保存しました${syncManager.getState().user ? "（自動同期します）" : ""}`
    : syncManager.getState().user
      ? `「${name}」を保存しました（自動同期します）`
      : `「${name}」を端末に保存しました`);
  return true;
}

$("save-route-open-btn").addEventListener("click", openSaveModal);
$("save-route-as-open-btn").addEventListener("click", openSaveModal);
$("save-route-btn").addEventListener("click", openSaveModal);
$("save-route-as-btn").addEventListener("click", openSaveModal);
$("save-modal-cancel").addEventListener("click", closeSaveModal);
$("save-modal").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeSaveModal(); });
$("save-modal-confirm").addEventListener("click", async () => {
  const name = $("save-modal-name").value.trim() || suggestedRouteName();
  closeSaveModal();
  await saveCurrentRoute(name, { overwrite: !!state.editingRouteId });
});
$("save-modal-save-as").addEventListener("click", async () => {
  const name = $("save-modal-name").value.trim() || suggestedRouteName();
  closeSaveModal();
  await saveCurrentRoute(name, { overwrite: false });
});
$("save-modal-name").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("save-modal-confirm").click();
});

// ---------------- Share links (PC <-> phone, no account/server) ----------------
// The route travels inside the link hash itself; see core.js. Opening the
// link on another device offers to display it and/or save it there.
let shareModalRouteName = "";

async function openShareModal(route) {
  if (!route?.waypoints || route.waypoints.length < 2) {
    toast("共有するには経由地が2つ以上必要です");
    return;
  }
  try {
    const hash = await encodeShareRoute(route);
    const url = `${location.origin}${location.pathname}#${hash}`;
    shareModalRouteName = route.name || "ロードバイク ルート";
    $("share-modal-summary").textContent =
      `「${shareModalRouteName}」・経由地${route.waypoints.length}点のリンクです（${url.length}文字）。`;
    $("share-link-text").value = url;
    $("share-native-btn").classList.toggle("hidden", typeof navigator.share !== "function");
    $("share-modal").classList.remove("hidden");
  } catch (err) {
    toast(err.message || "リンクを作れませんでした");
  }
}
function closeShareModal() { $("share-modal").classList.add("hidden"); }

$("share-current-btn").addEventListener("click", () => {
  openShareModal({
    name: $("route-name").value.trim() || state.routeName || suggestedRouteName(),
    style: $("route-style").value,
    avgSpeedKmh: state.avgSpeedKmh,
    waypoints: state.waypoints,
  });
});
$("share-modal-close").addEventListener("click", closeShareModal);
$("share-modal").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeShareModal(); });
$("share-copy-btn").addEventListener("click", async () => {
  const text = $("share-link-text");
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text.value);
    } else {
      // Older browsers / non-secure contexts: select + execCommand, and if
      // even that fails the link stays visible for manual copying.
      text.focus();
      text.select();
      if (!document.execCommand("copy")) throw new Error("copy failed");
    }
    toast("リンクをコピーしました。もう一方の端末で開いてください");
    closeShareModal();
  } catch {
    text.focus();
    text.select();
    toast("自動でコピーできませんでした。表示中のリンクを長押し／右クリックでコピーしてください", 5000);
  }
});
$("share-native-btn").addEventListener("click", async () => {
  try {
    await navigator.share({
      title: shareModalRouteName,
      text: `ロードバイク ルート「${shareModalRouteName}」`,
      url: $("share-link-text").value,
    });
    closeShareModal();
  } catch (err) {
    if (err?.name !== "AbortError") toast("共有できませんでした。リンクをコピーして送ってください");
  }
});

// A shared route arriving via the URL hash. It is never applied silently:
// the user chooses display-only or save-on-this-device, and is warned when
// a route is already being edited (snapshot() keeps 戻す working). The hash
// is cleared once the choice is made so a reload does not re-import.
let pendingImport = null;

function clearRouteHash() {
  history.replaceState(null, "", location.pathname + location.search);
}

async function checkShareHash() {
  if (!/(?:^#|&)route=/.test(location.hash)) return;
  const decoded = await decodeShareRoute(location.hash);
  if (!decoded) {
    clearRouteHash();
    toast("共有リンクを読み取れませんでした。リンクが途中で切れていないか確認してください", 5000);
    return;
  }
  pendingImport = decoded;
  const manualCount = decoded.waypoints.filter((w) => w.manual).length;
  $("import-modal-summary").textContent =
    `「${decoded.name || "無題のルート"}」・経由地${decoded.waypoints.length}点` +
    (manualCount ? `（手動ピン${manualCount}点）` : "") +
    `・平均${decoded.avgSpeedKmh}km/h・${decoded.style === "straight" ? "直線でつなぐ" : "道路に沿う"}`;
  $("import-modal-warning").classList.toggle("hidden", state.waypoints.length === 0);
  $("import-modal").classList.remove("hidden");
}

async function applyPendingImport(save) {
  const route = pendingImport;
  pendingImport = null;
  $("import-modal").classList.add("hidden");
  clearRouteHash();
  if (!route) return;
  snapshot();
  state.waypoints = route.waypoints;
  state.insertAtIndex = null;
  renderInsertMode();
  setEditingRoute(null, ""); // shared routes start as new, never overwrite
  state.routeName = route.name;
  $("route-name").value = route.name;
  $("route-style").value = route.style;
  state.avgSpeedKmh = route.avgSpeedKmh;
  $("avg-speed").value = String(route.avgSpeedKmh);
  setSetting("avgSpeedKmh", route.avgSpeedKmh).catch(() => {});
  invalidateRoute();
  renderWaypoints();
  if (route.waypoints.length) {
    map.fitBounds(L.latLngBounds(route.waypoints.map((w) => [w.lat, w.lon])),
      { padding: [30, 30], maxZoom: 17 });
  }
  toast(`共有ルート「${route.name || "無題のルート"}」を表示します`);
  await doCalc();
  if (save) await saveCurrentRoute(route.name || suggestedRouteName());
}
$("import-show-btn").addEventListener("click", () => applyPendingImport(false));
$("import-save-btn").addEventListener("click", () => applyPendingImport(true));
$("import-cancel-btn").addEventListener("click", () => {
  pendingImport = null;
  $("import-modal").classList.add("hidden");
  clearRouteHash();
});
window.addEventListener("hashchange", checkShareHash);

$("export-gpx-btn").addEventListener("click", () => {
  const points = state.geometry.length ? state.geometry : state.waypoints;
  if (points.length < 2) { toast("書き出すルートがありません"); return; }
  const name = $("route-name").value.trim() || "roadbike-route";
  download(`${name}.gpx`, toGpx({ name, points }), "application/gpx+xml");
});

$("import-gpx").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = ""; // allow re-selecting the same file after an error
  if (!file) return;
  let parsed;
  try {
    parsed = parseGpx(await file.text());
  } catch {
    toast("ファイルを読めませんでした。GPXファイルを選んでください", 5000);
    return;
  }
  const { name, points, isGpx } = parsed;
  if (!isGpx || !points.length) {
    toast(`「${file.name}」はGPXファイルではないようです。.gpx ファイルを選んでください`, 5000);
    return;
  }
  const inArea = points.filter(inTargetBbox);
  if (inArea.length < 2) {
    toast(`GPXは読めましたが、岐阜県・愛知県内のポイントが${inArea.length}件しかありませんでした（全${points.length}件）`, 5000);
    return;
  }
  snapshot();
  state.insertAtIndex = null;
  renderInsertMode();
  setEditingRoute(null, "");
  state.routeName = name || "";
  state.waypoints = sampleAlongPath(inArea, Math.min(30, inArea.length)).map((p) => ({ lat: p.lat, lon: p.lon, name: "" }));
  state.geometry = inArea;
  state.distanceM = pathDistance(inArea);
  state.durationS = estimateDurationS(state.distanceM, state.avgSpeedKmh);
  state.steps = buildStraightSteps(state.waypoints);
  state.elevationProfile = null;
  if (name) $("route-name").value = name;
  renderWaypoints();
  drawRouteLine();
  renderRouteStats();
  map.fitBounds(routeLine.getBounds(), { padding: [30, 30], maxZoom: 17 });
  toast("GPXを読み込みました。必要なら「ルート計算」で道路に合わせ直せます");
});

// ---------------- Navigation / free-ride recording ----------------
// Two modes share one recorder:
//   "free"  - no route needed; records track, distance, times,
//             average/max speed and elevation gain to history.
//   "route" - same recording plus next-turn / off-route guidance
//             along the calculated route.
const nav = {
  running: false, mode: "free", manualPaused: false,
  watchId: null, timerId: null, wakeLock: null,
  startedAt: 0, finishedElapsedMs: 0, movingMs: 0, stoppedMs: 0, lastTickAt: 0,
  distanceM: 0, maxSpeedKmh: 0, speedKmh: 0,
  lastPoint: null, lastRawPoint: null, pausePrevPoint: null, track: [],
  pauseDetector: new PauseResumeDetector(), lastSpeedKmh: 0, sampleFilter: new RideSampleFilter(),
  progressM: 0, currentEle: null, headingDeg: null, gainM: null,
  hasFix: false, gpsMessage: "",
  // Heading-up (v29): direction of travel up, rider low on screen,
  // speed-based auto zoom. headingUp is the rider's preference
  // (persisted); rotation only applies while recording.
  headingUp: true, headingSmoother: new HeadingSmoother(),
  displayHeadingDeg: null, rotationDeg: 0, compassDeg: 0,
  headingRefPoint: null, manualZoom: false, hasFollowed: false, programmaticZoom: false,
};


// ---- Heading-up map rotation (v29) ----
// The whole Leaflet container is enlarged to the wrap's diagonal and
// CSS-rotated by -heading. Basemap (vector or raster), route/track
// lines and markers all live inside it, so overlays cannot drift from
// the basemap; labels rotate with the map like a cycle computer.
// Leaflet's own drag/pinch maths assumes an unrotated container, so
// those gestures are disabled while rotated and zoom is provided by
// the unrotated +/- buttons (manual zoom then holds until "自動" or
// the locate button returns to speed-based auto zoom).
let headingLayoutActive = false;

function isHeadingUpActive() {
  return nav.running && nav.headingUp;
}

function updateAttributionOverlay() {
  const el = $("map-attribution-overlay");
  if (!el) return;
  // The Leaflet attribution control sits inside the rotated box (off
  // screen), so show the same credit unrotated while heading-up.
  el.innerHTML = baseKind === "raster"
    ? '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
    : MAP_ATTRIBUTION;
  el.classList.toggle("hidden", !isHeadingUpActive());
}

function layoutHeadingMap() {
  const wrap = $("map-wrap");
  const el = map.getContainer();
  const w = wrap.clientWidth;
  const h = wrap.clientHeight;
  if (!w || !h) return;
  const diag = Math.ceil(Math.hypot(w, h)) + 2;
  el.style.width = `${diag}px`;
  el.style.height = `${diag}px`;
  el.style.marginLeft = `${-diag / 2}px`;
  el.style.marginTop = `${-diag / 2}px`;
  map.invalidateSize({ pan: false });
}

function refreshHeadingLayout() {
  if (isHeadingUpActive()) layoutHeadingMap();
}

function applyMapRotation() {
  const el = map.getContainer();
  if (!isHeadingUpActive()) return;
  const target = nav.displayHeadingDeg === null ? 0 : -nav.displayHeadingDeg;
  nav.rotationDeg = unwrapAngleDeg(nav.rotationDeg, target);
  el.style.transform = `rotate(${nav.rotationDeg}deg)`;
}

function updateCompass() {
  const rose = $("compass-rose");
  if (!rose) return;
  const target = isHeadingUpActive() && nav.displayHeadingDeg !== null
    ? -nav.displayHeadingDeg : 0;
  nav.compassDeg = unwrapAngleDeg(nav.compassDeg, target);
  rose.style.transform = `rotate(${nav.compassDeg}deg)`;
  $("orientation-btn").setAttribute("aria-pressed", String(nav.headingUp));
}

function updateMarkerArrow() {
  const arrow = currentMarker?.getElement()?.querySelector(".current-arrow");
  if (arrow) {
    arrow.style.transform = `rotate(${nav.displayHeadingDeg ?? nav.headingDeg ?? 0}deg)`;
  }
}

function setMapGesturesEnabled(enabled) {
  for (const handler of [map.dragging, map.touchZoom, map.doubleClickZoom,
    map.boxZoom, map.scrollWheelZoom, map.keyboard]) {
    if (!handler) continue;
    if (enabled) handler.enable(); else handler.disable();
  }
}

function applyMapOrientation() {
  const active = isHeadingUpActive();
  const el = map.getContainer();
  document.body.classList.toggle("heading-up", active);
  if (active) {
    if (!headingLayoutActive) {
      // Snap to the current heading without a long spin on entry.
      el.style.transition = "none";
      layoutHeadingMap();
      applyMapRotation();
      void el.offsetWidth;
      el.style.transition = "transform .7s linear";
      headingLayoutActive = true;
    } else {
      layoutHeadingMap();
      applyMapRotation();
    }
    setMapGesturesEnabled(false);
  } else if (headingLayoutActive) {
    headingLayoutActive = false;
    el.style.transition = "none";
    el.style.transform = "";
    el.style.width = "";
    el.style.height = "";
    el.style.marginLeft = "";
    el.style.marginTop = "";
    nav.rotationDeg = 0;
    setMapGesturesEnabled(true);
    map.invalidateSize({ pan: false });
  }
  updateCompass();
  updateAttributionOverlay();
}

// Keep the rider on screen: centred in north-up, low on screen with
// the road ahead filling the map in heading-up. Zoom follows speed
// unless the rider has zoomed manually.
function followRider(point, speedKmh, forceZoom = null) {
  if (!nav.running || !point) return;
  const zoom = forceZoom ?? (nav.manualZoom
    ? map.getZoom()
    : navZoomForSpeed(speedKmh, nav.hasFollowed ? map.getZoom() : null));
  const center = isHeadingUpActive()
    ? headingUpCenter(point, nav.displayHeadingDeg, zoom, $("map-wrap").clientHeight)
    : point;
  if (!nav.hasFollowed || Math.abs(zoom - map.getZoom()) >= 0.5) {
    nav.programmaticZoom = true;
    map.setView([center.lat, center.lon], zoom, { animate: true });
  } else {
    map.panTo([center.lat, center.lon], { animate: true, duration: 0.8 });
  }
  nav.hasFollowed = true;
}

function setManualZoom(delta) {
  if (!nav.running) return;
  nav.manualZoom = true;
  $("nav-zoom-auto").classList.remove("hidden");
  const zoom = Math.max(8, Math.min(19, map.getZoom() + delta));
  if (nav.lastRawPoint) followRider(nav.lastRawPoint, nav.speedKmh, zoom);
  else { nav.programmaticZoom = true; map.setZoom(zoom); }
}

$("orientation-btn").addEventListener("click", () => {
  nav.headingUp = !nav.headingUp;
  setSetting("headingUp", nav.headingUp).catch(() => {});
  applyMapOrientation();
  if (nav.lastRawPoint) followRider(nav.lastRawPoint, nav.speedKmh);
  toast(nav.headingUp
    ? "進行方向が上の表示にしました"
    : "北が上の表示にしました");
});
$("nav-zoom-in").addEventListener("click", () => setManualZoom(0.5));
$("nav-zoom-out").addEventListener("click", () => setManualZoom(-0.5));
$("nav-zoom-auto").addEventListener("click", () => {
  nav.manualZoom = false;
  $("nav-zoom-auto").classList.add("hidden");
  if (nav.lastRawPoint) followRider(nav.lastRawPoint, nav.speedKmh);
  toast("速度に合わせた自動ズームに戻しました");
});
window.addEventListener("resize", () => refreshHeadingLayout());
// A pinch/wheel zoom the rider makes themselves (north-up) also counts
// as manual zoom: auto zoom must not fight it on the next GPS fix.
map.on("zoomstart", () => {
  if (nav.running && !nav.programmaticZoom && !nav.manualZoom) {
    nav.manualZoom = true;
    $("nav-zoom-auto").classList.remove("hidden");
  }
});
map.on("zoomend", () => { nav.programmaticZoom = false; });

function navElapsedMs(now = Date.now()) {
  return nav.running ? now - nav.startedAt : nav.finishedElapsedMs;
}

function updateNavDisplay() {
  $("nav-speed").textContent = nav.speedKmh.toFixed(1);
  $("nav-avg").textContent = averageSpeedKmh(nav.distanceM, nav.movingMs).toFixed(1);
  $("nav-max").textContent = nav.maxSpeedKmh.toFixed(1);
  $("nav-distance").textContent = (nav.distanceM / 1000).toFixed(2);
  $("nav-remaining").textContent = nav.mode === "route" && state.distanceM > 0
    ? Math.max(0, (state.distanceM - nav.progressM) / 1000).toFixed(2)
    : "--";
  $("nav-gain").textContent = nav.gainM === null ? "--" : String(Math.round(nav.gainM));
  $("nav-ele").textContent = nav.currentEle === null ? "--" : String(Math.round(nav.currentEle));
  const shownHeading = nav.displayHeadingDeg ?? nav.headingDeg;
  $("nav-heading").textContent = shownHeading === null
    ? "--" : `${compassLabel(shownHeading)} ${Math.round(shownHeading)}°`;
  $("nav-moving").textContent = formatDuration(nav.movingMs);
  $("nav-elapsed").textContent = formatDuration(navElapsedMs());
  $("nav-stopped").textContent = formatDuration(nav.stoppedMs);
  if (!nav.running) $("nav-status").textContent = "記録・ナビ未開始";
  else if (nav.manualPaused) $("nav-status").textContent = "一時停止中（走り出すと自動で再開します）";
  else if (nav.gpsMessage) $("nav-status").textContent = nav.gpsMessage;
  else if (!nav.hasFix) $("nav-status").textContent = "GPSを探しています…";
  else $("nav-status").textContent = nav.mode === "free" ? "フリーライド記録中" : "ナビ計測中";
}

function updateNextTurn() {
  const box = $("next-turn");
  if (!nav.running || nav.mode !== "route" || !state.steps.length) { box.classList.add("hidden"); return; }
  const next = state.steps.find((s) => s.alongM > nav.progressM + 8);
  if (!next) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const deg = turnArrowDeg(next.modifier, next.type);
  $("turn-arrow").innerHTML = deg === null
    ? lineIcon('<path d="M5 21V4"/><path d="M5 4.5c4-2 7 2 12 0v9c-5 2-8-2-12 0"/>', 30)
    : `<span style="display:flex;transform:rotate(${deg}deg)">${lineIcon('<path d="M12 20V5"/><path d="m5.5 11.5 6.5-6.5 6.5 6.5"/>', 30)}</span>`;
  $("turn-text").textContent = turnLabel(next.modifier, next.type) + (next.name ? `（${next.name}）` : "");
  $("turn-distance").textContent = formatDistance(next.alongM - nav.progressM);
}

function onPosition(pos) {
  const now = pos.timestamp || Date.now();
  const point = { lat: pos.coords.latitude, lon: pos.coords.longitude };
  const accuracy = pos.coords.accuracy ?? 999;
  const prevRaw = nav.lastRawPoint;
  nav.lastRawPoint = { ...point, t: now };

  if (!currentMarker) {
    currentMarker = L.marker([point.lat, point.lon], {
      interactive: false, keyboard: false, zIndexOffset: 1000,
      icon: L.divIcon({
        className: "",
        html: '<div class="current-arrow-wrap"><span class="current-pulse"></span>' +
          '<span class="current-arrow"><svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true">' +
          '<circle cx="12" cy="12" r="10.5" fill="#1a73e8" stroke="#fff" stroke-width="2.4"/>' +
          '<path d="M12 5.2 16 15.4 12 13 8 15.4z" fill="#fff"/></svg></span></div>',
        iconSize: [34, 34], iconAnchor: [17, 17],
      }),
    }).addTo(map);
  } else {
    currentMarker.setLatLng([point.lat, point.lon]);
  }

  // Heading for the heading-up map: GPS heading when moving, otherwise
  // the bearing from a reference point ~10m back. Smoothed, and held
  // while stopped, so the map neither jitters nor spins at lights.
  const gpsSpeedKmh = typeof pos.coords.speed === "number" && pos.coords.speed >= 0
    ? pos.coords.speed * 3.6 : null;
  const derivedKmh = prevRaw && now > prevRaw.t
    ? (haversine(prevRaw, point) / ((now - prevRaw.t) / 1000)) * 3.6 : 0;
  const rawSpeedKmh = gpsSpeedKmh ?? derivedKmh;
  let headingCandidate = null;
  if (typeof pos.coords.heading === "number" && pos.coords.heading >= 0 &&
      rawSpeedKmh >= 3) {
    headingCandidate = pos.coords.heading;
    nav.headingRefPoint = { ...point, t: now };
  } else if (nav.headingRefPoint && rawSpeedKmh >= 3 &&
      haversine(nav.headingRefPoint, point) >= 10) {
    headingCandidate = bearing(nav.headingRefPoint, point);
    nav.headingRefPoint = { ...point, t: now };
  } else if (!nav.headingRefPoint) {
    nav.headingRefPoint = { ...point, t: now };
  }
  if (nav.running && accuracy <= 60 && headingCandidate !== null) {
    nav.headingDeg = headingCandidate;
    nav.displayHeadingDeg = nav.headingSmoother.update(headingCandidate, rawSpeedKmh);
  } else if (!nav.running && typeof pos.coords.heading === "number" &&
      pos.coords.heading >= 0 && (pos.coords.speed ?? 0) > 0.5) {
    nav.headingDeg = pos.coords.heading;
  }
  updateMarkerArrow();
  if (nav.running) {
    applyMapRotation();
    updateCompass();
    followRider(point, nav.hasFix ? nav.speedKmh : rawSpeedKmh);
  }

  if (typeof pos.coords.altitude === "number") nav.currentEle = pos.coords.altitude;
  if (!nav.running) { updateNavDisplay(); return; }
  if (nav.manualPaused) {
    // Forgotten-pause guard (v28): sustained movement auto-resumes so a
    // pause left on never eats the ride. Until then record nothing.
    const prev = nav.pausePrevPoint;
    const movedM = prev ? haversine(prev, point) : 0;
    const dtS = prev ? Math.max(0.001, (now - prev.t) / 1000) : 0;
    const gpsKmh = typeof pos.coords.speed === "number" && pos.coords.speed >= 0
      ? pos.coords.speed * 3.6 : null;
    const speedKmh = gpsKmh ?? (dtS ? (movedM / dtS) * 3.6 : 0);
    nav.pausePrevPoint = { ...point, t: now };
    nav.speedKmh = speedKmh;
    if (accuracy <= 60 && nav.pauseDetector.update({ t: now, speedKmh, movedM })) {
      nav.manualPaused = false;
      nav.pausePrevPoint = null;
      nav.sampleFilter.reset({ ...point, t: now, speedKmh: 0 });
      $("nav-pause").textContent = "一時停止";
      toast("移動を検知したので、記録を自動で再開しました");
      // fall through and record this sample
    } else {
      updateNavDisplay();
      return;
    }
  }
  if (accuracy > 60) {
    nav.gpsMessage = `GPS精度が低いため記録を待っています（誤差約${Math.round(accuracy)}m）`;
    updateNavDisplay();
    return;
  }
  nav.gpsMessage = "";
  nav.hasFix = true;

  const sample = nav.sampleFilter.update({
    lat: point.lat, lon: point.lon, t: now, gpsSpeedKmh, accuracyM: accuracy,
  });
  if (!sample.accepted) {
    // GPS jump / out-of-order sample: keep the last believable speed on
    // screen and add nothing to distance, max speed or the track.
    if (sample.reason === "gps-jump") nav.gpsMessage = "GPSの跳びを除いて記録中";
    updateNavDisplay();
    return;
  }

  // Display speed is lightly smoothed; the recorded maximum uses the
  // plausibility-filtered sample speed so a brief real peak still counts.
  nav.speedKmh = nav.speedKmh * 0.45 + sample.speedKmh * 0.55;
  if (sample.rawMovedM < 2 && sample.speedKmh < 3) {
    nav.speedKmh = Math.min(nav.speedKmh, sample.speedKmh);
  }

  // v28: no auto-pause — recording always counts while running.
  nav.lastSpeedKmh = sample.speedKmh;
  nav.distanceM += sample.movedM;
  nav.maxSpeedKmh = Math.max(nav.maxSpeedKmh, sample.speedKmh);

  const lastTrack = nav.track[nav.track.length - 1];
  const shouldRecordPoint = (!lastTrack || sample.reanchored ||
    haversine(lastTrack, point) >= 5 || now - lastTrack.t >= 10000);
  if (shouldRecordPoint) {
    nav.track.push({
      lat: point.lat, lon: point.lon, t: now,
      ele: typeof pos.coords.altitude === "number" ? pos.coords.altitude : undefined,
      speedKmh: Math.round(sample.speedKmh * 10) / 10,
    });
    const latlngs = nav.track.map((p) => [p.lat, p.lon]);
    trackCasing.setLatLngs(latlngs);
    trackLine.setLatLngs(latlngs);
    const eles = nav.track.map((p) => p.ele).filter((v) => typeof v === "number");
    nav.gainM = eles.length >= 2 ? elevationGainLoss(eles, 5).gain : null;
  }
  nav.lastPoint = { ...point, t: now };

  if (nav.mode === "route" && state.geometry.length > 1) {
    const near = nearestOnPath(point, state.geometry);
    nav.progressM = Math.max(nav.progressM, Math.min(near.progress, state.distanceM || near.progress));
    $("off-route").classList.toggle("hidden", near.distance <= 60);
  } else {
    $("off-route").classList.add("hidden");
  }
  updateNextTurn();
  updateNavDisplay();
}

async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator) nav.wakeLock = await navigator.wakeLock.request("screen");
  } catch { /* optional */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && nav.running) requestWakeLock();
});
window.addEventListener("beforeunload", (event) => {
  if (!nav.running) return;
  event.preventDefault();
  event.returnValue = "";
});

function setRecordingUi(running) {
  document.body.classList.toggle("nav-active", running);
  // Apply/remove heading-up rotation for the new recording state.
  // Layout needs the nav-active map height, so run after the class
  // toggle has taken effect.
  requestAnimationFrame(() => applyMapOrientation());
  document.body.classList.toggle("free-ride-active", running && nav.mode === "free");
  $("record-start-options").classList.toggle("hidden", running);
  $("nav-pause").classList.toggle("hidden", !running);
  $("nav-finish").classList.toggle("hidden", !running);
  if (!running) {
    $("next-turn").classList.add("hidden");
    $("off-route").classList.add("hidden");
  }
}

async function stopRecording() {
  nav.finishedElapsedMs = navElapsedMs();
  nav.running = false;
  setRecordingUi(false);
  setTimeout(() => map.invalidateSize(), 60);
  if (nav.watchId !== null) navigator.geolocation?.clearWatch(nav.watchId);
  nav.watchId = null;
  clearInterval(nav.timerId);
  nav.timerId = null;
  try { await nav.wakeLock?.release(); } catch { /* ignore */ }
  nav.wakeLock = null;
  nav.speedKmh = 0;
  nav.displayHeadingDeg = null; // arrow falls back to the raw heading
  updateMarkerArrow();
  nav.gpsMessage = "";
  $("nav-pause").textContent = "一時停止";
  updateNavDisplay();
}

function onPositionError(err) {
  const guidance = {
    1: "位置情報が許可されていません。ブラウザ／端末の設定で、このサイトの位置情報を許可してからもう一度開始してください。",
    2: "現在地を取得できません。空が見える場所で少し待ってください。記録は続いています。",
    3: "GPSの取得がタイムアウトしました。空が見える場所で少し待ってください。記録は続いています。",
  }[err.code] || `位置情報を取得できません（${err.message}）`;
  nav.gpsMessage = guidance;
  toast(guidance, 6000);
  // Permission denied before any fix: end the empty session instead of
  // leaving a timer running with no way to record.
  if (err.code === 1 && !nav.hasFix && nav.track.length === 0) {
    stopRecording();
    return;
  }
  updateNavDisplay();
}

function startRecording(mode) {
  if (nav.running) return;
  if (!navigator.geolocation) {
    toast("このブラウザでは位置情報が使えません。位置情報に対応したブラウザで開いてください。", 6000);
    return;
  }
  if (mode === "route" && state.geometry.length < 2) {
    toast("ナビするルートがまだありません。ルートを作成・計算するか、「記録開始」でフリーライドを記録してください。", 6000);
    return;
  }
  activateTab("nav");
  Object.assign(nav, {
    running: true, mode, manualPaused: false,
    startedAt: Date.now(), finishedElapsedMs: 0, lastTickAt: Date.now(),
    movingMs: 0, stoppedMs: 0, distanceM: 0, maxSpeedKmh: 0, speedKmh: 0,
    lastPoint: null, lastRawPoint: null, pausePrevPoint: null, track: [], progressM: 0,
    pauseDetector: new PauseResumeDetector(), lastSpeedKmh: 0, sampleFilter: new RideSampleFilter(),
    currentEle: null, headingDeg: null, gainM: null, hasFix: false, gpsMessage: "",
    headingSmoother: new HeadingSmoother(), displayHeadingDeg: null,
    rotationDeg: 0, compassDeg: 0, headingRefPoint: null,
    manualZoom: false, hasFollowed: false, programmaticZoom: false,
  });
  $("nav-zoom-auto").classList.add("hidden");
  setRecordingUi(true);
  window.scrollTo(0, 0);
  setTimeout(() => map.invalidateSize(), 60);
  trackCasing.setLatLngs([]);
  trackLine.setLatLngs([]);
  $("nav-pause").textContent = "一時停止";
  nav.watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
    enableHighAccuracy: true, maximumAge: 1000, timeout: 15000,
  });
  nav.timerId = setInterval(() => {
    const now = Date.now();
    const delta = now - nav.lastTickAt;
    nav.lastTickAt = now;
    if (nav.manualPaused || (nav.hasFix && isStoppedSpeed(nav.lastSpeedKmh))) nav.stoppedMs += delta;
    else nav.movingMs += delta;
    updateNavDisplay();
    if (rideNameModalMode === "finish" && !$("ride-name-modal").classList.contains("hidden")) {
      $("ride-name-modal-summary").textContent = finishRideSummary();
    }
  }, 500);
  requestWakeLock();
  updateNavDisplay();
  updateNextTurn();
  toast(mode === "free"
    ? "フリーライド記録を開始しました。画面操作は止まってからね"
    : "ナビを開始しました。画面操作は止まってからね");
}

$("free-start-route").addEventListener("click", () => startRecording("free"));
$("free-start").addEventListener("click", () => startRecording("free"));
$("nav-start").addEventListener("click", () => startRecording("route"));

$("nav-pause").addEventListener("click", () => {
  if (!nav.running) return;
  nav.manualPaused = !nav.manualPaused;
  nav.pauseDetector.reset();
  nav.pausePrevPoint = null;
  if (!nav.manualPaused) {
    // Re-anchor at the current position so movement during the pause is
    // not counted as a jump, distance or track segment.
    const anchor = nav.lastRawPoint
      ? { ...nav.lastRawPoint, t: Date.now(), speedKmh: 0 } : null;
    nav.sampleFilter.reset(anchor);
    nav.pauseDetector.reset();
    nav.pausePrevPoint = null;
    nav.gpsMessage = "";
  }
  $("nav-pause").textContent = nav.manualPaused ? "再開" : "一時停止";
  updateNavDisplay();
});

// Ride naming: the same bottom sheet names a ride when recording ends
// and renames an existing history entry later. The name is stored in both
// `name` and the legacy `routeName` field so older copies / GPX export /
// Firebase sync all see the same title.
let rideNameModalMode = "finish"; // "finish" | "rename"
let renameRideId = null;
let currentRideDetailId = null;

function rideDateLabel(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString("ja-JP", { month: "numeric", day: "numeric" });
}
function suggestedRideName(mode, startedAt) {
  const date = rideDateLabel(startedAt);
  if (mode === "free") return `${date} フリーライド`.trim();
  const routeName = $("route-name").value.trim() || state.routeName || "ルートナビ";
  return `${date} ${routeName}`.trim();
}
function suggestedNameForRide(ride) {
  const date = rideDateLabel(ride.startedAt);
  const fallback = rideTypeOf(ride) === "free" ? "フリーライド" : "ルートナビ";
  return `${date} ${fallback}`.trim();
}
function openRideNameModal({ mode, title, summary, name, cancelLabel, confirmLabel, note }) {
  rideNameModalMode = mode;
  $("ride-name-modal-title").textContent = title;
  $("ride-name-modal-summary").textContent = summary;
  $("ride-name-input").value = name;
  $("ride-name-cancel").textContent = cancelLabel;
  $("ride-name-confirm").textContent = confirmLabel;
  $("ride-name-confirm").disabled = false;
  $("ride-name-modal-note").textContent = note;
  $("ride-name-modal").classList.remove("hidden");
  setTimeout(() => {
    const input = $("ride-name-input");
    input.focus();
    input.select();
  }, 60);
}
function closeRideNameModal() {
  $("ride-name-modal").classList.add("hidden");
  renameRideId = null;
}
function finishRideSummary() {
  return [
    nav.mode === "free" ? "フリーライド記録を終了して履歴に保存します。" : "ナビを終了して履歴に保存します。",
    `距離 ${formatDistance(nav.distanceM)}`,
    `走行時間 ${formatDuration(nav.movingMs)} / 経過時間 ${formatDuration(navElapsedMs())}`,
    `平均 ${averageSpeedKmh(nav.distanceM, nav.movingMs).toFixed(1)} km/h / 最高 ${nav.maxSpeedKmh.toFixed(1)} km/h`,
    "「記録を続ける」を押すと、名前を付けずに記録へ戻ります。",
  ].join("\n");
}
function openFinishRideModal() {
  if (!nav.running || !$("ride-name-modal").classList.contains("hidden")) return;
  const summary = finishRideSummary();
  openRideNameModal({
    mode: "finish",
    title: "ライドに名前を付けて保存",
    summary,
    name: suggestedRideName(nav.mode, nav.startedAt),
    cancelLabel: "記録を続ける",
    confirmLabel: "名前を付けて保存",
    note: "名前は走行履歴の一覧・詳細に表示され、ログイン同期にも乗ります。あとから履歴の「名前を変更」でも直せます。",
  });
}
async function finishRecording(rideName) {
  if (!nav.running) return;
  const elapsedMs = navElapsedMs();
  const mode = nav.mode;
  const startedAt = nav.startedAt;
  const movingMs = nav.movingMs;
  const stoppedMs = nav.stoppedMs;
  const distanceM = nav.distanceM;
  const maxSpeedKmh = nav.maxSpeedKmh;
  const track = thinTrack(nav.track);
  await stopRecording();

  const { gain, loss } = elevationGainLoss(track.map((p) => p.ele), 5);
  const name = rideName.trim() || suggestedRideName(mode, startedAt);
  const ride = {
    id: newId("ride"),
    rideType: mode, // "free" | "route" (synced with the rest of the ride)
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    name,
    routeName: name,
    distanceM: Math.round(distanceM),
    movingMs: Math.round(movingMs),
    elapsedMs: Math.round(elapsedMs),
    stoppedMs: Math.round(stoppedMs),
    avgSpeedKmh: Math.round(averageSpeedKmh(distanceM, movingMs) * 10) / 10,
    maxSpeedKmh: Math.round(maxSpeedKmh * 10) / 10,
    gainM: Math.round(gain),
    lossM: Math.round(loss),
    plannedDistanceM: mode === "route" ? Math.round(state.distanceM || 0) : 0,
    memo: "",
    track,
    updatedAt: new Date().toISOString(),
  };
  if (ride.distanceM < 20 && ride.elapsedMs < 30000) {
    toast("短すぎるため履歴に保存しませんでした");
  } else {
    await db.put("rides", ride);
    syncManager.markDirty();
    toast(`「${name}」を保存しました: ${formatDistance(ride.distanceM)}・平均${ride.avgSpeedKmh}km/h・最高${ride.maxSpeedKmh}km/h`);
    activateTab("history");
  }
  updateNavDisplay();
}
async function openRenameRideModal(rideId) {
  const ride = await db.get("rides", rideId);
  if (!ride || ride.deleted) { toast("この走行履歴は見つかりませんでした"); return; }
  renameRideId = ride.id;
  openRideNameModal({
    mode: "rename",
    title: "ライドの名前を変更",
    summary: `${new Date(ride.startedAt).toLocaleString("ja-JP")}・${formatDistance(ride.distanceM)}・平均${ride.avgSpeedKmh}km/h・最高${ride.maxSpeedKmh}km/h`,
    name: rideTitle(ride),
    cancelLabel: "キャンセル",
    confirmLabel: "名前を変更",
    note: "変更した名前は走行履歴の一覧・詳細に表示され、ログイン同期で他の端末にも反映されます。",
  });
}
async function renameRide(rideId, rideName) {
  const ride = await db.get("rides", rideId);
  if (!ride || ride.deleted) { toast("この走行履歴は見つかりませんでした"); return false; }
  const name = rideName.trim() || suggestedNameForRide(ride);
  ride.name = name;
  ride.routeName = name;
  // Advancing updatedAt puts the rename into the normal sync merge, so
  // it wins over older copies on other devices.
  Object.assign(ride, touchSyncRecord(ride));
  await db.put("rides", ride);
  syncManager.markDirty();
  await renderHistory();
  if (currentRideDetailId === ride.id) renderRideDetail(ride, { scroll: false });
  toast(`名前を「${name}」に変更しました`);
  return true;
}

$("nav-finish").addEventListener("click", openFinishRideModal);
$("ride-name-cancel").addEventListener("click", closeRideNameModal);
$("ride-name-modal").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeRideNameModal();
});
$("ride-name-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("ride-name-confirm").click();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("ride-name-modal").classList.contains("hidden")) closeRideNameModal();
});
$("ride-name-confirm").addEventListener("click", async () => {
  const button = $("ride-name-confirm");
  if (button.disabled) return;
  button.disabled = true;
  const name = $("ride-name-input").value;
  try {
    if (rideNameModalMode === "rename") {
      const rideId = renameRideId;
      closeRideNameModal();
      if (rideId) await renameRide(rideId, name);
    } else {
      closeRideNameModal();
      await finishRecording(name);
    }
  } finally {
    button.disabled = false;
  }
});

// ---------------- History ----------------
function rideTypeOf(ride) {
  if (ride.rideType === "free" || ride.rideType === "route") return ride.rideType;
  // Rides saved before v18 have no rideType; a planned distance means
  // they were route navigation, otherwise treat them as plain rides.
  return ride.plannedDistanceM > 0 ? "route" : "free";
}
function rideTitle(ride) {
  return ride.name || ride.routeName || (rideTypeOf(ride) === "free" ? "フリーライド" : "ルートナビ");
}
function rideTypeBadge(ride) {
  return rideTypeOf(ride) === "free"
    ? '<span class="ride-type-badge">フリーライド</span>'
    : '<span class="ride-type-badge route">ルートナビ</span>';
}
function downloadRideGpx(ride) {
  const name = rideTitle(ride);
  const fileName = name.replace(/[\\/:*?"<>|]/g, "-").slice(0, 60) || "ride";
  download(`${fileName}-${ride.startedAt.slice(0, 10)}.gpx`,
    toGpx({ name, points: ride.track || [], track: true }), "application/gpx+xml");
}

async function renderHistory() {
  const rides = visibleSyncRecords(await db.all("rides")).sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
  if (currentRideDetailId && !rides.some((ride) => ride.id === currentRideDetailId)) {
    closeRideDetail();
  }
  const { total, months } = summarizeRides(rides);
  const thisMonth = months.find((m) => m.month === new Date().toISOString().slice(0, 7));
  $("history-summary").innerHTML = `
    <div><span class="stat-label">合計距離</span><span class="stat-value">${formatDistance(total.distanceM)}</span></div>
    <div><span class="stat-label">今月の距離</span><span class="stat-value">${formatDistance(thisMonth?.distanceM || 0)}</span></div>
    <div><span class="stat-label">合計獲得標高</span><span class="stat-value">${Math.round(total.gainM)} m</span></div>
    <div><span class="stat-label">走行回数</span><span class="stat-value">${total.count} 回</span></div>`;

  $("ride-list").innerHTML = rides.length
    ? rides.map((r) => `
      <li><div class="card-row">
        <span class="card-main">${rideTypeBadge(r)}<strong>${esc(rideTitle(r))}</strong>
          <span class="sub">${new Date(r.startedAt).toLocaleString("ja-JP")}・${formatDistance(r.distanceM)}・走行${formatDuration(r.movingMs)}・平均${r.avgSpeedKmh}km/h・最高${r.maxSpeedKmh}km/h・獲得${r.gainM}m</span></span>
        <span class="card-actions">
          <button class="btn small-btn" data-ride-detail="${r.id}">詳細</button>
          <button class="btn small-btn" data-ride-rename="${r.id}">名前を変更</button>
          <button class="btn small-btn" data-ride-gpx="${r.id}">GPX</button>
          <button class="btn small-btn danger" data-ride-delete="${r.id}">削除</button>
        </span>
      </div></li>`).join("")
    : `<li>走行履歴はまだありません。ルートなしの「記録開始（フリーライド）」やルートナビで走って「終了して保存」すると、軌跡・距離・最高速度などがここに残ります。</li>`;

  $("ride-list").querySelectorAll("[data-ride-detail]").forEach((b) => b.addEventListener("click", async () => {
    const ride = await db.get("rides", b.dataset.rideDetail);
    if (ride) renderRideDetail(ride);
  }));
  $("ride-list").querySelectorAll("[data-ride-rename]").forEach((b) => b.addEventListener("click", () => {
    void openRenameRideModal(b.dataset.rideRename);
  }));
  $("ride-list").querySelectorAll("[data-ride-gpx]").forEach((b) => b.addEventListener("click", async () => {
    const ride = await db.get("rides", b.dataset.rideGpx);
    if (ride) downloadRideGpx(ride);
  }));
  $("ride-list").querySelectorAll("[data-ride-delete]").forEach((b) => b.addEventListener("click", async () => {
    await db.put("rides", makeSyncTombstone(b.dataset.rideDelete));
    syncManager.markDirty();
    if (currentRideDetailId === b.dataset.rideDelete) closeRideDetail();
    renderHistory();
  }));
}

function destroyRideDetailMap() {
  rideDetailMapGeneration++;
  if (rideDetailMap) {
    rideDetailMap.remove();
    rideDetailMap = null;
  }
  rideDetailBaseLayer = null;
  rideDetailBaseKind = null;
  rideDetailStyleName = null;
  rideDetailTrackData = null;
}

function closeRideDetail() {
  destroyRideDetailMap();
  currentRideDetailId = null;
  const box = $("ride-detail");
  box.classList.add("hidden");
  box.innerHTML = "";
}

function fitRideDetailMap() {
  if (!rideDetailMap || !rideDetailTrackData?.points.length) return;
  rideDetailMap.invalidateSize({ pan: false });
  const { points, bounds, isSinglePoint } = rideDetailTrackData;
  const degenerate = !bounds || (bounds.minLat === bounds.maxLat && bounds.minLon === bounds.maxLon);
  if (isSinglePoint || degenerate) {
    rideDetailMap.setView([points[0].lat, points[0].lon], 15);
    return;
  }
  rideDetailMap.fitBounds(
    [[bounds.minLat, bounds.minLon], [bounds.maxLat, bounds.maxLon]],
    { padding: [28, 28], maxZoom: 16 },
  );
}

async function addRideDetailBaseMap(generation) {
  const detailMap = rideDetailMap;
  if (!detailMap || generation !== rideDetailMapGeneration) return;
  if (rideDetailBaseLayer) {
    detailMap.removeLayer(rideDetailBaseLayer);
    rideDetailBaseLayer = null;
  }
  const isCurrent = () => generation === rideDetailMapGeneration && rideDetailMap === detailMap;
  const addRaster = () => {
    if (!isCurrent()) return;
    if (rideDetailBaseLayer) detailMap.removeLayer(rideDetailBaseLayer);
    rideDetailBaseLayer = createRasterBaseLayer().addTo(detailMap);
    rideDetailBaseKind = "raster";
    rideDetailStyleName = null;
    rideDetailBaseLayer.bringToBack();
  };
  // Mirror the main map's current choice: standard/pale vector, or the
  // raster fallback. The track is already drawn, so a slow style fetch
  // never leaves the detail looking empty.
  if (baseKind === "raster") {
    addRaster();
    return;
  }
  try {
    if (!L.maplibreGL || !window.maplibregl) throw new Error("MapLibre unavailable");
    const style = await loadMapStyle(mapStyleName);
    if (!isCurrent()) return;
    const layer = createVectorBaseLayer(style).addTo(detailMap);
    rideDetailBaseLayer = layer;
    rideDetailBaseKind = "vector";
    rideDetailStyleName = mapStyleName;
    layer.bringToBack();
    const glMap = layer.getMaplibreMap?.();
    if (!glMap) throw new Error("MapLibre map unavailable");
    attachShieldImages(glMap);
    const ok = await watchGlMap(glMap, isCurrent);
    if (!isCurrent()) return;
    if (!ok) addRaster();
  } catch (err) {
    console.warn("Ride detail basemap unavailable; using raster fallback", err);
    addRaster();
  }
}

function refreshRideDetailBaseMap() {
  if (!rideDetailMap) return;
  const generation = ++rideDetailMapGeneration;
  fitRideDetailMap();
  void addRideDetailBaseMap(generation);
}

function rideTrackMarker(point, label, className) {
  return L.marker([point.lat, point.lon], {
    keyboard: false,
    icon: L.divIcon({
      className: "",
      html: `<div class="ride-track-marker ${className}">${label}</div>`,
      iconSize: [54, 28],
      iconAnchor: [27, 14],
    }),
  }).bindPopup(label === "スタート" ? "スタート地点" : "ゴール地点");
}

function initRideDetailMap(trackData) {
  const el = $("ride-track-map");
  if (!el || !trackData.points.length) return;
  const generation = ++rideDetailMapGeneration;
  rideDetailTrackData = trackData;
  const detailMap = L.map(el, {
    center: [trackData.start.lat, trackData.start.lon],
    zoom: 15,
    minZoom: 8,
    maxZoom: 19,
    zoomControl: true,
    scrollWheelZoom: false, // page scrolling stays predictable on desktop
  });
  rideDetailMap = detailMap;
  detailMap.zoomControl.setPosition("bottomleft");
  detailMap.attributionControl.setPrefix(false);
  detailMap.attributionControl.addAttribution(MAP_ATTRIBUTION);

  const latlngs = trackData.points.map((point) => [point.lat, point.lon]);
  if (trackData.hasTrack) {
    L.polyline(latlngs, { color: "#ffffff", weight: 8, opacity: 0.95 }).addTo(detailMap);
    L.polyline(latlngs, { color: "#ef6c00", weight: 5, opacity: 0.95 }).addTo(detailMap);
  }
  rideTrackMarker(trackData.start, "スタート", "start").addTo(detailMap);
  if (!trackData.isSinglePoint) {
    rideTrackMarker(trackData.goal, "ゴール", "goal").addTo(detailMap);
  }

  void addRideDetailBaseMap(generation);
  // The detail is inserted and scrolled into view in the same turn; fit
  // after layout settles so the whole track is visible on phones too.
  requestAnimationFrame(() => {
    if (generation === rideDetailMapGeneration) fitRideDetailMap();
  });
  setTimeout(() => {
    if (generation === rideDetailMapGeneration) fitRideDetailMap();
  }, 120);
}

window.addEventListener("resize", () => {
  rideDetailMap?.invalidateSize({ pan: false });
});

function renderRideDetail(ride, { scroll = true } = {}) {
  destroyRideDetailMap();
  currentRideDetailId = ride.id;
  const box = $("ride-detail");
  const trackData = rideTrackMapData(ride.track);
  const trackNote = trackData.isSinglePoint
    ? "軌跡の記録が1点だけのため、スタート地点だけを表示しています。"
    : ride.cloudTrackThinned
      ? `同期用に間引かれた軌跡（${trackData.points.length}点）で表示しています。`
      : `記録した軌跡（${trackData.points.length}点）を表示しています。`;
  const trackMapHtml = trackData.points.length
    ? `<div id="ride-track-map" class="ride-track-map" role="img" aria-label="${esc(rideTitle(ride))}の走行ルート地図"></div>
       <div class="ride-track-legend" aria-hidden="true">
         <span><i class="ride-track-swatch"></i>走ったルート</span>
         <span><i class="ride-track-dot start"></i>スタート</span>
         ${trackData.isSinglePoint ? "" : '<span><i class="ride-track-dot goal"></i>ゴール</span>'}
       </div>
       <p class="note">${trackNote}</p>`
    : `<div class="ride-track-empty">このライドには地図に表示できる軌跡がありません。</div>`;
  box.classList.remove("hidden");
  box.innerHTML = `
    <div class="ride-detail-head">
      <h2>${rideTypeBadge(ride)}${esc(rideTitle(ride))} の詳細</h2>
      <button id="ride-detail-close" class="btn small-btn" type="button">閉じる</button>
    </div>
    <p class="note">${new Date(ride.startedAt).toLocaleString("ja-JP")} 開始${ride.memo ? `・メモ: ${esc(ride.memo)}` : ""}</p>
    <section class="ride-track-map-section" aria-label="走ったルート">
      <h3>走ったルート</h3>
      ${trackMapHtml}
    </section>
    <div class="stats-card">
      <div><span class="stat-label">距離</span><span class="stat-value">${formatDistance(ride.distanceM)}</span></div>
      <div><span class="stat-label">走行時間</span><span class="stat-value">${formatDuration(ride.movingMs)}</span></div>
      <div><span class="stat-label">経過時間</span><span class="stat-value">${formatDuration(ride.elapsedMs)}</span></div>
      <div><span class="stat-label">停止時間</span><span class="stat-value">${formatDuration(ride.stoppedMs)}</span></div>
      <div><span class="stat-label">平均速度</span><span class="stat-value">${ride.avgSpeedKmh} km/h</span></div>
      <div><span class="stat-label">最高速度</span><span class="stat-value">${ride.maxSpeedKmh} km/h</span></div>
      <div><span class="stat-label">獲得標高</span><span class="stat-value">上り ${ride.gainM} m / 下り ${ride.lossM} m</span></div>
      <div><span class="stat-label">記録の種類</span><span class="stat-value">${rideTypeOf(ride) === "free" ? "フリーライド（ルートなし）" : "ルートナビ"}</span></div>
      <div><span class="stat-label">計画距離</span><span class="stat-value">${ride.plannedDistanceM ? formatDistance(ride.plannedDistanceM) : "--"}</span></div>
    </div>
    <p class="note">速度（km/h）</p>
    <canvas id="ride-speed-chart" class="chart" height="100"></canvas>
    <p class="note">標高（m、GPS取得分）</p>
    <canvas id="ride-ele-chart" class="chart" height="100"></canvas>
    <div class="search-row ride-detail-actions" style="margin-top:10px">
      <input id="ride-memo" type="text" placeholder="メモ" value="${esc(ride.memo || "")}">
      <button id="ride-rename" class="btn">名前を変更</button>
      <button id="ride-memo-save" class="btn primary">メモ保存</button>
      <button id="ride-detail-gpx" class="btn">GPX書き出し</button>
    </div>`;
  drawSeriesChart($("ride-speed-chart"), (ride.track || []).map((p) => p.speedKmh), "#1565c0");
  drawSeriesChart($("ride-ele-chart"), (ride.track || []).map((p) => p.ele), "#039be5");
  initRideDetailMap(trackData);
  $("ride-detail-close").addEventListener("click", closeRideDetail);
  $("ride-memo-save").addEventListener("click", async () => {
    ride.memo = $("ride-memo").value;
    Object.assign(ride, touchSyncRecord(ride));
    await db.put("rides", ride);
    syncManager.markDirty();
    toast("メモを保存しました");
  });
  $("ride-rename").addEventListener("click", () => { void openRenameRideModal(ride.id); });
  $("ride-detail-gpx").addEventListener("click", () => downloadRideGpx(ride));
  if (scroll) box.scrollIntoView({ behavior: "smooth" });
}

function drawSeriesChart(canvas, values, color) {
  if (!canvas) return;
  const vals = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 640;
  const height = 100;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  if (vals.length < 2) {
    ctx.fillStyle = "#607d8b";
    ctx.font = "13px sans-serif";
    ctx.fillText("データがありません", 10, 24);
    return;
  }
  const min = Math.min(...vals), max = Math.max(...vals);
  const pad = 8;
  ctx.beginPath();
  values.forEach((v, i) => {
    if (typeof v !== "number") return;
    const x = pad + (i / Math.max(1, values.length - 1)) * (width - pad * 2);
    const y = height - pad - ((v - min) / Math.max(0.1, max - min)) * (height - pad * 2);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = "#607d8b";
  ctx.font = "11px sans-serif";
  ctx.fillText(`最大 ${Math.round(max * 10) / 10}`, pad + 2, 14);
  ctx.fillText(`最小 ${Math.round(min * 10) / 10}`, pad + 2, height - 4);
}

// ---------------- Export / import all data ----------------
$("export-json-btn").addEventListener("click", async () => {
  const data = {
    app: "roadbike-route-navi", version: 1, exportedAt: new Date().toISOString(),
    routes: await db.all("routes"), rides: await db.all("rides"), checks: await db.all("checks"),
  };
  download("roadbike-route-navi-backup.json", JSON.stringify(data, null, 2), "application/json");
});

$("import-json").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = ""; // allow re-selecting the same file after an error
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    toast(`「${file.name}」はJSONファイルではないようです。このアプリで書き出したバックアップJSONを選んでください`, 5000);
    return;
  }
  const stores = ["routes", "rides", "checks"];
  if (!data || typeof data !== "object" || !stores.some((k) => Array.isArray(data[k]))) {
    toast("このJSONにはルート・履歴・歩道チェックのデータが入っていませんでした", 5000);
    return;
  }
  try {
    let count = 0;
    for (const store of stores) {
      const imported = (Array.isArray(data[store]) ? data[store] : []).filter((row) => row && row.id);
      count += imported.length;
      const merged = mergeSyncRecords(await db.all(store), imported);
      for (const row of merged) await db.put(store, row);
    }
    syncManager.markDirty();
    state.checks = visibleSyncRecords(await db.all("checks"));
    renderChecks();
    renderSavedRoutes();
    renderHistory();
    toast(`読み込みました（${count}件）`);
  } catch {
    toast("JSONを読み込めませんでした", 5000);
  }
});

// ---------------- Settings / data indicator ----------------
function sessionBytes() {
  let resourceBytes = 0;
  try {
    for (const entry of performance.getEntriesByType("resource")) {
      resourceBytes += entry.transferSize || 0;
    }
  } catch { /* ignore */ }
  return Math.max(netStats.bytes, resourceBytes);
}

function updateNetIndicator() {
  const kb = sessionBytes() / 1024;
  const label = kb < 1024 ? `${Math.round(kb)} KB` : `${(kb / 1024).toFixed(2)} MB`;
  $("net-indicator").textContent = `通信目安 ${label}`;
  const sessionEl = $("session-data");
  if (sessionEl) sessionEl.textContent = label;
  const hitsEl = $("cache-hits");
  if (hitsEl) hitsEl.textContent = `${netStats.cacheHits} 回`;
}
setInterval(updateNetIndicator, 5000);

async function renderSettings() {
  updateNetIndicator();
  try {
    const est = await navigator.storage?.estimate();
    $("storage-usage").textContent = est?.usage ? `${(est.usage / 1024 / 1024).toFixed(2)} MB` : "--";
  } catch { /* ignore */ }
}

function applyDataSaver() {
  // Zoom stays available to 19 even with the data saver on: the vector
  // tiles end at z14 and are overzoomed locally, and the raster fallback
  // overzooms its z18 tiles, so a deeper zoom fetches no extra detail.
  map.setMaxZoom(19);
}

$("data-saver").addEventListener("change", async (e) => {
  state.dataSaver = e.target.checked;
  await setSetting("dataSaver", state.dataSaver);
  applyDataSaver();
  toast(state.dataSaver ? "データ節約モード ON" : "データ節約モード OFF");
});

let syncAuthMode = "login"; // "login" | "register"
function setSyncAuthMode(mode) {
  syncAuthMode = mode;
  const register = mode === "register";
  $("sync-mode-login").classList.toggle("primary", !register);
  $("sync-mode-register").classList.toggle("primary", register);
  $("sync-mode-login").setAttribute("aria-pressed", String(!register));
  $("sync-mode-register").setAttribute("aria-pressed", String(register));
  $("sync-password").autocomplete = register ? "new-password" : "current-password";
  $("sync-password").minLength = register ? 8 : 1;
  $("sync-password-confirm-field").classList.toggle("hidden", !register);
  $("sync-password-confirm").required = register;
  $("sync-register-note").classList.toggle("hidden", !register);
  $("sync-email-submit").textContent = register ? "新規登録（アカウント作成）" : "ログイン";
}
$("sync-mode-login").addEventListener("click", () => setSyncAuthMode("login"));
$("sync-mode-register").addEventListener("click", () => setSyncAuthMode("register"));
setSyncAuthMode("login");

$("sync-email-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = $("sync-email").value.trim();
  const password = $("sync-password").value;
  if (syncAuthMode === "register") {
    if (password.length < 8) { toast("パスワードは8文字以上にしてください。"); return; }
    if (password !== $("sync-password-confirm").value) {
      toast("確認用パスワードが一致しません。もう一度入力してください。");
      return;
    }
  }
  const ok = syncAuthMode === "register"
    ? await syncManager.registerWithEmail(email, password)
    : await syncManager.loginWithEmail(email, password);
  if (ok) {
    // Never keep the password in the page after a successful sign-in.
    $("sync-password").value = "";
    $("sync-password-confirm").value = "";
  }
});
$("sync-reset-btn").addEventListener("click", async () => {
  await syncManager.sendPasswordReset($("sync-email").value.trim());
});
$("sync-login-btn").addEventListener("click", () => { void syncManager.login().catch(() => {}); });
$("sync-now-btn").addEventListener("click", () => { void syncManager.syncNow(); });
$("sync-logout-btn").addEventListener("click", () => { void syncManager.logout(); });

$("clear-cache-btn").addEventListener("click", async () => {
  await db.clear("apiCache");
  toast("検索・ルート・標高などの取得キャッシュを消しました");
});

$("clear-tiles-btn").addEventListener("click", async () => {
  if ("caches" in window) {
    for (const name of await caches.keys()) {
      if (name.includes("tiles")) await caches.delete(name);
    }
  }
  toast("地図タイルのキャッシュを消しました");
});

// ---------------- Init ----------------
async function init() {
  state.avgSpeedKmh = await getSetting("avgSpeedKmh", 20);
  $("avg-speed").value = String(state.avgSpeedKmh);
  nav.headingUp = await getSetting("headingUp", true);
  updateCompass();
  state.dataSaver = await getSetting("dataSaver", true);
  $("data-saver").checked = state.dataSaver;
  applyDataSaver();
  state.checks = visibleSyncRecords(await db.all("checks"));
  renderInsertMode();
  renderEditingRoute();
  renderWaypoints();
  renderChecks();
  renderSavedRoutes();
  renderHistory();
  updateNavDisplay();
  updateNetIndicator();
  void syncManager.init();
  await checkShareHash();
  if ("serviceWorker" in navigator) {
    // Force an update check on every launch (bypassing the HTTP cache for
    // sw.js) and reload once when a new service worker takes over, so a
    // published fix reaches the phone without manual cache clearing.
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloading) return; // first install: no reload
      try {
        const last = Number(sessionStorage.getItem("sw-auto-reload-at")) || 0;
        if (Date.now() - last < 60000) return; // loop guard
        sessionStorage.setItem("sw-auto-reload-at", String(Date.now()));
      } catch { /* sessionStorage unavailable: reload anyway, once */ }
      reloading = true;
      location.reload();
    });
    try {
      const registration = await navigator.serviceWorker.register("sw.js", { updateViaCache: "none" });
      registration.update().catch(() => {});
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) registration.update().catch(() => {});
      });
    } catch { /* http local dev etc. */ }
  }
}
init();
