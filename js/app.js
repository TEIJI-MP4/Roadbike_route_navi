// UI + map + navigation. Pure calculations live in core.js,
// network access in api.js, persistence in db.js.
import {
  TARGET_BBOX, haversine, pathDistance, bearing, inTargetBbox,
  sampleAlongPath, elevationGainLoss, nearestOnPath, AutoPause, averageSpeedKmh,
  summarizeRides, thinTrack, toGpx, parseGpx, formatDistance, formatDuration,
  turnLabel, turnArrow, estimateDurationS, compassLabel, snapThresholdM,
} from "./core.js";
import { db, newId, getSetting, setSetting } from "./db.js";
import { searchPlaces, snapToRoad, routeWaypoints, fetchPois, fetchElevation, streetViewUrl, netStats } from "./api.js";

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

// ---------------- State ----------------
const state = {
  mode: "waypoint", // "waypoint" | "check"
  waypoints: [], // {lat, lon, name}
  geometry: [], // routed polyline [{lat, lon}]
  steps: [], // maneuvers {lat, lon, type, modifier, name, alongM}
  distanceM: 0,
  durationS: 0,
  elevationProfile: null,
  pois: [],
  checks: [],
  routeName: "",
  undoStack: [],
  dataSaver: true,
  avgSpeedKmh: 20,
  fullscreen: false,
};

function snapshot() {
  state.undoStack.push(JSON.stringify({
    waypoints: state.waypoints, geometry: state.geometry, steps: state.steps,
    distanceM: state.distanceM, durationS: state.durationS, elevationProfile: state.elevationProfile,
  }));
  if (state.undoStack.length > 30) state.undoStack.shift();
}

function invalidateRoute() {
  state.geometry = [];
  state.steps = [];
  state.distanceM = 0;
  state.durationS = 0;
  state.elevationProfile = null;
  state.pois = [];
  $("poi-section").classList.add("hidden");
  renderRouteStats();
  drawRouteLine();
}

// ---------------- Map ----------------
const map = L.map("map", {
  center: [35.32, 136.95],
  zoom: 9,
  minZoom: 8,
  maxZoom: 17,
  maxBounds: [[TARGET_BBOX.minLat - 0.15, TARGET_BBOX.minLon - 0.15], [TARGET_BBOX.maxLat + 0.15, TARGET_BBOX.maxLon + 0.15]],
  zoomControl: true,
});
const tileLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18,
  detectRetina: false, // retina tiles double data use; keep off
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

const routeLine = L.polyline([], { color: "#0b6e4f", weight: 5, opacity: 0.9 }).addTo(map);
const trackLine = L.polyline([], { color: "#1d7fd1", weight: 4, opacity: 0.85 }).addTo(map);
const waypointLayer = L.layerGroup().addTo(map);
const poiLayer = L.layerGroup().addTo(map);
const checkLayer = L.layerGroup().addTo(map);
let currentMarker = null;

function drawRouteLine() {
  routeLine.setLatLngs(state.geometry.map((p) => [p.lat, p.lon]));
}

function renderWaypoints() {
  waypointLayer.clearLayers();
  state.waypoints.forEach((wp, i) => {
    const cls = i === 0 ? "wp-icon start" : i === state.waypoints.length - 1 && i > 0 ? "wp-icon goal" : "wp-icon";
    const marker = L.marker([wp.lat, wp.lon], {
      draggable: true,
      icon: L.divIcon({ className: "", html: `<div class="${cls}">${i + 1}</div>`, iconSize: [28, 28], iconAnchor: [14, 14] }),
    }).addTo(waypointLayer);
    marker.on("dragstart", () => snapshot());
    marker.on("dragend", async () => {
      const ll = marker.getLatLng();
      const snapped = await snapPoint({ lat: ll.lat, lon: ll.lng }, snapThresholdM(map.getZoom()));
      if (!snapped) { renderWaypoints(); return; } // revert to previous spot
      state.waypoints[i] = { ...state.waypoints[i], lat: snapped.lat, lon: snapped.lon };
      invalidateRoute();
      renderWaypoints();
    });
  });

  const list = $("waypoint-list");
  list.innerHTML = state.waypoints.length
    ? state.waypoints.map((wp, i) => `
      <li><div class="row">
        <span class="grow"><strong>${i + 1}.</strong> ${esc(wp.name || "地図上の地点")}
          <span class="sub">${wp.lat.toFixed(5)}, ${wp.lon.toFixed(5)}</span></span>
        <button class="btn small-btn" data-focus-wp="${i}">地図</button>
        <a class="btn small-btn" target="_blank" rel="noopener" href="${streetViewUrl(wp)}">ストリートビュー</a>
        <button class="btn small-btn danger" data-delete-wp="${i}">削除</button>
      </div></li>`).join("")
    : `<li>まだ経由地がありません。地図をタップするか、場所を検索してください。</li>`;
  list.querySelectorAll("[data-delete-wp]").forEach((b) => b.addEventListener("click", () => {
    snapshot();
    state.waypoints.splice(Number(b.dataset.deleteWp), 1);
    invalidateRoute();
    renderWaypoints();
  }));
  list.querySelectorAll("[data-focus-wp]").forEach((b) => b.addEventListener("click", () => {
    const wp = state.waypoints[Number(b.dataset.focusWp)];
    map.setView([wp.lat, wp.lon], Math.max(map.getZoom(), 15));
  }));
}

