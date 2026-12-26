// UI + map + navigation. Pure calculations live in core.js,
// network access in api.js, persistence in db.js.
import {
  TARGET_BBOX, haversine, pathDistance, bearing, inTargetBbox,
  sampleAlongPath, elevationGainLoss, nearestOnPath, AutoPause, averageSpeedKmh,
  summarizeRides, thinTrack, toGpx, parseGpx, formatDistance, formatDuration,
  turnLabel, turnArrow, estimateDurationS, compassLabel, snapThresholdM, roadShields,
} from "./core.js?v=8";
import { db, newId, getSetting, setSetting } from "./db.js?v=8";
import { searchPlaces, snapToRoad, routeWaypoints, fetchPois, fetchElevation, streetViewUrl, netStats } from "./api.js?v=8";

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
map.zoomControl.setPosition("bottomleft"); // right side is for the FAB column
map.attributionControl.setPrefix(false);
map.attributionControl.addAttribution(
  '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> ' +
  '&copy; <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> ' +
  'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>');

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
  const zoomStops = (stops) => ["interpolate", ["linear"], ["zoom"],
    ...stops.flatMap(([zoom, value]) => [zoom, value])];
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
      setLayout(layer, "text-size", ["interpolate", ["linear"], ["zoom"], 10, 10, 14, 11.5]);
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

  // Neighbourhood labels (○○町○丁目) are dense in Japanese cities and make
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
      let widths = null; // [casing stops, fill stops]
      let casingOpacity = null;
      let fillOpacity = null;
      if (id.includes("path") || id.includes("pedestrian")) {
        color = casing ? "#d7e0e6" : "#c8d3da";
        minzoom = 14.5;
        widths = [[[14.5, 1.3], [15, 1.7], [16, 2.5], [17, 3.8]],
                  [[14.5, 0.7], [15, 1], [16, 1.7], [17, 2.8]]];
        casingOpacity = fadeIn(14.5, 0.25, 0.5);
        fillOpacity = 0.8;
      } else if (id.includes("service") || id.includes("track")) {
        color = casing ? "#d3dde4" : "#ffffff";
        minzoom = 14.5;
        widths = [[[14.5, 1.2], [15, 1.8], [16, 3], [17, 5]],
                  [[14.5, 0.7], [15, 1.1], [16, 2.2], [17, 4]]];
        casingOpacity = fadeIn(14.5, 0.3, 0.55);
        fillOpacity = fadeIn(14.5, 0.75, 1);
      } else if (id.includes("minor") || id.includes("street")) {
        color = casing ? "#c7d2da" : "#ffffff";
        minzoom = 13.5;
        widths = [[[13.5, 1.4], [14, 2.4], [15, 3.8], [16, 6], [17, 9]],
                  [[13.5, 0.8], [14, 1.5], [15, 2.8], [16, 4.8], [17, 7.5]]];
        casingOpacity = fadeIn(13.5, 0, 0.65, 1.2);
        fillOpacity = fadeIn(13.5, 0.55, 1, 1);
      } else if (id.includes("link")) {
        color = casing ? "#a7bccb" : "#dbe7f0";
        minzoom = 12.5;
        widths = [[[12.5, 1.6], [13, 2.2], [14, 3.2], [15, 4.6], [16, 7], [17, 10]],
                  [[12.5, 0.8], [13, 1.3], [14, 2.2], [15, 3.5], [16, 5.7], [17, 8.5]]];
        casingOpacity = fadeIn(12.5, 0.45, 0.75, 1.5);
      } else if (id.includes("secondary") || id.includes("tertiary")) {
        color = casing ? "#a7bccb" : "#c9d8e3";
        widths = [[[9, 1.6], [11, 2.2], [13, 3.2], [14, 4.4], [15, 6.2], [16, 8.8], [17, 12.5]],
                  [[9, 0.9], [11, 1.4], [13, 2.3], [14, 3.3], [15, 4.9], [16, 7.3], [17, 10.8]]];
        casingOpacity = zoomStops([[9, 0.5], [14, 0.85]]);
      } else if (id.includes("motorway")) {
        color = casing ? "#87a3ba" : "#a9c0d4";
        widths = [[[6, 1.2], [8, 1.9], [10, 2.8], [12, 4.3], [14, 6.8], [15, 9.2], [16, 12.5], [17, 16.5]],
                  [[6, 0.7], [8, 1.2], [10, 2], [12, 3.3], [14, 5.4], [15, 7.6], [16, 10.7], [17, 14.5]]];
        casingOpacity = zoomStops([[6, 0.6], [14, 0.9]]);
      } else if (id.includes("trunk") || id.includes("primary") || id.includes("major")) {
        color = casing ? "#8fa6ba" : subtle ? "#cbd9e4" : "#aec2d3";
        widths = [[[8, 1.7], [10, 2.5], [12, 3.9], [14, 6.2], [15, 8.4], [16, 11.5], [17, 15.5]],
                  [[8, 1], [10, 1.7], [12, 2.9], [14, 4.8], [15, 6.8], [16, 9.7], [17, 13.5]]];
        casingOpacity = zoomStops([[8, 0.6], [14, 0.9]]);
      } else if (id.includes("rail")) {
        color = id.includes("hatching") || id.includes("dash") ? "#c3ced6" : "#8fa0ad";
        minzoom = 12.5;
        fillOpacity = id.includes("hatching") || id.includes("dash") ? 0.7 : 0.85;
      } else if (id.includes("pier")) {
        color = "#d3dde4";
        minzoom = 15;
      } else if (id.startsWith("aeroway")) {
        color = "#e3e7e4";
        minzoom = 12;
        fillOpacity = 0.8;
      }
      if (color) setPaint(layer, "line-color", pale && !casing && color !== "#ffffff" ? "#d3e0ea" : color);
      if (minzoom !== null) delayLayer(layer, minzoom);
      if (widths) setPaint(layer, "line-width", zoomStops(widths[casing || subtle ? 0 : 1]));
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
          ["interpolate", ["linear"], ["zoom"], 11, 11, 14, 12.5, 16, 13.5]);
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
          // ○○町○丁目: only once zoomed in, with wide collision padding
          // so they stay sparse instead of speckling the map.
          layer.minzoom = 14.8;
          setLayout(layer, "text-size", zoomStops([[14.8, 10.5], [16, 11.5], [17, 12]]));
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