// Pins must land on a rideable road: snap via OSRM nearest, refuse when the
// tapped point is too far from any road. Never place a pin off-road, and
// ignore rapid repeat taps while a snap request is in flight.
let snapInFlight = false;
async function snapPoint(point, maxSnapM) {
  if (!inTargetBbox(point)) {
    toast("対象範囲は岐阜県・愛知県です。その地点は追加できません");
    return null;
  }
  if (snapInFlight) { toast("道を確認中です。少し待ってね"); return null; }
  snapInFlight = true;
  try {
    const snapped = await snapToRoad(point);
    if (!inTargetBbox(snapped)) {
      toast("対象範囲は岐阜県・愛知県です。その地点は追加できません");
      return null;
    }
    if (snapped.distance > maxSnapM) {
      toast(`道から約${Math.round(snapped.distance)}m離れています。道の近くをタップしてください`);
      return null;
    }
    return snapped;
  } catch (err) {
    toast(err.message || "道を確認できませんでした");
    return null;
  } finally {
    snapInFlight = false;
    updateNetIndicator();
  }
}

async function addWaypoint(point, name = "", maxSnapM = snapThresholdM(map.getZoom())) {
  const snapped = await snapPoint(point, maxSnapM);
  if (!snapped) return false;
  snapshot();
  state.waypoints.push({ lat: snapped.lat, lon: snapped.lon, name: name || snapped.name || "" });
  invalidateRoute();
  renderWaypoints();
  return true;
}

map.on("click", async (e) => {
  const point = { lat: e.latlng.lat, lon: e.latlng.lng };
  if (state.mode === "check") {
    if (!inTargetBbox(point)) { toast("対象範囲は岐阜県・愛知県です"); return; }
    const check = { id: newId("check"), ...point, status: "unknown", memo: "", createdAt: new Date().toISOString() };
    await db.put("checks", check);
    state.checks.push(check);
    renderChecks();
    toast("歩道チェック地点を追加しました");
    return;
  }
  await addWaypoint(point);
});

// ---------------- Tabs / modes ----------------
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab.dataset.tab}`));
    if (tab.dataset.tab === "history") renderHistory();
    if (tab.dataset.tab === "settings") renderSettings();
    setTimeout(() => map.invalidateSize(), 50);
  });
});

function setMode(mode) {
  state.mode = mode;
  $("mode-waypoint").classList.toggle("active", mode === "waypoint");
  $("mode-check").classList.toggle("active", mode === "check");
  document.querySelectorAll("[data-mode-btn]").forEach((b) =>
    b.classList.toggle("active", b.dataset.modeBtn === mode));
  const hint = mode === "waypoint"
    ? "道の近くをタップして経由地を追加（ピンは道の上に置かれます）"
    : "地図をタップして歩道チェック地点を追加";
  $("map-hint").textContent = hint;
  $("fs-hint").textContent = hint;
}
$("mode-waypoint").addEventListener("click", () => setMode("waypoint"));
$("mode-check").addEventListener("click", () => setMode("check"));
document.querySelectorAll("[data-mode-btn]").forEach((b) =>
  b.addEventListener("click", () => setMode(b.dataset.modeBtn)));

function doUndo() {
  const prev = state.undoStack.pop();
  if (!prev) { toast("戻せる操作がありません"); return; }
  Object.assign(state, JSON.parse(prev));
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
}
$("fullscreen-btn").addEventListener("click", () => setMapFullscreen(true));
$("fs-exit").addEventListener("click", () => setMapFullscreen(false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.fullscreen) setMapFullscreen(false);
});

$("clear-btn").addEventListener("click", () => {
  snapshot();
  state.waypoints = [];
  invalidateRoute();
  renderWaypoints();
});

$("reverse-btn").addEventListener("click", () => {
  if (state.waypoints.length < 2) return;
  snapshot();
  state.waypoints.reverse();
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
        <li><div class="row">
          <span class="grow"><strong>${esc(r.name)}</strong><span class="sub">${esc(r.displayName)}</span></span>
          <button class="btn small-btn primary" data-add-result="${i}">経由地に追加</button>
        </div></li>`).join("")
      : `<li>岐阜県・愛知県の中で見つかりませんでした。別の名前で試してください。</li>`;
    list.querySelectorAll("[data-add-result]").forEach((b) => b.addEventListener("click", async () => {
      const r = results[Number(b.dataset.addResult)];
      b.disabled = true;
      try {
        if (await addWaypoint(r, r.name, 250)) map.setView([r.lat, r.lon], Math.max(map.getZoom(), 14));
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
  if (!has) { $("elevation-chart").classList.add("hidden"); return; }
  $("stat-distance").textContent = formatDistance(state.distanceM);
  state.durationS = estimateDurationS(state.distanceM, state.avgSpeedKmh);
  $("stat-duration-label").textContent = `目安時間（平均${state.avgSpeedKmh}km/h・停止時間除く）`;
  $("stat-duration").textContent = formatDuration(state.durationS * 1000);
  if (state.elevationProfile) {
    const { gain, loss, min, max } = elevationGainLoss(state.elevationProfile.map((p) => p.ele));
    $("stat-gain").textContent = `↑${Math.round(gain)} m / ↓${Math.round(loss)} m`;
    $("stat-ele-range").textContent = min === null ? "--" : `${Math.round(min)}〜${Math.round(max)} m`;
  } else {
    $("stat-gain").textContent = "未取得";
    $("stat-ele-range").textContent = "未取得";
  }
}

// One OSRM request for all waypoints, then elevation in the same flow.
// Area limiting is the bbox check on every pin (snap/search/current) plus
// prefecture filtering of search results; the old per-waypoint reverse
// geocoding (1.1s apart, no timeout) is gone.
async function doCalc() {
  if (state.waypoints.length < 2) { toast("経由地を2つ以上置いてください"); return; }
  await withBusy([$("calc-btn"), $("fs-calc")], "ルート計算中…", async (setLabel) => {
    const style = $("route-style").value;
    if (style === "straight") {
      state.geometry = state.waypoints.map((w) => ({ lat: w.lat, lon: w.lon }));
      state.distanceM = pathDistance(state.geometry);
      state.steps = buildStraightSteps(state.waypoints);
    } else {
      const route = await routeWaypoints(state.waypoints);
      state.geometry = route.geometry;
      state.steps = route.steps;
      state.distanceM = route.distance;
      if (route.fromCache) toast("保存済みルートを再利用しました（通信なし）");
    }
    state.durationS = estimateDurationS(state.distanceM, state.avgSpeedKmh);
    state.elevationProfile = null;
    state.pois = [];
    $("poi-section").classList.add("hidden");
    drawRouteLine();
    renderRouteStats();
    map.fitBounds(routeLine.getBounds(), { padding: [30, 30] });

    setLabel("標高取得中…");
    try {
      const { profile } = await fetchElevation(state.geometry);
      state.elevationProfile = profile;
      renderRouteStats();
      drawElevationChart(profile);
    } catch (err) {
      console.error(err);
      toast("標高は取得できませんでした（ルートは表示しています）");
    }
  });
}
$("calc-btn").addEventListener("click", doCalc);
$("fs-calc").addEventListener("click", doCalc);

$("avg-speed").addEventListener("change", async (e) => {
  state.avgSpeedKmh = Number(e.target.value) || 20;
  await setSetting("avgSpeedKmh", state.avgSpeedKmh);
  renderRouteStats();
});

function buildStraightSteps(waypoints) {
  const steps = [];
  let along = 0;
  for (let i = 0; i < waypoints.length; i++) {
    if (i > 0) along += haversine(waypoints[i - 1], waypoints[i]);
    let modifier = "straight";
    if (i > 0 && i < waypoints.length - 1) {
      const turn = ((bearing(waypoints[i], waypoints[i + 1]) - bearing(waypoints[i - 1], waypoints[i]) + 540) % 360) - 180;
      modifier = turn < -25 ? "left" : turn > 25 ? "right" : "straight";
    }
    steps.push({
      lat: waypoints[i].lat, lon: waypoints[i].lon,
      type: i === 0 ? "depart" : i === waypoints.length - 1 ? "arrive" : "turn",
      modifier, name: waypoints[i].name || "", alongM: along,
    });
  }
  return steps;
}

// ---------------- Elevation ----------------
$("elevation-btn").addEventListener("click", async () => {
  if (state.geometry.length < 2) { toast("先にルート計算をしてください"); return; }
  await withBusy($("elevation-btn"), "取得中…", async () => {
    const { profile, fromCache } = await fetchElevation(state.geometry);
    state.elevationProfile = profile;
    renderRouteStats();
    drawElevationChart(profile);
    if (fromCache) toast("保存済みの標高を表示しました（通信なし）");
  });
});

function drawElevationChart(profile) {
  const canvas = $("elevation-chart");
  canvas.classList.remove("hidden");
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
  ctx.strokeStyle = "#0b6e4f";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.lineTo(width - pad, height - pad);
  ctx.lineTo(pad, height - pad);
  ctx.closePath();
  ctx.fillStyle = "rgba(11,110,79,.15)";
  ctx.fill();
  ctx.fillStyle = "#5c6a63";
  ctx.font = "11px sans-serif";
  ctx.fillText(`${Math.round(max)}m`, pad + 2, 14);
  ctx.fillText(`${Math.round(min)}m`, pad + 2, height - 4);
  ctx.fillText(formatDistance(maxDist), width - 58, height - 4);
}

// ---------------- POIs ----------------
$("poi-btn").addEventListener("click", async () => {
  if (state.geometry.length < 2) { toast("先にルート計算をしてください"); return; }
  await withBusy($("poi-btn"), "検索中…", async () => {
    const { pois, fromCache } = await fetchPois(state.geometry);
    state.pois = pois;
    $("poi-section").classList.remove("hidden");
    renderPois();
    toast(fromCache ? "保存済みの施設情報を表示しました（通信なし）" : `${pois.length}件見つかりました`);
  });
});
$("show-convenience").addEventListener("change", renderPois);
$("show-toilets").addEventListener("change", renderPois);

function renderPois() {
  poiLayer.clearLayers();
  const showConv = $("show-convenience").checked;
  const showToi = $("show-toilets").checked;
  const visible = state.pois.filter((p) => (p.kind === "convenience" ? showConv : showToi));
  for (const poi of visible) {
    L.marker([poi.lat, poi.lon], {
      icon: L.divIcon({ className: "", html: `<div class="poi-icon">${poi.kind === "convenience" ? "🏪" : "🚻"}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
    }).addTo(poiLayer).bindPopup(`<strong>${esc(poi.name)}</strong><br>スタートから約${formatDistance(poi.alongM)}／ルートから約${poi.fromRouteM}m${poi.openingHours ? `<br>営業: ${esc(poi.openingHours)}` : ""}`);
  }
  $("poi-list").innerHTML = visible.length
    ? visible.map((poi) => `
      <li><div class="row">
        <span>${poi.kind === "convenience" ? "🏪" : "🚻"}</span>
        <span class="grow"><strong>${esc(poi.name)}</strong>
          <span class="sub">スタートから約${formatDistance(poi.alongM)}・ルートから約${poi.fromRouteM}m${poi.openingHours ? `・${esc(poi.openingHours)}` : ""}</span></span>
        <button class="btn small-btn" data-focus-poi="${poi.id}">地図</button>
      </div></li>`).join("")
    : `<li>表示できる施設がありませんでした（データ未登録の場合もあります）。</li>`;
  $("poi-list").querySelectorAll("[data-focus-poi]").forEach((b) => b.addEventListener("click", () => {
    const poi = state.pois.find((p) => p.id === b.dataset.focusPoi);
    if (poi) map.setView([poi.lat, poi.lon], Math.max(map.getZoom(), 16));
  }));
}

// ---------------- Sidewalk checks ----------------
const STATUS_LABEL = { ok: "通行可", ng: "不可", unknown: "未確認" };

function renderChecks() {
  checkLayer.clearLayers();
  for (const check of state.checks) {
    L.marker([check.lat, check.lon], {
      icon: L.divIcon({
        className: "",
        html: `<div class="check-icon ${check.status === "ok" ? "ok" : check.status === "ng" ? "ng" : ""}">🚶</div>`,
        iconSize: [24, 24], iconAnchor: [12, 12],
      }),
    }).addTo(checkLayer).bindPopup(`歩道: ${STATUS_LABEL[check.status]}${check.memo ? `<br>${esc(check.memo)}` : ""}`);
  }
  $("check-list").innerHTML = state.checks.length
    ? state.checks.map((check) => `
      <li><div class="row">
        <span class="grow"><strong>${STATUS_LABEL[check.status]}</strong>
          <span class="sub">${check.lat.toFixed(5)}, ${check.lon.toFixed(5)}</span></span>
        <a class="btn small-btn" target="_blank" rel="noopener" href="${streetViewUrl(check)}">ストリートビューで確認</a>
        <button class="btn small-btn" data-focus-check="${check.id}">地図</button>
        <button class="btn small-btn danger" data-delete-check="${check.id}">削除</button>
      </div>
      <div class="row" style="margin-top:8px">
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
    await db.put("checks", check);
    renderChecks();
  }));
  $("check-list").querySelectorAll("[data-check-memo]").forEach((input) => input.addEventListener("change", async () => {
    const check = state.checks.find((c) => c.id === input.dataset.checkMemo);
    check.memo = input.value;
    await db.put("checks", check);
    toast("メモを保存しました");
  }));
  $("check-list").querySelectorAll("[data-delete-check]").forEach((b) => b.addEventListener("click", async () => {
    await db.remove("checks", b.dataset.deleteCheck);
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
  const routes = (await db.all("routes")).sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || ""));
  $("saved-routes").innerHTML = routes.length
    ? routes.map((r) => `
      <li><div class="row">
        <span class="grow"><strong>${esc(r.name)}</strong>
          <span class="sub">${formatDistance(r.distanceM || 0)}・経由地${r.waypoints?.length || 0}点${r.avgSpeedKmh ? `・平均${r.avgSpeedKmh}km/h` : ""}・${(r.savedAt || "").slice(0, 10)}</span></span>
        <button class="btn small-btn primary" data-load-route="${r.id}">開く</button>
        <button class="btn small-btn" data-gpx-route="${r.id}">GPX</button>
        <button class="btn small-btn danger" data-delete-route="${r.id}">削除</button>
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
    $("route-name").value = r.name;
    if (r.style) $("route-style").value = r.style;
    if (r.avgSpeedKmh) { state.avgSpeedKmh = r.avgSpeedKmh; $("avg-speed").value = String(r.avgSpeedKmh); }
    renderWaypoints();
    drawRouteLine();
    renderRouteStats();
    if (state.elevationProfile) drawElevationChart(state.elevationProfile);
    if (state.geometry.length) map.fitBounds(routeLine.getBounds(), { padding: [30, 30] });
    toast(`「${r.name}」を開きました`);
  }));
  $("saved-routes").querySelectorAll("[data-gpx-route]").forEach((b) => b.addEventListener("click", async () => {
    const r = await db.get("routes", b.dataset.gpxRoute);
    if (r) download(`${r.name || "route"}.gpx`, toGpx({ name: r.name, points: r.geometry?.length ? r.geometry : r.waypoints }), "application/gpx+xml");
  }));
  $("saved-routes").querySelectorAll("[data-delete-route]").forEach((b) => b.addEventListener("click", async () => {
    await db.remove("routes", b.dataset.deleteRoute);
    renderSavedRoutes();
  }));
}

$("save-route-btn").addEventListener("click", async () => {
  if (state.waypoints.length < 2) { toast("経由地を2つ以上置いてください"); return; }
  const name = $("route-name").value.trim() || `ルート ${new Date().toLocaleDateString("ja-JP")}`;
  await db.put("routes", {
    id: newId("route"), name,
    waypoints: state.waypoints, geometry: state.geometry, steps: state.steps,
    distanceM: state.distanceM, durationS: state.durationS,
    elevationProfile: state.elevationProfile, style: $("route-style").value,
    avgSpeedKmh: state.avgSpeedKmh,
    savedAt: new Date().toISOString(),
  });
  state.routeName = name;
  renderSavedRoutes();
  toast(`「${name}」を端末に保存しました`);
});

$("export-gpx-btn").addEventListener("click", () => {
  const points = state.geometry.length ? state.geometry : state.waypoints;
  if (points.length < 2) { toast("書き出すルートがありません"); return; }
  const name = $("route-name").value.trim() || "roadbike-route";
  download(`${name}.gpx`, toGpx({ name, points }), "application/gpx+xml");
});

$("import-gpx").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const { name, points } = parseGpx(await file.text());
  const inArea = points.filter(inTargetBbox);
  if (inArea.length < 2) { toast("岐阜県・愛知県内のGPXポイントが見つかりませんでした"); return; }
  snapshot();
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
  map.fitBounds(routeLine.getBounds(), { padding: [30, 30] });
  toast("GPXを読み込みました。必要なら「ルート計算」で道路に合わせ直せます");
  e.target.value = "";
});

// ---------------- Navigation ----------------
const nav = {
  running: false, manualPaused: false, watchId: null, timerId: null, wakeLock: null,
  startedAt: 0, movingMs: 0, stoppedMs: 0, lastTickAt: 0,
  distanceM: 0, maxSpeedKmh: 0, speedKmh: 0,
  lastPoint: null, track: [], autoPause: new AutoPause(), progressM: 0,
  currentEle: null, headingDeg: null, gainM: null,
};

function navElapsedMs(now = Date.now()) {
  return nav.running ? now - nav.startedAt : 0;
}

function updateNavDisplay() {
  $("nav-speed").textContent = nav.speedKmh.toFixed(1);
  $("nav-avg").textContent = averageSpeedKmh(nav.distanceM, nav.movingMs).toFixed(1);
  $("nav-max").textContent = nav.maxSpeedKmh.toFixed(1);
  $("nav-distance").textContent = (nav.distanceM / 1000).toFixed(2);
  $("nav-remaining").textContent = state.distanceM > 0
    ? Math.max(0, (state.distanceM - nav.progressM) / 1000).toFixed(2)
    : "--";
  $("nav-gain").textContent = nav.gainM === null ? "--" : String(Math.round(nav.gainM));
  $("nav-ele").textContent = nav.currentEle === null ? "--" : String(Math.round(nav.currentEle));
  $("nav-heading").textContent = nav.headingDeg === null
    ? "--" : `${compassLabel(nav.headingDeg)} ${Math.round(nav.headingDeg)}°`;
  $("nav-moving").textContent = formatDuration(nav.movingMs);
  $("nav-elapsed").textContent = formatDuration(navElapsedMs());
  $("nav-stopped").textContent = formatDuration(nav.stoppedMs);
  if (!nav.running) $("nav-status").textContent = "ナビ未開始";
  else if (nav.manualPaused) $("nav-status").textContent = "⏸ 一時停止中";
  else if (nav.autoPause.state === "paused") $("nav-status").textContent = "⏸ 自動停止中（動き出すと再開）";
  else $("nav-status").textContent = "▶ 計測中";
}

function updateNextTurn() {
  const box = $("next-turn");
  if (!nav.running || !state.steps.length) { box.classList.add("hidden"); return; }
  const next = state.steps.find((s) => s.alongM > nav.progressM + 8);
  if (!next) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  $("turn-arrow").textContent = turnArrow(next.modifier, next.type);
  $("turn-text").textContent = turnLabel(next.modifier, next.type) + (next.name ? `（${next.name}）` : "");
  $("turn-distance").textContent = formatDistance(next.alongM - nav.progressM);
}

function onPosition(pos) {
  const now = pos.timestamp || Date.now();
  const point = { lat: pos.coords.latitude, lon: pos.coords.longitude };
  const accuracy = pos.coords.accuracy ?? 999;

  if (!currentMarker) {
    currentMarker = L.circleMarker([point.lat, point.lon], { radius: 8, color: "#1d7fd1", fillColor: "#1d7fd1", fillOpacity: 0.9 }).addTo(map);
  } else {
    currentMarker.setLatLng([point.lat, point.lon]);
  }
  if (nav.running) map.panTo([point.lat, point.lon], { animate: true });

  if (typeof pos.coords.altitude === "number") nav.currentEle = pos.coords.altitude;
  if (typeof pos.coords.heading === "number" && pos.coords.heading >= 0 && (pos.coords.speed ?? 0) > 0.5) {
    nav.headingDeg = pos.coords.heading;
  }
  if (!nav.running || accuracy > 60) { updateNavDisplay(); return; }

  let movedM = 0;
  let derivedKmh = null;
  if (nav.lastPoint) {
    movedM = haversine(nav.lastPoint, point);
    const dtS = (now - nav.lastPoint.t) / 1000;
    if (dtS > 0.3) derivedKmh = (movedM / dtS) * 3.6;
  }
  const gpsKmh = typeof pos.coords.speed === "number" && pos.coords.speed >= 0 ? pos.coords.speed * 3.6 : null;
  const rawKmh = gpsKmh ?? derivedKmh ?? nav.speedKmh;
  // Smooth, and reject absurd jumps from GPS noise.
  const saneKmh = Math.min(rawKmh, 80);
  nav.speedKmh = nav.speedKmh * 0.55 + saneKmh * 0.45;
  if (movedM < 2 && nav.speedKmh < 3) nav.speedKmh = Math.min(nav.speedKmh, movedM * 3.6);

  const pauseState = nav.autoPause.update({ t: now, speedKmh: nav.speedKmh, movedM });
  const counting = pauseState === "moving" && !nav.manualPaused;
  if (counting && nav.lastPoint && movedM >= 2 && movedM <= 120) {
    nav.distanceM += movedM;
    nav.maxSpeedKmh = Math.max(nav.maxSpeedKmh, nav.speedKmh);
  }

  const trackPoint = {
    lat: point.lat, lon: point.lon, t: now,
    ele: typeof pos.coords.altitude === "number" ? pos.coords.altitude : undefined,
    speedKmh: Math.round(nav.speedKmh * 10) / 10,
  };
  const lastTrack = nav.track[nav.track.length - 1];
  if (!lastTrack || haversine(lastTrack, point) >= 5 || now - lastTrack.t >= 10000) {
    if (lastTrack && haversine(lastTrack, point) >= 10 && nav.speedKmh >= 3) {
      nav.headingDeg = bearing(lastTrack, point);
    }
    nav.track.push(trackPoint);
    trackLine.setLatLngs(nav.track.map((p) => [p.lat, p.lon]));
    const eles = nav.track.map((p) => p.ele).filter((v) => typeof v === "number");
    nav.gainM = eles.length >= 2 ? elevationGainLoss(eles, 5).gain : null;
  }
  nav.lastPoint = { ...point, t: now };

  if (state.geometry.length > 1) {
    const near = nearestOnPath(point, state.geometry);
    nav.progressM = Math.max(nav.progressM, Math.min(near.progress, state.distanceM || near.progress));
    $("off-route").classList.toggle("hidden", near.distance <= 60);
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

$("nav-start").addEventListener("click", () => {
  if (!navigator.geolocation) { toast("このブラウザでは位置情報が使えません"); return; }
  Object.assign(nav, {
    running: true, manualPaused: false, startedAt: Date.now(), lastTickAt: Date.now(),
    movingMs: 0, stoppedMs: 0, distanceM: 0, maxSpeedKmh: 0, speedKmh: 0,
    lastPoint: null, track: [], progressM: 0, autoPause: new AutoPause(),
    currentEle: null, headingDeg: null, gainM: null,
  });
  document.body.classList.add("nav-active");
  window.scrollTo(0, 0);
  setTimeout(() => map.invalidateSize(), 60);
  trackLine.setLatLngs([]);
  $("off-route").classList.add("hidden");
  nav.watchId = navigator.geolocation.watchPosition(onPosition, (err) => {
    toast(`位置情報を取得できません（${err.message}）`);
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
  nav.timerId = setInterval(() => {
    const now = Date.now();
    const delta = now - nav.lastTickAt;
    nav.lastTickAt = now;
    if (nav.manualPaused || nav.autoPause.state === "paused") nav.stoppedMs += delta;
    else nav.movingMs += delta;
    updateNavDisplay();
  }, 500);
  requestWakeLock();
  $("nav-start").classList.add("hidden");
  $("nav-pause").classList.remove("hidden");
  $("nav-finish").classList.remove("hidden");
  updateNavDisplay();
  updateNextTurn();
  toast("ナビを開始しました。画面操作は止まってからね");
});

$("nav-pause").addEventListener("click", () => {
  nav.manualPaused = !nav.manualPaused;
  $("nav-pause").textContent = nav.manualPaused ? "▶ 再開" : "⏸ 一時停止";
  updateNavDisplay();
});

$("nav-finish").addEventListener("click", async () => {
  if (!nav.running) return;
  nav.running = false;
  document.body.classList.remove("nav-active");
  setTimeout(() => map.invalidateSize(), 60);
  if (nav.watchId !== null) navigator.geolocation.clearWatch(nav.watchId);
  clearInterval(nav.timerId);
  try { await nav.wakeLock?.release(); } catch { /* ignore */ }
  $("nav-start").classList.remove("hidden");
  $("nav-pause").classList.add("hidden");
  $("nav-finish").classList.add("hidden");
  $("next-turn").classList.add("hidden");
  $("off-route").classList.add("hidden");

  const track = thinTrack(nav.track);
  const { gain, loss } = elevationGainLoss(track.map((p) => p.ele), 5);
  const ride = {
    id: newId("ride"),
    startedAt: new Date(nav.startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    routeName: $("route-name").value.trim() || state.routeName || "",
    distanceM: Math.round(nav.distanceM),
    movingMs: Math.round(nav.movingMs),
    elapsedMs: Math.round(navElapsedMs()),
    stoppedMs: Math.round(nav.stoppedMs),
    avgSpeedKmh: Math.round(averageSpeedKmh(nav.distanceM, nav.movingMs) * 10) / 10,
    maxSpeedKmh: Math.round(nav.maxSpeedKmh * 10) / 10,
    gainM: Math.round(gain),
    lossM: Math.round(loss),
    plannedDistanceM: Math.round(state.distanceM || 0),
    memo: "",
    track,
  };
  if (ride.distanceM < 20 && ride.elapsedMs < 30000) {
    toast("短すぎるため履歴に保存しませんでした");
  } else {
    await db.put("rides", ride);
    toast(`保存しました: ${formatDistance(ride.distanceM)}・平均${ride.avgSpeedKmh}km/h`);
  }
  nav.speedKmh = 0;
  updateNavDisplay();
});

// ---------------- History ----------------
async function renderHistory() {
  const rides = (await db.all("rides")).sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
  const { total, months } = summarizeRides(rides);
  const thisMonth = months.find((m) => m.month === new Date().toISOString().slice(0, 7));
  $("history-summary").innerHTML = `
    <div><span class="stat-label">合計距離</span><span class="stat-value">${formatDistance(total.distanceM)}</span></div>
    <div><span class="stat-label">今月の距離</span><span class="stat-value">${formatDistance(thisMonth?.distanceM || 0)}</span></div>
    <div><span class="stat-label">合計獲得標高</span><span class="stat-value">${Math.round(total.gainM)} m</span></div>
    <div><span class="stat-label">走行回数</span><span class="stat-value">${total.count} 回</span></div>`;

  $("ride-list").innerHTML = rides.length
    ? rides.map((r) => `
      <li><div class="row">
        <span class="grow"><strong>${esc(r.routeName || "ライド")}</strong>
          <span class="sub">${new Date(r.startedAt).toLocaleString("ja-JP")}・${formatDistance(r.distanceM)}・走行${formatDuration(r.movingMs)}・平均${r.avgSpeedKmh}km/h・最高${r.maxSpeedKmh}km/h・獲得${r.gainM}m</span></span>
        <button class="btn small-btn" data-ride-detail="${r.id}">詳細</button>
        <button class="btn small-btn" data-ride-gpx="${r.id}">GPX</button>
        <button class="btn small-btn danger" data-ride-delete="${r.id}">削除</button>
      </div></li>`).join("")
    : `<li>走行履歴はまだありません。ナビで走って「終了して保存」するとここに残ります。</li>`;

  $("ride-list").querySelectorAll("[data-ride-detail]").forEach((b) => b.addEventListener("click", async () => {
    const ride = await db.get("rides", b.dataset.rideDetail);
    if (ride) renderRideDetail(ride);
  }));
  $("ride-list").querySelectorAll("[data-ride-gpx]").forEach((b) => b.addEventListener("click", async () => {
    const ride = await db.get("rides", b.dataset.rideGpx);
    if (ride) download(`ride-${ride.startedAt.slice(0, 10)}.gpx`, toGpx({ name: ride.routeName || "ライド", points: ride.track || [], track: true }), "application/gpx+xml");
  }));
  $("ride-list").querySelectorAll("[data-ride-delete]").forEach((b) => b.addEventListener("click", async () => {
    await db.remove("rides", b.dataset.rideDelete);
    $("ride-detail").classList.add("hidden");
    renderHistory();
  }));
}

function renderRideDetail(ride) {
  const box = $("ride-detail");
  box.classList.remove("hidden");
  box.innerHTML = `
    <h2>${esc(ride.routeName || "ライド")} の詳細</h2>
    <div class="stats-card">
      <div><span class="stat-label">距離</span><span class="stat-value">${formatDistance(ride.distanceM)}</span></div>
      <div><span class="stat-label">走行時間</span><span class="stat-value">${formatDuration(ride.movingMs)}</span></div>
      <div><span class="stat-label">経過時間</span><span class="stat-value">${formatDuration(ride.elapsedMs)}</span></div>
      <div><span class="stat-label">停止時間</span><span class="stat-value">${formatDuration(ride.stoppedMs)}</span></div>
      <div><span class="stat-label">平均速度</span><span class="stat-value">${ride.avgSpeedKmh} km/h</span></div>
      <div><span class="stat-label">最高速度</span><span class="stat-value">${ride.maxSpeedKmh} km/h</span></div>
      <div><span class="stat-label">獲得標高</span><span class="stat-value">↑${ride.gainM} m / ↓${ride.lossM} m</span></div>
      <div><span class="stat-label">計画距離</span><span class="stat-value">${ride.plannedDistanceM ? formatDistance(ride.plannedDistanceM) : "--"}</span></div>
    </div>
    <p class="note">速度（km/h）</p>
    <canvas id="ride-speed-chart" class="chart" height="100"></canvas>
    <p class="note">標高（m、GPS取得分）</p>
    <canvas id="ride-ele-chart" class="chart" height="100"></canvas>
    <div class="search-row" style="margin-top:10px">
      <input id="ride-memo" type="text" placeholder="メモ" value="${esc(ride.memo || "")}">
      <button id="ride-memo-save" class="btn primary">メモ保存</button>
    </div>`;
  drawSeriesChart($("ride-speed-chart"), (ride.track || []).map((p) => p.speedKmh), "#1d7fd1");
  drawSeriesChart($("ride-ele-chart"), (ride.track || []).map((p) => p.ele), "#0b6e4f");
  if (ride.track?.length) {
    trackLine.setLatLngs(ride.track.map((p) => [p.lat, p.lon]));
    map.fitBounds(trackLine.getBounds(), { padding: [30, 30] });
  }
  $("ride-memo-save").addEventListener("click", async () => {
    ride.memo = $("ride-memo").value;
    await db.put("rides", ride);
    toast("メモを保存しました");
  });
  box.scrollIntoView({ behavior: "smooth" });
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
    ctx.fillStyle = "#5c6a63";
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
  ctx.fillStyle = "#5c6a63";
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
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    for (const store of ["routes", "rides", "checks"]) {
      for (const row of data[store] || []) if (row && row.id) await db.put(store, row);
    }
    state.checks = await db.all("checks");
    renderChecks();
    renderSavedRoutes();
    renderHistory();
    toast("読み込みました");
  } catch {
    toast("JSONを読み込めませんでした");
  }
  e.target.value = "";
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
  map.setMaxZoom(state.dataSaver ? 17 : 18);
  if (state.dataSaver && map.getZoom() > 17) map.setZoom(17);
}

$("data-saver").addEventListener("change", async (e) => {
  state.dataSaver = e.target.checked;
  await setSetting("dataSaver", state.dataSaver);
  applyDataSaver();
  toast(state.dataSaver ? "データ節約モード ON" : "データ節約モード OFF");
});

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
  state.dataSaver = await getSetting("dataSaver", true);
  $("data-saver").checked = state.dataSaver;
  applyDataSaver();
  state.checks = await db.all("checks");
  renderWaypoints();
  renderChecks();
  renderSavedRoutes();
  renderHistory();
  updateNavDisplay();
  updateNetIndicator();
  if ("serviceWorker" in navigator) {
    try { await navigator.serviceWorker.register("sw.js"); } catch { /* http local dev etc. */ }
  }
}
init();