function addRasterFallback(reason) {
  baseGeneration++;
  removeBaseLayer();
  baseLayer = L.tileLayer("https://tile.openstreetmap.jp/styles/osm-bright-ja/{z}/{x}/{y}.png", {
    maxZoom: 18,
    detectRetina: false, // retina tiles double data use; keep off
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  baseKind = "raster";
  $("layer-btn")?.setAttribute("aria-pressed", "false");
  setMapStatus("ラスタ地図で表示中（レイヤーボタンで切替）");
  if (reason) toast(reason);
}

// Resolves true once the GL map has rendered (idle), false on error/timeout.
function watchGlMap(glMap, generation) {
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
      if (generation !== baseGeneration) { clearInterval(stale); finish(true); }
      if (done) clearInterval(stale);
    }, 500);
  });
}

async function addVectorBaseMap(name = mapStyleName) {
  if (!L.maplibreGL || !window.maplibregl) throw new Error("MapLibre unavailable");
  const style = await loadMapStyle(name);
  const generation = ++baseGeneration;
  removeBaseLayer();
  baseLayer = L.maplibreGL({
    style,
    // Render at up to 2x device pixels: vector tiles are fetched once
    // either way, so this costs no extra mobile data, and lines/labels
    // stop looking rough on retina iPhones. Capped at 2 (not the full
    // devicePixelRatio of 3) to bound GPU/battery use while navigating.
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    attributionControl: false,
  }).addTo(map);
  baseKind = "vector";
  mapStyleName = name;
  const glMap = baseLayer.getMaplibreMap?.();
  if (!glMap) throw new Error("MapLibre map unavailable");
  // Supply the locally drawn shield plates when the style asks for them.
  glMap.on("styleimagemissing", (e) => {
    const match = /^jp-(pref|national|expressway)-shield-(\d+)$/.exec(e.id || "");
    if (!match || glMap.hasImage(e.id)) return;
    glMap.addImage(e.id, drawShieldImage(match[1], Number(match[2])), { pixelRatio: 2 });
  });
  const ok = await watchGlMap(glMap, generation);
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
  }
});

const routeCasing = L.polyline([], { color: "#ffffff", weight: 9, opacity: 0.95 }).addTo(map);
const routeLine = L.polyline([], { color: "#1565c0", weight: 5, opacity: 0.95 }).addTo(map);
const trackCasing = L.polyline([], { color: "#ffffff", weight: 8, opacity: 0.9 }).addTo(map);
const trackLine = L.polyline([], { color: "#1565c0", weight: 4, opacity: 0.9 }).addTo(map);
const shieldLayer = L.layerGroup().addTo(map);
const waypointLayer = L.layerGroup().addTo(map);
const poiLayer = L.layerGroup().addTo(map);
const checkLayer = L.layerGroup().addTo(map);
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

function renderWaypoints() {
  waypointLayer.clearLayers();
  state.waypoints.forEach((wp, i) => {
    const cls = i === 0 ? "gpin start" : i === state.waypoints.length - 1 && i > 0 ? "gpin goal" : "gpin";
    const marker = L.marker([wp.lat, wp.lon], {
      draggable: true,
      icon: L.divIcon({
        className: "",
        html: `<div class="${cls}"><svg viewBox="0 0 24 32" width="30" height="40" aria-hidden="true"><path d="M12 0C5.9 0 1 4.9 1 11c0 7.6 9.4 19.4 9.8 19.9a1.6 1.6 0 0 0 2.4 0C13.6 30.4 23 18.6 23 11 23 4.9 18.1 0 12 0z"/></svg><span>${i + 1}</span></div>`,
        iconSize: [30, 40], iconAnchor: [15, 38],
      }),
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
  document.querySelectorAll("[data-chip]").forEach((b) => {
    if (b.dataset.chip === "waypoint" || b.dataset.chip === "check") {
      b.classList.toggle("active", b.dataset.chip === mode);
    }
  });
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
$("map-fullscreen-btn").addEventListener("click", () => setMapFullscreen(!state.fullscreen));
$("locate-btn").addEventListener("click", () => {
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

const SVG_STORE = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="#fff" d="M4 4h16l-1.2 5.2a3.4 3.4 0 0 1-3.3 2.6c-.9 0-1.7-.35-2.3-.95a3.4 3.4 0 0 1-4.4 0 3.4 3.4 0 0 1-2.3.95A3.4 3.4 0 0 1 3.2 9.2L4 4zm1 9.6V20h14v-6.4a4.6 4.6 0 0 1-2.5.7c-1.2 0-2.3-.45-3.1-1.2a4.6 4.6 0 0 1-6.3 0A4.6 4.6 0 0 1 5 13.6z"/></svg>';
const SVG_WC = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="#fff" d="M7 3a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm10 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM5.2 8h3.6v6H7.6v7H5.9v-7H4.7V8h.5zm8.3 0h3l1.8 6h-1.9l-.4-1.6h-2l-.4 1.6h-1.9l1.8-6zm1.5 3-0.6-2.2L13.8 11H15z"/></svg>';
function poiIconHtml(kind) {
  return `<div class="poi-icon ${kind}">${kind === "convenience" ? SVG_STORE : SVG_WC}</div>`;
}

// ---------------- POIs ----------------
async function loadPois() {
  if (state.geometry.length < 2) { toast("先にルート計算をしてください"); return false; }
  let ok = false;
  await withBusy($("poi-btn"), "検索中…", async () => {
    const { pois, fromCache } = await fetchPois(state.geometry);
    state.pois = pois;
    $("poi-section").classList.remove("hidden");
    renderPois();
    ok = true;
    toast(fromCache ? "保存済みの施設情報を表示しました（通信なし）" : `${pois.length}件見つかりました`);
  });
  return ok;
}
$("poi-btn").addEventListener("click", loadPois);
document.querySelectorAll("[data-chip]").forEach((chip) => {
  chip.addEventListener("click", async () => {
    const kind = chip.dataset.chip;
    if (kind === "waypoint" || kind === "check") { setMode(kind); return; }
    $("show-convenience").checked = kind === "convenience";
    $("show-toilets").checked = kind === "toilets";
    document.querySelectorAll("[data-chip]").forEach((b) => {
      if (b.dataset.chip === "convenience" || b.dataset.chip === "toilets") {
        b.classList.toggle("active", b.dataset.chip === kind);
      }
    });
    if (state.pois.length) {
      $("poi-section").classList.remove("hidden");
      renderPois();
      $("poi-section").scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else if (await loadPois()) {
      $("poi-section").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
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
      icon: L.divIcon({ className: "", html: poiIconHtml(poi.kind), iconSize: [28, 28], iconAnchor: [14, 14] }),
    }).addTo(poiLayer).bindPopup(`<strong>${esc(poi.name)}</strong><br>スタートから約${formatDistance(poi.alongM)}／ルートから約${poi.fromRouteM}m${poi.openingHours ? `<br>営業: ${esc(poi.openingHours)}` : ""}`);
  }
  $("poi-list").innerHTML = visible.length
    ? visible.map((poi) => `
      <li><div class="row">
        <span class="poi-list-icon">${poiIconHtml(poi.kind)}</span>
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
        html: `<div class="check-icon ${check.status === "ok" ? "ok" : check.status === "ng" ? "ng" : ""}"><svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="#fff" d="M13.5 3a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM9.8 21l1.7-4.6-1.6-1.3-.5 3.1H7.2l.8-5.2 3.4-3.2 2.5 1.4 2.2.5-.4 2-2.9-.7-1.5-.9 1.6 2.2 2.3 1.8L13.6 21H9.8z"/></svg></div>`,
        iconSize: [26, 26], iconAnchor: [13, 13],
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
          <span class="sub">${formatDistance(r.distanceM || 0)}${routeGainText(r)}・経由地${r.waypoints?.length || 0}点${r.avgSpeedKmh ? `・平均${r.avgSpeedKmh}km/h` : ""}・保存日 ${(r.savedAt || "").slice(0, 10)}</span></span>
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

function routeGainText(r) {
  const gain = r.gainM ?? (r.elevationProfile
    ? Math.round(elevationGainLoss(r.elevationProfile.map((p) => p.ele)).gain) : null);
  return gain === null || gain === undefined ? "" : `・獲得標高 ${gain} m`;
}

function suggestedRouteName() {
  const names = state.waypoints.map((w) => (w.name || "").trim()).filter(Boolean);
  const date = new Date().toLocaleDateString("ja-JP", { month: "numeric", day: "numeric" });
  if (names.length >= 2) return `${names[0]} → ${names[names.length - 1]}`;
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
  $("save-modal-summary").textContent =
    `${formatDistance(state.distanceM)}${gain}・経由地${state.waypoints.length}点`;
  const input = $("save-modal-name");
  input.value = $("route-name").value.trim() || state.routeName || suggestedRouteName();
  $("save-modal").classList.remove("hidden");
  setTimeout(() => { input.focus(); input.select(); }, 60);
}
function closeSaveModal() { $("save-modal").classList.add("hidden"); }

async function saveCurrentRoute(name) {
  const gainM = state.elevationProfile
    ? Math.round(elevationGainLoss(state.elevationProfile.map((p) => p.ele)).gain) : null;
  await db.put("routes", {
    id: newId("route"), name,
    waypoints: state.waypoints, geometry: state.geometry, steps: state.steps,
    distanceM: state.distanceM, durationS: state.durationS, gainM,
    elevationProfile: state.elevationProfile, style: $("route-style").value,
    avgSpeedKmh: state.avgSpeedKmh,
    savedAt: new Date().toISOString(),
  });
  state.routeName = name;
  $("route-name").value = name;
  renderSavedRoutes();
  toast(`「${name}」を端末に保存しました`);
}

$("save-route-open-btn").addEventListener("click", openSaveModal);
$("save-route-btn").addEventListener("click", openSaveModal);
$("save-modal-cancel").addEventListener("click", closeSaveModal);
$("save-modal").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeSaveModal(); });
$("save-modal-confirm").addEventListener("click", async () => {
  const name = $("save-modal-name").value.trim() || suggestedRouteName();
  closeSaveModal();
  await saveCurrentRoute(name);
});
$("save-modal-name").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("save-modal-confirm").click();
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
    currentMarker = L.marker([point.lat, point.lon], {
      interactive: false, keyboard: false, zIndexOffset: 1000,
      icon: L.divIcon({ className: "", html: '<div class="current-dot"><span class="current-pulse"></span></div>', iconSize: [22, 22], iconAnchor: [11, 11] }),
    }).addTo(map);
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
    trackCasing.setLatLngs(nav.track.map((p) => [p.lat, p.lon]));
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
  trackCasing.setLatLngs([]);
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
  drawSeriesChart($("ride-speed-chart"), (ride.track || []).map((p) => p.speedKmh), "#1565c0");
  drawSeriesChart($("ride-ele-chart"), (ride.track || []).map((p) => p.ele), "#039be5");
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
