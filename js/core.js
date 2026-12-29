// Pure logic: no DOM, no map library, no network.
// Kept separate so it can be unit-tested and reused in a future iOS (Capacitor/native) build.

export const TARGET_BBOX = { minLat: 34.50, maxLat: 36.50, minLon: 136.05, maxLon: 137.90 };
export const TARGET_PREFECTURES = ["岐阜県", "愛知県"];

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;

export function haversine(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function pathDistance(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversine(points[i - 1], points[i]);
  return total;
}

export function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x =
    Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
    Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function inTargetBbox(p) {
  return (
    p.lat >= TARGET_BBOX.minLat && p.lat <= TARGET_BBOX.maxLat &&
    p.lon >= TARGET_BBOX.minLon && p.lon <= TARGET_BBOX.maxLon
  );
}

// Sample up to `max` points evenly by distance along a polyline.
// Returns [{lat, lon, dist}] where dist is metres from the start.
export function sampleAlongPath(points, max = 100) {
  if (!points.length) return [];
  const total = pathDistance(points);
  if (points.length <= max || total === 0) {
    let d = 0;
    return points.map((p, i) => {
      if (i > 0) d += haversine(points[i - 1], p);
      return { lat: p.lat, lon: p.lon, dist: d };
    });
  }
  const step = total / (max - 1);
  const out = [{ lat: points[0].lat, lon: points[0].lon, dist: 0 }];
  let acc = 0;
  let nextAt = step;
  for (let i = 1; i < points.length; i++) {
    const seg = haversine(points[i - 1], points[i]);
    while (acc + seg >= nextAt && out.length < max - 1) {
      const t = seg === 0 ? 0 : (nextAt - acc) / seg;
      out.push({
        lat: points[i - 1].lat + (points[i].lat - points[i - 1].lat) * t,
        lon: points[i - 1].lon + (points[i].lon - points[i - 1].lon) * t,
        dist: nextAt,
      });
      nextAt += step;
    }
    acc += seg;
  }
  const last = points[points.length - 1];
  out.push({ lat: last.lat, lon: last.lon, dist: total });
  return out;
}

// Elevation gain/loss with light smoothing and a noise threshold,
// so GPS/DEM jitter does not inflate the gain.
export function elevationGainLoss(elevations, threshold = 3) {
  const vals = elevations.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (vals.length < 2) return { gain: 0, loss: 0, min: vals[0] ?? null, max: vals[0] ?? null };
  const smooth = vals.map((v, i) => {
    const a = vals[Math.max(0, i - 1)];
    const b = vals[Math.min(vals.length - 1, i + 1)];
    return (a + v + b) / 3;
  });
  // Keep endpoints exact so a simple climb reports its true gain.
  smooth[0] = vals[0];
  smooth[smooth.length - 1] = vals[vals.length - 1];
  let gain = 0, loss = 0, ref = smooth[0];
  for (let i = 1; i < smooth.length; i++) {
    const diff = smooth[i] - ref;
    if (diff >= threshold) { gain += diff; ref = smooth[i]; }
    else if (diff <= -threshold) { loss += -diff; ref = smooth[i]; }
  }
  // Remainder below threshold at the end still counts if it is the overall trend.
  const tail = smooth[smooth.length - 1] - ref;
  if (tail > 0 && gain === 0 && loss === 0) gain += tail;
  if (tail < 0 && gain === 0 && loss === 0) loss += -tail;
  return { gain, loss, min: Math.min(...vals), max: Math.max(...vals) };
}

// ---- Gradient （斜度） (v34) ----
// Gradient is rise over horizontal distance, in percent (10% = 10m up
// over 100m). Both GPS altitude and DEM terrain data are noisy at
// point-to-point scale, so every gradient here is a least-squares slope
// over a minimum distance window (regression over many points cancels
// jitter that a two-point difference would amplify), clamped to a
// road-plausible ±40% so one bad fix can never print an absurd value.
// These are estimates to read as a guide, not surveyed values.
export const GRADIENT_MAX_PCT = 40;

const clampGradient = (pct) =>
  Math.max(-GRADIENT_MAX_PCT, Math.min(GRADIENT_MAX_PCT, pct));

// Normalise profile/track points to [{dist, ele, t}] with cumulative
// distance: an explicit dist wins, otherwise haversine along lat/lon.
// Points without a finite elevation are dropped (distance still
// accumulates through them when coordinates are present).
function gradientPoints(points) {
  const out = [];
  let acc = 0;
  let prev = null;
  for (const p of points || []) {
    if (!p) continue;
    if (prev && typeof p.lat === "number" && typeof p.lon === "number" &&
        typeof prev.lat === "number" && typeof prev.lon === "number") {
      acc += haversine(prev, p);
    }
    if (typeof p.lat === "number" && typeof p.lon === "number") prev = p;
    const dist = typeof p.dist === "number" && Number.isFinite(p.dist) ? p.dist : acc;
    if (typeof p.ele !== "number" || !Number.isFinite(p.ele)) continue;
    if (out.length && dist <= out[out.length - 1].dist) continue;
    out.push({ dist, ele: p.ele, t: typeof p.t === "number" ? p.t : null });
  }
  return out;
}

// Least-squares slope (rise per metre) of ele against dist.
function regressionSlope(pts) {
  const n = pts.length;
  if (n < 2) return null;
  let sx = 0, sy = 0;
  for (const p of pts) { sx += p.dist; sy += p.ele; }
  const mx = sx / n, my = sy / n;
  let sxx = 0, sxy = 0;
  for (const p of pts) {
    const dx = p.dist - mx;
    sxx += dx * dx;
    sxy += dx * (p.ele - my);
  }
  if (sxx <= 0) return null;
  return sxy / sxx;
}

// Segment gradients for a route elevation profile or a recorded track.
// Segments are at least minSegmentM long (default 100m: shorter windows
// are dominated by altitude noise), at most 200m so a long ride still
// shows where the steep part is. Returns per-segment gradients (for
// colouring the profile) plus summary stats; maxUpPct/maxDownPct are
// null when there is not enough data to say anything honest.
export function gradientProfile(points, { minSegmentM = 100 } = {}) {
  const pts = gradientPoints(points);
  const empty = {
    segments: [], segmentM: minSegmentM, totalM: 0,
    maxUpPct: null, maxDownPct: null, avgUpPct: null, avgDownPct: null,
    steepestUp: null, steepestDown: null,
  };
  if (pts.length < 2) return empty;
  const start = pts[0].dist;
  const totalM = pts[pts.length - 1].dist - start;
  if (totalM < minSegmentM) return { ...empty, totalM };
  const segmentM = Math.min(200, Math.max(minSegmentM, totalM / 100));
  const segments = [];
  let idx = 0;
  for (let a = start; a < start + totalM - 1; a += segmentM) {
    const b = Math.min(a + segmentM, start + totalM);
    if (b - a < minSegmentM * 0.5 && segments.length) {
      segments[segments.length - 1].toM = totalM; // stub joins previous
      break;
    }
    while (idx < pts.length && pts[idx].dist < a) idx++;
    const inSeg = [];
    for (let j = idx; j < pts.length && pts[j].dist <= b; j++) inSeg.push(pts[j]);
    // Boundary points interpolated from neighbours so sparse profiles
    // (DEM samples can be 300m+ apart) still get a slope per segment.
    const eleAt = (d) => {
      if (d <= pts[0].dist) return pts[0].ele;
      if (d >= pts[pts.length - 1].dist) return pts[pts.length - 1].ele;
      let lo = 0, hi = pts.length - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid].dist <= d) lo = mid; else hi = mid; }
      const span = pts[hi].dist - pts[lo].dist;
      const t = span === 0 ? 0 : (d - pts[lo].dist) / span;
      return pts[lo].ele + (pts[hi].ele - pts[lo].ele) * t;
    };
    const segPts = [{ dist: a, ele: eleAt(a) },
      ...inSeg.filter((p) => p.dist > a && p.dist < b),
      { dist: b, ele: eleAt(b) }];
    const slope = regressionSlope(segPts);
    if (slope === null) continue;
    segments.push({
      fromM: a - start, toM: b - start,
      pct: clampGradient(slope * 100),
      eleFrom: segPts[0].ele, eleTo: segPts[segPts.length - 1].ele,
    });
  }
  if (!segments.length) return { ...empty, totalM, segmentM };
  let maxUp = null, maxDown = null;
  let upRise = 0, upDist = 0, downRise = 0, downDist = 0;
  for (const s of segments) {
    const len = s.toM - s.fromM;
    if (maxUp === null || s.pct > maxUp.pct) maxUp = s;
    if (maxDown === null || s.pct < maxDown.pct) maxDown = s;
    if (s.pct > 0.5) { upRise += (s.pct / 100) * len; upDist += len; }
    if (s.pct < -0.5) { downRise += (s.pct / 100) * len; downDist += len; }
  }
  return {
    segments, segmentM, totalM,
    maxUpPct: maxUp.pct, maxDownPct: maxDown.pct,
    avgUpPct: upDist ? (upRise / upDist) * 100 : null,
    avgDownPct: downDist ? (downRise / downDist) * 100 : null,
    steepestUp: maxUp, steepestDown: maxDown,
  };
}

// Current gradient while riding, from the recent track. Uses the last
// windowM of travel (default 50m) and needs at least minSpanM (30m) of
// it, at least 3 altitude points, and actual movement: below
// minSpeedKmh GPS altitude wander would print nonsense, so it returns
// null and the UI shows --%. A long time gap (pause / signal loss)
// inside the window cuts it, so pre-pause altitude never mixes in.
export function liveGradientPct(track, {
  windowM = 50, minSpanM = 30, speedKmh = null, minSpeedKmh = 3,
} = {}) {
  if (speedKmh !== null && speedKmh < minSpeedKmh) return null;
  const pts = gradientPoints(track);
  if (pts.length < 3) return null;
  const end = pts[pts.length - 1].dist;
  let recent = pts.filter((p) => p.dist >= end - windowM);
  // Cut at the last >60s gap so a pause restart starts fresh.
  for (let i = recent.length - 1; i > 0; i--) {
    if (recent[i].t !== null && recent[i - 1].t !== null &&
        recent[i].t - recent[i - 1].t > 60000) {
      recent = recent.slice(i);
      break;
    }
  }
  if (recent.length < 3) return null;
  const span = recent[recent.length - 1].dist - recent[0].dist;
  if (span < minSpanM) return null;
  const slope = regressionSlope(recent);
  if (slope === null) return null;
  return clampGradient(slope * 100);
}

// "+5.2%" uphill, "-3.0%" downhill, "0.0%" flat, "--%" when unknown.
export function formatGradientPct(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "--%";
  const rounded = Math.round(pct * 10) / 10;
  if (rounded === 0) return "0.0%";
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)}%`;
}

// Profile colour by gradient: blue downhill, green flat, then
// yellow -> orange -> red as the climb steepens.
export function gradientColor(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "#90a4ae";
  if (pct <= -8) return "#1565c0";
  if (pct <= -3) return "#42a5f5";
  if (pct < 3) return "#66bb6a";
  if (pct < 6) return "#fdd835";
  if (pct < 9) return "#fb8c00";
  if (pct < 12) return "#e53935";
  return "#8e0000";
}

// Distance from a point to a polyline, plus progress (metres along the line)
// of the closest point. Uses a local equirectangular projection: fine at route scale.
export function nearestOnPath(point, path) {
  if (!path.length) return { distance: Infinity, progress: 0, index: -1 };
  const kx = rad(1) * R * Math.cos(rad(point.lat));
  const ky = rad(1) * R;
  const px = point.lon * kx, py = point.lat * ky;
  let best = { distance: Infinity, progress: 0, index: 0 };
  let acc = 0;
  for (let i = 1; i < path.length; i++) {
    const ax = path[i - 1].lon * kx, ay = path[i - 1].lat * ky;
    const bx = path[i].lon * kx, by = path[i].lat * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const segLen = haversine(path[i - 1], path[i]);
    let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + dx * t, cy = ay + dy * t;
    const d = Math.hypot(px - cx, py - cy);
    if (d < best.distance) best = {
      distance: d, progress: acc + segLen * t, index: i - 1,
      point: { lat: path[i - 1].lat + (path[i].lat - path[i - 1].lat) * t,
               lon: path[i - 1].lon + (path[i].lon - path[i - 1].lon) * t },
    };
    acc += segLen;
  }
  if (path.length === 1) {
    best = { distance: haversine(point, path[0]), progress: 0, index: 0,
             point: { lat: path[0].lat, lon: path[0].lon } };
  }
  return best;
}

// Off-route rejoin guidance (v35): everything here is computed from the
// already-downloaded route geometry and the GPS fix, so it works fully
// offline. Rerouting (a new road route) needs the network; pointing back
// to the nearest point on the existing route does not.
// Returns null while within thresholdM of the route, otherwise
// {distanceM, bearingDeg, rejoinPoint, progressM} where bearingDeg is
// the true-north bearing from the rider to the nearest route point.
export const OFF_ROUTE_THRESHOLD_M = 60;
export function offRouteGuidance(point, geometry, thresholdM = OFF_ROUTE_THRESHOLD_M) {
  if (!point || !geometry || geometry.length < 2) return null;
  const near = nearestOnPath(point, geometry);
  if (!near.point || near.distance <= thresholdM) return null;
  return {
    distanceM: near.distance,
    bearingDeg: bearing(point, near.point),
    rejoinPoint: near.point,
    progressM: near.progress,
  };
}

// Screen-space arrow rotation for the rejoin guidance: 0 = straight up
// on screen. In heading-up the map is rotated by -heading, so the arrow
// (drawn outside the rotating map) turns by bearing - heading; north-up
// (headingDeg null) it is just the true bearing.
export function relativeBearingDeg(targetBearingDeg, headingDeg) {
  const rel = headingDeg == null ? targetBearingDeg : targetBearingDeg - headingDeg;
  return ((rel % 360) + 360) % 360;
}

// Ray-casting point-in-polygon; polygon is [{lat, lon}, ...] (open or
// closed ring). Used to name the park a public toilet sits in.
export function pointInPolygon(point, polygon) {
  if (!polygon || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a.lat > point.lat) !== (b.lat > point.lat) &&
        point.lon < ((b.lon - a.lon) * (point.lat - a.lat)) / (b.lat - a.lat) + a.lon) {
      inside = !inside;
    }
  }
  return inside;
}

// Manual-pause resume detector. Recording never auto-pauses (v28: a
// forgotten pause must not lose the ride); instead, while the rider has
// manually paused, sustained movement auto-resumes recording.
// Feed {t (ms), speedKmh, movedM}; returns true when recording should resume.
export class PauseResumeDetector {
  constructor({ resumeAboveKmh = 5, resumeAfterMs = 3000, resumeMovedM = 25 } = {}) {
    this.resumeAboveKmh = resumeAboveKmh;
    this.resumeAfterMs = resumeAfterMs;
    this.resumeMovedM = resumeMovedM;
    this.fastSince = null;
    this.movedM = 0;
  }
  reset() { this.fastSince = null; this.movedM = 0; }
  update({ t, speedKmh, movedM = 0 }) {
    if (speedKmh >= this.resumeAboveKmh) {
      if (this.fastSince === null) this.fastSince = t;
      this.movedM += movedM;
      if (t - this.fastSince >= this.resumeAfterMs || this.movedM >= this.resumeMovedM) {
        this.reset();
        return true;
      }
    } else {
      this.fastSince = null;
      this.movedM = 0;
    }
    return false;
  }
}

// Stopped-time accounting only (never stops recording): below this speed
// the timer counts time as stopped so moving average stays meaningful.
export const STOPPED_BELOW_KMH = 3;
export function isStoppedSpeed(speedKmh) {
  return !(speedKmh >= STOPPED_BELOW_KMH);
}

export function averageSpeedKmh(distanceM, movingMs) {
  if (!movingMs || movingMs <= 0) return 0;
  return (distanceM / 1000) / (movingMs / 3600000);
}

// Plausibility filter for live GPS samples during a ride.
//
// A single GPS "jump" must not add phantom distance or destroy the
// recorded maximum speed, so a sample is only accepted when the segment
// from the previous accepted point is physically plausible for a bicycle:
// an absolute speed cap plus an acceleration limit on the reported /
// derived speed. When the GPS speed is missing it is derived from the
// position change; when both exist they are cross-checked so a speed
// spike that disagrees with the actual movement is pulled back.
//
// If the receiver genuinely re-acquires somewhere else (tunnel exit,
// long signal loss), several mutually consistent samples at the new
// location re-anchor the track *without* counting the jump as distance.
//
// Distance is emitted from a separate anchor once the rider has moved
// far enough from it, which keeps standstill jitter out of the total
// while still counting slow climbing (where each 1 s segment is < 2 m).
export class RideSampleFilter {
  constructor({
    maxSpeedKmh = 90,
    accelKmhPerSec = 9,
    brakeKmhPerSec = 22,
    jumpConfirmSamples = 3,
    jumpConfirmMs = 2000,
  } = {}) {
    this.maxSpeedKmh = maxSpeedKmh;
    this.accelKmhPerSec = accelKmhPerSec;
    this.brakeKmhPerSec = brakeKmhPerSec;
    this.jumpConfirmSamples = jumpConfirmSamples;
    this.jumpConfirmMs = jumpConfirmMs;
    this.reset();
  }

  reset(point = null) {
    this.last = point
      ? { lat: point.lat, lon: point.lon, t: point.t, speedKmh: point.speedKmh || 0 }
      : null;
    this.anchor = this.last ? { lat: this.last.lat, lon: this.last.lon } : null;
    this.pendingJump = null;
  }

  #candidateSpeed({ gpsSpeedKmh, derivedKmh, accuracyM, dtS, previousSpeedKmh }) {
    const gps = typeof gpsSpeedKmh === "number" && Number.isFinite(gpsSpeedKmh) &&
      gpsSpeedKmh >= 0 && gpsSpeedKmh <= this.maxSpeedKmh
      ? gpsSpeedKmh : null;
    let candidate;
    if (gps !== null && derivedKmh !== null) {
      // Cross-check: allow disagreement proportional to the position
      // accuracy, but never let one source run far ahead of the other.
      const tolerance = 8 + Math.min(18, ((accuracyM || 10) * 1.8) / Math.max(dtS, 0.5));
      candidate = Math.max(derivedKmh - tolerance, Math.min(gps, derivedKmh + tolerance));
    } else {
      candidate = gps ?? derivedKmh ?? previousSpeedKmh ?? 0;
    }
    candidate = Math.max(0, Math.min(this.maxSpeedKmh, candidate));
    if (typeof previousSpeedKmh === "number") {
      const spanS = Math.min(Math.max(dtS, 0), 5);
      const upper = previousSpeedKmh + 3 + this.accelKmhPerSec * spanS;
      const lower = Math.max(0, previousSpeedKmh - 5 - this.brakeKmhPerSec * spanS);
      candidate = Math.max(lower, Math.min(candidate, upper));
    }
    return candidate;
  }

  #accept(sample, speedKmh, { reanchored = false } = {}) {
    let movedM = 0;
    if (reanchored || !this.anchor) {
      this.anchor = { lat: sample.lat, lon: sample.lon };
    } else {
      const fromAnchorM = haversine(this.anchor, sample);
      const thresholdM = Math.max(5, Math.min(15, (sample.accuracyM || 10) * 0.75));
      if (fromAnchorM >= thresholdM) {
        movedM = fromAnchorM;
        this.anchor = { lat: sample.lat, lon: sample.lon };
      }
    }
    this.last = { lat: sample.lat, lon: sample.lon, t: sample.t, speedKmh };
    this.pendingJump = null;
    return { accepted: true, movedM, speedKmh, reanchored };
  }

  // sample: {lat, lon, t (ms), gpsSpeedKmh?, accuracyM?}
  // returns {accepted, movedM, rawMovedM, speedKmh, derivedKmh, reanchored, reason?}
  update(sample) {
    if (!sample || !Number.isFinite(sample.lat) || !Number.isFinite(sample.lon) ||
        !Number.isFinite(sample.t)) {
      return { accepted: false, movedM: 0, rawMovedM: 0, speedKmh: this.last?.speedKmh || 0, derivedKmh: null, reanchored: false, reason: "invalid" };
    }
    if (!this.last) {
      const speedKmh = this.#candidateSpeed({
        gpsSpeedKmh: sample.gpsSpeedKmh, derivedKmh: null,
        accuracyM: sample.accuracyM, dtS: 0, previousSpeedKmh: null,
      });
      return { ...this.#accept(sample, speedKmh), rawMovedM: 0, derivedKmh: null };
    }

    const dtS = (sample.t - this.last.t) / 1000;
    const rawMovedM = haversine(this.last, sample);
    if (dtS <= 0) {
      return { accepted: false, movedM: 0, rawMovedM, speedKmh: this.last.speedKmh, derivedKmh: null, reanchored: false, reason: "out-of-order" };
    }
    const derivedKmh = (rawMovedM / dtS) * 3.6;
    // A segment is implausible when it needs more than the speed cap, or
    // an acceleration a bicycle cannot do, allowing a little extra for
    // the reported position accuracy. (Deceleration is not checked: a
    // short segment can only under-count distance, never invent it.)
    const allowanceM = Math.max(10, Math.min(30, (sample.accuracyM || 10) * 1.5));
    const speedToleranceKmh = 8 + Math.min(18, ((sample.accuracyM || 10) * 1.8) / Math.max(dtS, 0.5));
    const derivedUpperKmh = Math.min(
      this.maxSpeedKmh,
      this.last.speedKmh + 3 + this.accelKmhPerSec * Math.min(dtS, 5) + speedToleranceKmh,
    );
    const plausible = rawMovedM <= allowanceM ||
      (rawMovedM <= (this.maxSpeedKmh / 3.6) * dtS + allowanceM && derivedKmh <= derivedUpperKmh);

    if (!plausible) {
      // Track the would-be new location: only a run of mutually
      // consistent samples there re-anchors (without counting the jump).
      const pending = this.pendingJump;
      if (pending) {
        const pDtS = (sample.t - pending.last.t) / 1000;
        const pMovedM = haversine(pending.last, sample);
        if (pDtS > 0 && pMovedM <= (this.maxSpeedKmh / 3.6) * pDtS + allowanceM) {
          pending.last = { lat: sample.lat, lon: sample.lon, t: sample.t };
          pending.count += 1;
          pending.derivedKmh = (pMovedM / pDtS) * 3.6;
        } else {
          this.pendingJump = null;
        }
      }
      if (!this.pendingJump) {
        this.pendingJump = {
          first: { lat: sample.lat, lon: sample.lon, t: sample.t },
          last: { lat: sample.lat, lon: sample.lon, t: sample.t },
          count: 1,
          derivedKmh: null,
        };
      }
      const jump = this.pendingJump;
      if (jump.count >= this.jumpConfirmSamples && sample.t - jump.first.t >= this.jumpConfirmMs) {
        const speedKmh = this.#candidateSpeed({
          gpsSpeedKmh: sample.gpsSpeedKmh, derivedKmh: jump.derivedKmh,
          accuracyM: sample.accuracyM, dtS, previousSpeedKmh: this.last.speedKmh,
        });
        return { ...this.#accept(sample, speedKmh, { reanchored: true }), rawMovedM, derivedKmh };
      }
      return { accepted: false, movedM: 0, rawMovedM, speedKmh: this.last.speedKmh, derivedKmh, reanchored: false, reason: "gps-jump" };
    }

    const speedKmh = this.#candidateSpeed({
      gpsSpeedKmh: sample.gpsSpeedKmh, derivedKmh,
      accuracyM: sample.accuracyM, dtS, previousSpeedKmh: this.last.speedKmh,
    });
    return { ...this.#accept(sample, speedKmh), rawMovedM, derivedKmh };
  }
}

export function summarizeRides(rides) {
  const total = { count: rides.length, distanceM: 0, movingMs: 0, gainM: 0 };
  const byMonth = new Map();
  for (const r of rides) {
    total.distanceM += r.distanceM || 0;
    total.movingMs += r.movingMs || 0;
    total.gainM += r.gainM || 0;
    const key = (r.startedAt || "").slice(0, 7); // YYYY-MM
    if (!byMonth.has(key)) byMonth.set(key, { month: key, count: 0, distanceM: 0, movingMs: 0, gainM: 0 });
    const m = byMonth.get(key);
    m.count += 1;
    m.distanceM += r.distanceM || 0;
    m.movingMs += r.movingMs || 0;
    m.gainM += r.gainM || 0;
  }
  return { total, months: [...byMonth.values()].sort((a, b) => b.month.localeCompare(a.month)) };
}

// Downsample a recorded track for storage: keep a point when it is at least
// minDistM from the last kept point or minGapMs later; always keep first/last.
export function thinTrack(track, { minDistM = 8, minGapMs = 10000, maxPoints = 4000 } = {}) {
  if (track.length <= 2) return [...track];
  const out = [track[0]];
  for (let i = 1; i < track.length - 1; i++) {
    const last = out[out.length - 1];
    if (haversine(last, track[i]) >= minDistM || track[i].t - last.t >= minGapMs) out.push(track[i]);
  }
  out.push(track[track.length - 1]);
  if (out.length <= maxPoints) return out;
  const stride = Math.ceil(out.length / maxPoints);
  const capped = out.filter((_, i) => i % stride === 0);
  if (capped[capped.length - 1] !== out[out.length - 1]) capped.push(out[out.length - 1]);
  return capped;
}

// Prepare a saved ride track for the history-detail map. Coordinates can
// come from an older local record, JSON import, or a cloud copy whose track
// was thinned to fit Firestore, so invalid points are ignored rather than
// breaking the whole detail view. Consecutive duplicates are collapsed;
// a loop whose start and finish coincide still keeps both endpoints.
export function rideTrackMapData(track) {
  const points = [];
  for (const point of Array.isArray(track) ? track : []) {
    const lat = Number(point?.lat);
    const lon = Number(point?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
        lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    const previous = points[points.length - 1];
    if (previous && previous.lat === lat && previous.lon === lon) continue;
    points.push({ lat, lon });
  }
  if (!points.length) {
    return { points, start: null, goal: null, bounds: null, hasTrack: false, isSinglePoint: false };
  }
  const lats = points.map((point) => point.lat);
  const lons = points.map((point) => point.lon);
  return {
    points,
    start: points[0],
    goal: points[points.length - 1],
    bounds: {
      minLat: Math.min(...lats), maxLat: Math.max(...lats),
      minLon: Math.min(...lons), maxLon: Math.max(...lons),
    },
    hasTrack: points.length >= 2,
    isSinglePoint: points.length === 1,
  };
}

export function simpleHash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export function coordKey(p, digits = 5) {
  return `${p.lat.toFixed(digits)},${p.lon.toFixed(digits)}`;
}

const esc = (s) => String(s ?? "").replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));

export function toGpx({ name, points, track = false }) {
  const pts = points.map((p) => {
    const ele = typeof p.ele === "number" ? `<ele>${p.ele.toFixed(1)}</ele>` : "";
    const time = p.t ? `<time>${new Date(p.t).toISOString()}</time>` : "";
    const tag = track ? "trkpt" : "rtept";
    return `    <${tag} lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">${ele}${time}</${tag}>`;
  }).join("\n");
  const body = track
    ? `  <trk><name>${esc(name)}</name><trkseg>\n${pts}\n  </trkseg></trk>`
    : `  <rte><name>${esc(name)}</name>\n${pts}\n  </rte>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="roadbike-route-navi" xmlns="http://www.topografix.com/GPX/1/1">\n  <metadata><name>${esc(name)}</name></metadata>\n${body}\n</gpx>\n`;
}

// GPX reader for route import. Handles the shapes Strava / Garmin /
// RideWithGPS actually export: trkpt (activity/course), rtept (route),
// wpt-only files, namespace prefixes (<gpx:trkpt>), lon-before-lat
// attribute order, single-quoted attributes, CDATA / entity-escaped
// names, and <ele> with surrounding whitespace. Track points win over
// route points win over waypoints, so course-point <wpt> entries that
// some exporters sprinkle alongside a track do not pollute the route.
const GPX_TAG = (name) => new RegExp(
  `<(?:[\\w.-]+:)?${name}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>)`, "g");
const gpxAttr = (attrs, name) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs || "");
  return m ? (m[1] ?? m[2]) : null;
};
const decodeXmlText = (t) => String(t ?? "")
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&(#x?[0-9a-fA-F]+|lt|gt|amp|apos|quot);/g, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return { lt: "<", gt: ">", amp: "&", apos: "'", quot: '"' }[e] ?? m;
  })
  .trim();

export function looksLikeGpx(text) {
  return /<(?:[\w.-]+:)?gpx[\s>]/.test(String(text ?? "").slice(0, 65536));
}

export function parseGpx(text) {
  const src = String(text ?? "");
  const collect = (tag) => {
    const pts = [];
    const re = GPX_TAG(tag);
    let m;
    while ((m = re.exec(src)) !== null) {
      const lat = parseFloat(gpxAttr(m[1], "lat"));
      const lon = parseFloat(gpxAttr(m[1], "lon"));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
      const eleMatch = /<(?:[\w.-]+:)?ele>\s*([\d.+-]+)\s*<\/(?:[\w.-]+:)?ele>/.exec(m[2] || "");
      pts.push({ lat, lon, ele: eleMatch ? parseFloat(eleMatch[1]) : undefined });
    }
    return pts;
  };
  const points = collect("trkpt").length ? collect("trkpt")
    : collect("rtept").length ? collect("rtept") : collect("wpt");
  // Prefer a track/route name over the first <name> in the file, which
  // in some exports is a waypoint or author name.
  let name = "";
  for (const section of ["trk", "rte", "metadata"]) {
    const sec = GPX_TAG(section).exec(src);
    const nm = sec && /<(?:[\w.-]+:)?name>([\s\S]*?)<\/(?:[\w.-]+:)?name>/.exec(sec[2] || "");
    if (nm && decodeXmlText(nm[1])) { name = decodeXmlText(nm[1]); break; }
  }
  if (!name) {
    const nm = /<(?:[\w.-]+:)?name>([\s\S]*?)<\/(?:[\w.-]+:)?name>/.exec(src);
    name = nm ? decodeXmlText(nm[1]) : "";
  }
  return { name, points, isGpx: looksLikeGpx(src) };
}

export function formatDistance(m) {
  if (!Number.isFinite(m)) return "--";
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "--:--";
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const min = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(min).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function turnLabel(modifier, type) {
  if (type === "arrive") return "目的地";
  if (type === "depart") return "出発";
  switch (modifier) {
    case "left": return "左折";
    case "right": return "右折";
    case "slight left": return "やや左";
    case "slight right": return "やや右";
    case "sharp left": return "鋭角に左";
    case "sharp right": return "鋭角に右";
    case "uturn": return "Uターン";
    case "straight": return "直進";
    default: return "直進";
  }
}

// Estimated riding time from distance and an assumed average speed.
// Stopped time (signals, rests) is NOT included.
export function estimateDurationS(distanceM, avgSpeedKmh) {
  if (!Number.isFinite(distanceM) || distanceM <= 0) return 0;
  const kmh = Number.isFinite(avgSpeedKmh) && avgSpeedKmh > 0 ? avgSpeedKmh : 20;
  return distanceM / (kmh * 1000 / 3600);
}

const COMPASS_16 = ["北", "北北東", "北東", "東北東", "東", "東南東", "南東", "南南東",
  "南", "南南西", "南西", "西南西", "西", "西北西", "北西", "北北西"];

export function compassLabel(deg) {
  if (!Number.isFinite(deg)) return "--";
  const idx = Math.round((((deg % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS_16[idx];
}

// ---- Heading-up navigation (v29) ----
// Pure helpers for rotating the map so the direction of travel is up,
// cycle-computer style. The UI rotates the whole Leaflet container with
// CSS (basemap + route line + markers together, so overlays can never
// drift from the basemap, and the raster fallback rotates identically).

export function normalizeHeading(deg) {
  if (!Number.isFinite(deg)) return null;
  return ((deg % 360) + 360) % 360;
}

// Signed shortest turn from one heading to another, in (-180, 180].
export function headingDeltaDeg(fromDeg, toDeg) {
  const from = normalizeHeading(fromDeg);
  const to = normalizeHeading(toDeg);
  if (from === null || to === null) return 0;
  let diff = to - from;
  if (diff > 180) diff -= 360;
  if (diff <= -180) diff += 360;
  return diff;
}

// Smooths raw GPS heading so the map does not jitter or snap around.
// Below minSpeedKmh the last heading is held (GPS heading is meaningless
// at a standstill); each update moves only part-way toward the new
// heading and never more than maxStepDeg, so a corner sweeps round
// over about a second instead of jumping.
export class HeadingSmoother {
  constructor({ minSpeedKmh = 5, alpha = 0.4, maxStepDeg = 30, deadbandDeg = 1.5 } = {}) {
    this.minSpeedKmh = minSpeedKmh;
    this.alpha = alpha;
    this.maxStepDeg = maxStepDeg;
    this.deadbandDeg = deadbandDeg;
    this.headingDeg = null;
  }
  reset(headingDeg = null) {
    this.headingDeg = normalizeHeading(headingDeg);
    return this.headingDeg;
  }
  update(headingDeg, speedKmh, { force = false, responsive = false } = {}) {
    const target = normalizeHeading(headingDeg);
    if (target === null) return this.headingDeg;
    if (this.headingDeg === null) {
      // First heading: only adopt a believable one. A route-derived
      // heading (force) is believable even at a standstill; a raw GPS
      // heading below minSpeedKmh is not (v31: adopting one at ~1km/h
      // left the map rotated to a stale 109 degrees at a standstill).
      if (force || speedKmh >= this.minSpeedKmh) this.headingDeg = target;
      return this.headingDeg;
    }
    if (!force && !(speedKmh >= this.minSpeedKmh)) return this.headingDeg; // hold while stopped/slow
    const diff = headingDeltaDeg(this.headingDeg, target);
    if (Math.abs(diff) < this.deadbandDeg) return this.headingDeg;
    // Responsive (v36): while actually moving, the map must track the
    // real direction of travel closely -- even reversing against the
    // route -- so large turns converge in a couple of updates instead
    // of sweeping slowly. Small corrections keep the gentle smoothing.
    const alpha = responsive && Math.abs(diff) > 45 ? 0.75 : this.alpha;
    const cap = responsive && Math.abs(diff) > 45 ? 120 : this.maxStepDeg;
    const step = Math.max(-cap, Math.min(cap, diff * alpha));
    this.headingDeg = normalizeHeading(this.headingDeg + step);
    return this.headingDeg;
  }
}

// CSS rotation that puts a heading at the top of the screen. Headings
// are clockwise from north; CSS rotate() is clockwise on screen, so a
// road running east (90) needs rotate(-90) to point up. Pinned by tests.
export function mapRotationForHeading(headingDeg) {
  const heading = normalizeHeading(headingDeg);
  return heading === null || heading === 0 ? 0 : -heading;
}

// Heading of the route itself a little ahead of the rider. Since v36
// this is only the initial heading before the rider's real direction
// of travel is known; while moving, actual movement always wins.
// Returns null when there is no usable route or the rider is farther
// than maxOffRouteM from it.
export function routeAheadHeading(point, geometry, { lookaheadM = 40, maxOffRouteM = 60 } = {}) {
  if (!point || !geometry || geometry.length < 2) return null;
  const near = nearestOnPath(point, geometry);
  if (!Number.isFinite(near.distance) || near.distance > maxOffRouteM) return null;
  const cum = [0];
  for (let i = 1; i < geometry.length; i++) {
    cum.push(cum[i - 1] + haversine(geometry[i - 1], geometry[i]));
  }
  const total = cum[cum.length - 1];
  if (!(total > 0)) return null;
  const fromM = Math.min(near.progress, total);
  const aheadM = Math.min(total, fromM + lookaheadM);
  // Near the goal there is no road ahead left: use the final stretch so
  // the map keeps the direction of the last segment instead of flipping.
  const from = aheadM - fromM >= 10
    ? pointAtDistance(geometry, cum, fromM)
    : pointAtDistance(geometry, cum, Math.max(0, total - lookaheadM));
  const ahead = pointAtDistance(geometry, cum, aheadM);
  if (!from || !ahead || haversine(from, ahead) < 5) return null;
  return {
    headingDeg: bearing(from, ahead),
    distanceM: near.distance,
    progressM: near.progress,
    aheadPoint: ahead,
  };
}

// Which heading the heading-up map should use (v36). The rider's
// actual direction of travel always wins while moving: position-change
// movement first, then GPS heading, even when riding a different road
// or against the route -- the direction of travel must point up the
// screen. Route direction is only an initial value before any real
// heading is known (start of a ride, standstill). Below minSpeedKmh
// GPS/movement headings are not trusted and the last real heading is
// held.
export function chooseNavHeading({
  routeHeadingDeg = null, movementHeadingDeg = null, gpsHeadingDeg = null,
  speedKmh = 0, lastHeadingDeg = null, minSpeedKmh = 5,
} = {}) {
  const last = normalizeHeading(lastHeadingDeg);
  if (speedKmh >= minSpeedKmh) {
    const movement = normalizeHeading(movementHeadingDeg);
    if (movement !== null) return { headingDeg: movement, source: "movement" };
    const gps = normalizeHeading(gpsHeadingDeg);
    if (gps !== null) return { headingDeg: gps, source: "gps" };
    if (last !== null) return { headingDeg: last, source: "held" };
  } else if (last !== null) {
    return { headingDeg: last, source: "held" };
  }
  const route = normalizeHeading(routeHeadingDeg);
  if (route !== null) return { headingDeg: route, source: "route" };
  return null;
}

// Cumulative (unwrapped) angle nearest to the previous one, so a CSS
// rotate() transition always takes the short way round instead of
// spinning back through 360 degrees at the north crossing.
export function unwrapAngleDeg(previousDeg, targetDeg) {
  const target = normalizeHeading(targetDeg);
  if (target === null) return previousDeg ?? 0;
  if (!Number.isFinite(previousDeg)) return target > 180 ? target - 360 : target;
  return previousDeg + headingDeltaDeg(previousDeg, target);
}

// Automatic navigation zoom: zoomed right in at low speed (a phone-width
// screen shows roughly 190m across at z18, 270m at z17.5 around
// latitude 35), easing out as speed rises so more road ahead is visible.
// Hysteresis: if the current zoom is already within half a level of the
// target, keep it, so hovering near a band edge does not pump the zoom.
export function navZoomForSpeed(speedKmh, currentZoom = null) {
  const kmh = Number.isFinite(speedKmh) && speedKmh > 0 ? speedKmh : 0;
  const target = kmh < 8 ? 18
    : kmh < 18 ? 17.5
    : kmh < 30 ? 17
    : 16.5;
  if (Number.isFinite(currentZoom) && Math.abs(currentZoom - target) <= 0.5) {
    return currentZoom;
  }
  return target;
}

// Ground metres per screen pixel for Web Mercator at a latitude/zoom.
export function metersPerPixel(lat, zoom) {
  return (156543.03392 * Math.cos(rad(lat))) / 2 ** zoom;
}

// Point reached by travelling distM metres from `point` along a bearing.
export function destinationPoint(point, bearingDeg, distM) {
  const delta = distM / R;
  const theta = rad(bearingDeg);
  const phi1 = rad(point.lat);
  const lambda1 = rad(point.lon);
  const phi2 = Math.asin(
    Math.sin(phi1) * Math.cos(delta) +
    Math.cos(phi1) * Math.sin(delta) * Math.cos(theta));
  const lambda2 = lambda1 + Math.atan2(
    Math.sin(theta) * Math.sin(delta) * Math.cos(phi1),
    Math.cos(delta) - Math.sin(phi1) * Math.sin(phi2));
  return { lat: (phi2 * 180) / Math.PI, lon: (lambda2 * 180) / Math.PI };
}

// Map centre for heading-up: ahead of the rider along the heading, so
// the rider marker sits low on screen (riderYRatio of the viewport
// height) and most of the map shows the road ahead, like a cycle
// computer. With no heading yet the rider stays centred.
export function headingUpCenter(point, headingDeg, zoom, viewportHeightPx, riderYRatio = 0.68) {
  const heading = normalizeHeading(headingDeg);
  if (heading === null || !Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) {
    return { lat: point.lat, lon: point.lon };
  }
  const offsetPx = Math.max(0, riderYRatio - 0.5) * viewportHeightPx;
  const offsetM = offsetPx * metersPerPixel(point.lat, zoom);
  return destinationPoint(point, heading, offsetM);
}

// ---- 3D tilt navigation (v33) ----
// Cycle-computer style perspective: the same enlarged Leaflet container
// is rotateX()-tilted after the heading-up rotate(), so the road ahead
// (top of screen) recedes and narrows while the rider stays low. 35
// degrees keeps labels readable (vertical compression is cos35 ~ 0.82
// before perspective) while still showing noticeably more road ahead.
// Basemap, route/track lines and markers tilt together inside the one
// container, so nothing can drift; the raster fallback tilts identically.
export const NAV_TILT_DEG = 35;

// Perspective distance for the tilt. Generous (weak distortion) so the
// far end of the map does not shrink to unreadable text.
export function navTiltPerspectivePx(viewportHeightPx) {
  const h = Number.isFinite(viewportHeightPx) && viewportHeightPx > 0 ? viewportHeightPx : 400;
  return Math.round(Math.min(1400, Math.max(900, h * 3.5)));
}

// Screen Y of a map-plane point `planeYPx` below the container centre
// after rotateX(tilt) with the given perspective (CSS: +Y down, the top
// of the plane tips away from the viewer and compresses toward centre).
export function navTiltProjectY(planeYPx, tiltDeg = NAV_TILT_DEG, perspectivePx = 1200) {
  const t = (tiltDeg * Math.PI) / 180;
  return (planeYPx * Math.cos(t) * perspectivePx) /
    (perspectivePx - planeYPx * Math.sin(t));
}

// Inverse of navTiltProjectY: plane Y that lands on a given screen Y.
export function navTiltPlaneY(screenYPx, tiltDeg = NAV_TILT_DEG, perspectivePx = 1200) {
  const t = (tiltDeg * Math.PI) / 180;
  return (screenYPx * perspectivePx) /
    (Math.cos(t) * perspectivePx + screenYPx * Math.sin(t));
}

// How much bigger than the viewport diagonal the square map container
// must be so the tilted plane still covers every viewport corner (no
// blank wedges at the top). Each screen corner is inverse-projected
// onto the plane; the container's inscribed circle (radius diagonal/2,
// the part guaranteed present at any heading rotation) must reach the
// farthest corner. Enlarging the container instead of CSS-scaling keeps
// the zoom near the rider unchanged and simply renders more map ahead.
export function navTiltOversize(viewportWidthPx, viewportHeightPx,
  tiltDeg = NAV_TILT_DEG, perspectivePx = navTiltPerspectivePx(viewportHeightPx)) {
  const w = viewportWidthPx;
  const h = viewportHeightPx;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 1;
  const t = (tiltDeg * Math.PI) / 180;
  let farthest = 0;
  for (const screenX of [-w / 2, w / 2]) {
    for (const screenY of [-h / 2, h / 2]) {
      const planeY = navTiltPlaneY(screenY, tiltDeg, perspectivePx);
      const planeX = (screenX * (perspectivePx - planeY * Math.sin(t))) / perspectivePx;
      farthest = Math.max(farthest, Math.hypot(planeX, planeY));
    }
  }
  const inscribedRadius = Math.hypot(w, h) / 2;
  return Math.max(1, (farthest / inscribedRadius) * 1.02);
}

// riderYRatio to pass to headingUpCenter so that, after tilt
// compression, the rider marker still sits at `targetRatio` of the
// screen height (low, with the road ahead filling the map).
export function nav3dRiderYRatio(viewportHeightPx, targetRatio = 0.7,
  tiltDeg = NAV_TILT_DEG, perspectivePx = navTiltPerspectivePx(viewportHeightPx)) {
  const h = viewportHeightPx;
  if (!Number.isFinite(h) || h <= 0) return targetRatio;
  const planeY = navTiltPlaneY((targetRatio - 0.5) * h, tiltDeg, perspectivePx);
  return Math.min(0.85, Math.max(0.5, 0.5 + planeY / h));
}

// CSS transform for the map container. Order matters: rotate() first
// puts the heading up in the plane, then rotateX() tilts that plane
// away at the top; perspective() must wrap both. With no tilt this is
// exactly the v29/v31 2D rotation.
export function navMapTransform({ rotationDeg = 0, tiltDeg = 0, perspectivePx = 1200 } = {}) {
  const rot = Math.round(rotationDeg * 100) / 100;
  if (!tiltDeg) return `rotate(${rot}deg)`;
  return `perspective(${Math.round(perspectivePx)}px) rotateX(${tiltDeg}deg) rotate(${rot}deg)`;
}

// How far a tapped point may be from the nearest rideable road before we
// refuse to place a pin. Zoomed out, one finger tap covers many metres,
// so the allowance grows a little; the pin still always lands ON a road.
// Wide arterial roads (国道248号など) have sidewalks far from the road
// centreline OSRM snaps to, so a named national/prefectural/arterial road
// gets extra allowance — still bounded, never "anywhere".
export function snapThresholdM(zoom) {
  if (!Number.isFinite(zoom)) return 90;
  // Zoomed right in (17+), a tap is precise, so keep the allowance tight:
  // that is what lets a narrow street running alongside a big road
  // (国道248号・可児バイパスの下の側道など) be picked instead of the
  // arterial next to it. Zoom 15 and below keep the long-standing values.
  if (zoom >= 19) return 25;
  if (zoom >= 18) return 35;
  if (zoom >= 17) return 50;
  if (zoom >= 16) return 70;
  if (zoom >= 15) return 90;
  if (zoom >= 14) return 115;
  if (zoom >= 13) return 140;
  return 165;
}

export function isMajorRoadName(name = "") {
  return /国道|県道|都道|府道|道道|バイパス|幹線|環状|大通り|通り/.test(String(name));
}

// Expressways / motorways must never become a bicycle pin, even though
// the car profile (needed for trunk roads, see below) can see them.
export function isExpresswayName(name = "") {
  return /高速|自動車道|有料道路|ジャンクション|インターチェンジ/.test(String(name));
}

// The FOSSGIS OSRM bicycle profile EXCLUDES trunk roads (highway=trunk),
// which is what most national routes are in OSM (国道248号 verified
// 2026-12-26 at 豊田/瀬戸/多治見: routed-bike nearest snapped to a side
// street 7-69m away, routed-car snapped to 国道248号 at ~0m). So pins
// need candidates from BOTH profiles: bike for ordinary streets, car for
// trunk/national roads a bicycle may legally use (signs permitting).
// Merge + dedupe: same spot from both profiles collapses to one candidate
// (bike wins, it is the bicycle-legal one); expressways are dropped.
export function mergeSnapCandidates(bikeList = [], carList = []) {
  const out = [];
  const add = (c, profile) => {
    if (!c || !Number.isFinite(c.lat) || !Number.isFinite(c.lon)) return;
    if (profile === "car" && isExpresswayName(c.name)) return;
    // Same road seen by both profiles lands within a few metres; a
    // parallel side street is further away and must stay a separate choice.
    const dup = out.find((o) => haversine(o, c) < 6 &&
      (o.name === (c.name || "") || !o.name || !c.name));
    if (dup) {
      if (!dup.name && c.name) dup.name = c.name;
      return;
    }
    out.push({ lat: c.lat, lon: c.lon, distance: c.distance ?? 0, name: c.name || "", profile });
  };
  for (const c of bikeList) add(c, "bike");
  for (const c of carList) add(c, "car");
  return out.sort((a, b) => a.distance - b.distance);
}

// Strictly refine picker candidates. The v15 picker could list several
// indistinguishable unnamed roads, including ones far beyond the nearest
// road (the reported 2m / 7m / 21m / 34m list). Keep only roads that are
// genuinely alternative interpretations of the same tap:
//   - ordinary roads: within 12m of the nearest candidate;
//   - major roads: within 25m, because tapping the sidewalk of a wide
//     arterial such as 国道248号 can be that far from its centreline;
//   - an absolute, zoom-dependent cap for every non-nearest candidate;
//   - at most one unnamed road and one candidate per road name;
//   - at most three choices, while preserving a qualifying major road.
export function refineSnapCandidates(candidates = [], zoom = NaN) {
  const sorted = [...candidates]
    .filter((c) => c && Number.isFinite(c.distance) && c.distance >= 0)
    .sort((a, b) => a.distance - b.distance);
  if (!sorted.length) return [];

  const nearestDistance = sorted[0].distance;
  const absoluteCapM = !Number.isFinite(zoom) ? 70
    : zoom >= 19 ? 35
    : zoom >= 18 ? 45
    : zoom >= 17 ? 55
    : zoom >= 16 ? 70
    : zoom >= 15 ? 85
    : 100;

  // For the picker, "major" means an arterial whose centreline can be far
  // from its sidewalk. Ordinary named streets ending in 通り do not get
  // the wider window merely because of their suffix.
  const isPickerMajorRoad = (name = "") =>
    /国道|県道|都道|府道|道道|バイパス|幹線|環状/.test(String(name));
  const seenNames = new Map(); // name -> candidates already kept
  const qualifying = [];
  for (const candidate of sorted) {
    const name = String(candidate.name || "").trim();
    const nameKey = name || "__unnamed__";
    const sameName = seenNames.get(nameKey) || [];
    if (sameName.length) {
      // A divided arterial has two carriageways with the SAME name.
      // Dropping the second one silently pinned the wrong (reverse)
      // carriageway, and the route then drove past and came back.
      // Keep a second same-name candidate when it is a genuinely
      // separate carriageway (>=15m from the first) of a major road,
      // so the picker can offer both sides.
      const separateCarriageway = isPickerMajorRoad(name) && sameName.length < 2 &&
        sameName.every((o) => haversine(o, candidate) >= 15);
      if (!separateCarriageway) continue;
    }

    const isNearest = qualifying.length === 0;
    if (!isNearest) {
      const relativeWindowM = isPickerMajorRoad(name) ? 25 : 12;
      if (candidate.distance > nearestDistance + relativeWindowM) continue;
      if (candidate.distance > absoluteCapM) continue;
    }
    seenNames.set(nameKey, [...sameName, candidate]);
    qualifying.push(candidate);
  }

  if (qualifying.length <= 3) return qualifying;
  const firstThree = qualifying.slice(0, 3);
  if (firstThree.some((c) => isPickerMajorRoad(c.name))) return firstThree;
  const major = qualifying.slice(3).find((c) => isPickerMajorRoad(c.name));
  return major ? [...qualifying.slice(0, 2), major] : firstThree;
}

// Ask "which road?" only after refinement leaves a real choice. A single
// refined candidate is placed immediately without showing the modal.
export function shouldAskSnapChoice(candidates, zoom = NaN) {
  return refineSnapCandidates(candidates, zoom).length > 1;
}

// A road segment needs the car profile when any pin sits on a trunk /
// national road the bicycle profile cannot route on at all. Otherwise the
// bicycle profile stays in charge (it avoids trunk roads by design).
export function routeProfileFor(points) {
  const needsCar = (points || []).some((w) =>
    w.roadProfile === "car" || /国道|バイパス/.test(w.roadName || w.name || ""));
  return needsCar ? "car" : "bike";
}

// ---- Underpasses & bicycle access (OpenStreetMap tags) ----
// Classification is tag-derived only. A missing bicycle tag means
// "unknown", never "allowed": sidewalk legality in Japan is decided by
// signs on the ground, which OSM often does not record. Underpasses are
// ways explicitly tagged tunnel=yes / building_passage, named 地下道 etc.,
// covered=yes below ground, or — as candidates — pedestrian/small-road
// ways recorded below ground (layer<0) without a tunnel tag, which is how
// many Japanese underpasses are mapped (e.g. steps of a named underpass).
// Culverts (water), indoor/escalator ways and service roads are excluded
// from the layer<0 candidate rule to limit false positives.
// Footbridges (bridge=yes on footway/path/cycleway/pedestrian/steps, or
// footway=bridge) split by ramp evidence: ramp=yes / ramp:bicycle /
// ramp:wheelchair / ramp:stroller, or a non-steps bridge way with a
// bicycle-ok tag or a gentle incline, counts as "ramp" (ride or push
// through). Steps without ramp evidence stay "steps/unknown" and are
// never treated as bicycle-rideable.
//
// Rail overbridges (跨線橋): any bridge way (including a trunk/primary
// road bridge such as Route 21 over the railway) whose geometry crosses
// a railway way fetched in the same Overpass response, or whose name /
// bridge:name contains 跨線橋・陸橋. They split into rideable candidates
// (ramp, bicycle-ok, cycleway or sidewalk evidence), steps-only, and
// road-only / sidewalk-unknown. A road bridge over a river that does
// not cross a railway is not shown.
const ACCESS_HIGHWAYS = new Set([
  "cycleway", "path", "footway", "pedestrian", "steps", "living_street",
  "residential", "service", "unclassified", "tertiary", "secondary",
  "primary", "trunk", "track", "trunk_link", "primary_link",
  "secondary_link", "tertiary_link",
]);
const BIKE_OK_VALUES = new Set(["yes", "designated", "permissive", "official"]);
const BIKE_NG_VALUES = new Set(["no", "private", "forbidden"]);
const CYCLEWAY_OK_VALUES = new Set([
  "track", "lane", "shared_lane", "opposite", "opposite_lane",
  "opposite_track", "share_busway", "crossing",
]);

// Segment intersection / distance in a local metre projection, used to
// tell whether a bridge way actually crosses a railway way.
function segIntersects(a, b, c, d) {
  const orient = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
  return ((o1 > 0) !== (o2 > 0)) && ((o3 > 0) !== (o4 > 0));
}
function pointSegDistM(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
export function geometryCrossesRailway(geometry = [], railwayGeometries = [], nearM = 10) {
  if (geometry.length < 2 || !railwayGeometries.length) return false;
  const lat0 = geometry[0].lat;
  const kx = rad(1) * R * Math.cos(rad(lat0)), ky = rad(1) * R;
  const proj = (pts) => pts.map((p) => ({ x: p.lon * kx, y: p.lat * ky }));
  const bridge = proj(geometry);
  for (const railPts of railwayGeometries) {
    if (!railPts || railPts.length < 2) continue;
    // Cheap bounding-box reject (expanded by nearM) before segment work.
    const lats = railPts.map((p) => p.lat), lons = railPts.map((p) => p.lon);
    const blats = geometry.map((p) => p.lat), blons = geometry.map((p) => p.lon);
    const padLat = nearM / ky, padLon = nearM / kx;
    if (Math.max(...lats) < Math.min(...blats) - padLat ||
        Math.min(...lats) > Math.max(...blats) + padLat ||
        Math.max(...lons) < Math.min(...blons) - padLon ||
        Math.min(...lons) > Math.max(...blons) + padLon) continue;
    const rail = proj(railPts);
    for (let i = 0; i + 1 < bridge.length; i++) {
      for (let j = 0; j + 1 < rail.length; j++) {
        if (segIntersects(bridge[i], bridge[i + 1], rail[j], rail[j + 1])) return true;
        if (pointSegDistM(bridge[i], rail[j], rail[j + 1]) <= nearM ||
            pointSegDistM(bridge[i + 1], rail[j], rail[j + 1]) <= nearM) return true;
      }
    }
  }
  return false;
}

export function classifyAccessWay(tags = {}, context = {}) {
  const highway = String(tags.highway || "");
  const bridgeName = `${tags["bridge:name"] || ""} ${tags.name || ""}`;
  const namedRailBridge = /跨線橋|陸橋/.test(bridgeName);
  const isManMadeBridge = String(tags.man_made || "") === "bridge";
  if (!ACCESS_HIGHWAYS.has(highway) && !(isManMadeBridge && namedRailBridge)) return null;
  const tunnel = String(tags.tunnel || "");
  const layer = Number(tags.layer);
  const level = Number(tags.level);
  const belowGround = (Number.isFinite(layer) && layer < 0) ||
    (Number.isFinite(level) && level < 0);
  const namedUnderpass = /地下道|地下歩道|横断地下|アンダーパス/.test(String(tags.name || ""));
  const layerCandidate = Number.isFinite(layer) && layer < 0 &&
    ["footway", "path", "cycleway", "pedestrian", "steps",
     "unclassified", "residential", "track"].includes(highway) &&
    tunnel !== "culvert" && !tags.waterway &&
    String(tags.indoor || "") !== "yes" &&
    String(tags.conveying || "") !== "yes";
  const isUnderpass = tunnel === "yes" || tunnel === "building_passage" ||
    namedUnderpass || layerCandidate ||
    (String(tags.covered || "") === "yes" && belowGround &&
     ["footway", "path", "cycleway", "pedestrian", "steps"].includes(highway));
  const underpassReason = tunnel === "yes" || tunnel === "building_passage"
    ? "地下道・トンネルのタグ（tunnel等）"
    : namedUnderpass ? "名前に地下道等を含む"
    : layerCandidate ? "地下の記録（layer<0、tunnelタグなし）地下道候補"
    : isUnderpass ? "屋根付きで地下の記録（covered=yes等）地下道候補" : "";
  const bicycle = String(tags.bicycle || "");
  const sidewalkBicycle = [tags["sidewalk:bicycle"], tags["sidewalk:left:bicycle"],
    tags["sidewalk:right:bicycle"], tags["sidewalk:both:bicycle"]]
    .map((v) => String(v || "")).find(Boolean) || "";
  const cyclewayValues = [tags.cycleway, tags["cycleway:left"], tags["cycleway:right"],
    tags["cycleway:both"]].map((v) => String(v || "")).filter(Boolean);
  const hasCycleway = cyclewayValues.some((v) => CYCLEWAY_OK_VALUES.has(v));

  let bike = null; // "ok" | "ng" | "dismount" | null (unknown)
  let bikeReason = "";
  if (BIKE_NG_VALUES.has(bicycle) || String(tags.access || "") === "no") {
    bike = "ng"; bikeReason = "自転車通行不可のタグ（bicycle=no等）";
  } else if (bicycle === "dismount") {
    bike = "dismount"; bikeReason = "降りて通行のタグ（bicycle=dismount）";
  } else if (BIKE_OK_VALUES.has(bicycle)) {
    bike = "ok"; bikeReason = `自転車通行可のタグ（bicycle=${bicycle}）`;
  } else if (BIKE_OK_VALUES.has(sidewalkBicycle)) {
    bike = "ok"; bikeReason = `歩道の自転車通行可タグ（sidewalk:bicycle=${sidewalkBicycle}）`;
  } else if (highway === "cycleway") {
    bike = "ok"; bikeReason = "自転車道（highway=cycleway）";
  } else if (hasCycleway) {
    bike = "ok"; bikeReason = `自転車レーン等あり（cycleway=${cyclewayValues.join(",")}）`;
  }
  const bridgeTag = String(tags.bridge || "") === "yes" || String(tags.bridge || "") === "viaduct" ||
    String(tags.footway || "") === "bridge";
  const isFootBridge = ["footway", "path", "cycleway", "pedestrian", "steps"].includes(highway) && bridgeTag;
  const crossesRailway = Boolean(context.crossesRailway) || namedRailBridge;
  const isRailBridge = crossesRailway && (bridgeTag || isManMadeBridge || namedRailBridge);
  const isBridge = isFootBridge || isRailBridge;
  const rampValues = [tags.ramp, tags["ramp:bicycle"], tags["ramp:wheelchair"],
    tags["ramp:stroller"]].map((v) => String(v || "")).filter(Boolean);
  const hasRampTag = rampValues.some((v) => v === "yes");
  const incline = String(tags.incline || "");
  const inclinePct = Number.parseFloat(incline);
  const gentleIncline = incline === "up" || incline === "down" ||
    (Number.isFinite(inclinePct) && Math.abs(inclinePct) <= 12);
  const isSteps = highway === "steps";
  // Ramp evidence: explicit ramp tag, or a sloped (non-steps) bridge the
  // tags already allow bicycles on. Steps alone never count as rideable.
  const sidewalkValues = [tags.sidewalk, tags["sidewalk:left"], tags["sidewalk:right"],
    tags["sidewalk:both"]].map((v) => String(v || "")).filter(Boolean);
  const hasSidewalk = sidewalkValues.some((v) => ["yes", "both", "left", "right", "separate"].includes(v));
  const hasRamp = isBridge && bike !== "ng" &&
    (hasRampTag || (!isSteps && bike === "ok") || (!isSteps && gentleIncline && bike !== null) ||
     (isRailBridge && !isSteps && (hasSidewalk || hasCycleway)));
  if (!isUnderpass && !isBridge && !bike) return null;
  const kind = isUnderpass ? "underpass"
    : isRailBridge ? (hasRamp ? "rail-bridge-ok"
      : (isSteps || ["footway", "path", "pedestrian"].includes(highway)) ? "rail-bridge-steps" : "rail-bridge-road")
    : isBridge ? (hasRamp ? "bridge-ramp" : "bridge-steps")
    : bike === "ok" ? "bike-ok" : bike;
  const label = isUnderpass ? "地下道"
    : kind === "rail-bridge-ok" ? "跨線橋（通れる候補）"
    : kind === "rail-bridge-steps" ? (isSteps ? "跨線橋（階段のみ）" : "跨線橋（スロープ不明）")
    : kind === "rail-bridge-road" ? "跨線橋（車道のみ・歩道不明）"
    : kind === "bridge-ramp" ? "歩道橋（スロープあり）"
    : kind === "bridge-steps" ? (isSteps ? "歩道橋（階段のみ・不明）" : "歩道橋（スロープ不明）")
    : bike === "ok" ? "自転車通行可"
    : bike === "dismount" ? "降りて通行" : "自転車通行不可";
  return {
    kind,
    isUnderpass,
    isBridge,
    isRailBridge,
    hasRamp,
    bike,
    label,
    detail: [underpassReason,
      isRailBridge ? "線路を跨ぐ橋（跨線橋）" : isBridge ? "歩道橋・高架のタグ（bridge等）" : "",
      hasSidewalk ? "歩道のタグ（sidewalk）" : "",
      kind === "rail-bridge-road" ? "歩道・自転車可否の記録なし（車道橋の可能性）" : "",
      hasRampTag ? "スロープのタグ（ramp=yes等）" : "",
      isBridge && !hasRamp ? "スロープの記録なし（階段のみの可能性）" : "",
      bikeReason,
      (isUnderpass || isBridge) && !bike ? "自転車可否はタグ不明（現地標識を確認）" : ""]
      .filter(Boolean).join("・"),
    name: tags["bridge:name"] || tags.name || "",
    highway,
  };
}

// Parse Overpass way elements (out geom) into drawable access ways.
// Railway ways in the same response are used only to detect rail
// overbridges and are not drawn here (the base map draws railways).
// Dedupe by id, require real geometry, cap the count for rendering;
// rail overbridges and underpasses are kept ahead of the cap.
export function parseAccessWays(elements = [], maxWays = 600) {
  const railwayGeometries = [];
  for (const el of elements || []) {
    if (!el || el.type !== "way" || !el.tags?.railway) continue;
    const geometry = (el.geometry || [])
      .filter((g) => Number.isFinite(g?.lat) && Number.isFinite(g?.lon))
      .map((g) => ({ lat: g.lat, lon: g.lon }));
    if (geometry.length >= 2) railwayGeometries.push(geometry);
  }
  const seen = new Set();
  const ways = [];
  for (const el of elements || []) {
    if (!el || el.type !== "way" || seen.has(el.id) || el.tags?.railway) continue;
    const geometry = (el.geometry || [])
      .filter((g) => Number.isFinite(g?.lat) && Number.isFinite(g?.lon))
      .map((g) => ({ lat: g.lat, lon: g.lon }));
    if (geometry.length < 2) continue;
    const tags = el.tags || {};
    const maybeBridge = tags.bridge || tags.footway === "bridge" || tags.man_made === "bridge" ||
      /跨線橋|陸橋/.test(`${tags["bridge:name"] || ""} ${tags.name || ""}`);
    const info = classifyAccessWay(tags, {
      crossesRailway: maybeBridge && geometryCrossesRailway(geometry, railwayGeometries),
    });
    if (!info) continue;
    seen.add(el.id);
    ways.push({ id: `way/${el.id}`, ...info, geometry });
  }
  const priority = (w) => w.isRailBridge ? 0 : w.isUnderpass ? 1 : 2;
  return ways
    .map((w, i) => [priority(w), i, w])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .slice(0, maxWays)
    .map(([, , w]) => w);
}

// ---- Wrong-carriageway backtrack detection ----
// A pin snapped to the opposite carriageway of a divided arterial (or the
// wrong side of a one-way street) makes the car profile drive past the
// pin, U-turn at an interchange, and come back — the drawn route visibly
// returns on itself. Detect that shape: project the geometry onto the
// A->B axis; a genuine route stays roughly between the endpoints, while a
// backtrack overshoots far beyond B (or behind A) and is much longer
// than the straight distance. Legitimate detours (river, hill) curve
// sideways instead of overshooting along the axis, so they survive.
export function detectRouteBacktrack(geometry = [], a, b) {
  const straightM = a && b ? haversine(a, b) : 0;
  const routeM = pathDistance(geometry);
  const none = { backtrack: false, straightM, routeM, ratio: straightM ? routeM / straightM : 0, overshootM: 0 };
  if (!a || !b || geometry.length < 3 || straightM < 40) return none;
  const kx = rad(1) * R * Math.cos(rad(a.lat));
  const ky = rad(1) * R;
  const ax = a.lon * kx, ay = a.lat * ky;
  const dx = b.lon * kx - ax, dy = b.lat * ky - ay;
  const len = Math.hypot(dx, dy);
  if (!len) return none;
  const ux = dx / len, uy = dy / len;
  let minT = Infinity, maxT = -Infinity;
  for (const p of geometry) {
    const t = (p.lon * kx - ax) * ux + (p.lat * ky - ay) * uy;
    if (t < minT) minT = t;
    if (t > maxT) maxT = t;
  }
  const overshootM = Math.max(0, maxT - straightM, -minT);
  const ratio = routeM / straightM;
  const backtrack = overshootM > Math.max(150, straightM * 0.6) && ratio > 1.7;
  return { backtrack, straightM, routeM, ratio, overshootM };
}

export function snapAllowanceM(baseMaxM, roadName = "", zoom = NaN) {
  const base = Number.isFinite(baseMaxM) && baseMaxM > 0 ? baseMaxM : 90;
  if (!isMajorRoadName(roadName)) return base;
  // The wide-road bonus shrinks as you zoom in: at 18-19 the tap already
  // says which of two parallel roads is meant, and a big bonus would let
  // the arterial swallow a tap aimed at the side street beside it.
  const bonus = !Number.isFinite(zoom) ? 70
    : zoom >= 19 ? 10
    : zoom >= 18 ? 15
    : zoom >= 17 ? 25
    : zoom >= 16 ? 40
    : 70;
  return Math.min(base + bonus, 260);
}

// ---- Mixed manual / road routing ----
// A waypoint may be manual (歩道・手動ピン: placed exactly where tapped,
// no road snap). Segments touching a manual pin connect straight, exactly
// as traced; runs of normal pins route along roads in one OSRM request.
export function planRouteSegments(waypoints, style = "road") {
  if (!waypoints || waypoints.length < 2) return [];
  const segments = [];
  let i = 0;
  while (i < waypoints.length - 1) {
    if (style !== "straight" && !waypoints[i].manual && !waypoints[i + 1].manual) {
      let j = i + 1;
      while (j + 1 < waypoints.length && !waypoints[j + 1].manual) j += 1;
      segments.push({ kind: "road", fromIndex: i, toIndex: j, points: waypoints.slice(i, j + 1) });
      i = j;
    } else {
      segments.push({ kind: "manual", fromIndex: i, toIndex: i + 1, points: [waypoints[i], waypoints[i + 1]] });
      i += 1;
    }
  }
  return segments;
}

// Maneuver steps for a straight (manual) stretch. `waypoints` is the whole
// route so depart/arrive/turn labels use global positions; only the steps
// for indices [fromIndex, toIndex] are returned, with alongM offset.
export function buildStraightSteps(waypoints, { fromIndex = 0, toIndex = waypoints.length - 1, alongOffset = 0 } = {}) {
  const steps = [];
  let along = alongOffset;
  for (let i = fromIndex; i <= toIndex; i++) {
    if (i > fromIndex) along += haversine(waypoints[i - 1], waypoints[i]);
    let modifier = "straight";
    if (i > 0 && i < waypoints.length - 1) {
      const turn = ((bearing(waypoints[i], waypoints[i + 1]) - bearing(waypoints[i - 1], waypoints[i]) + 540) % 360) - 180;
      modifier = turn < -25 ? "left" : turn > 25 ? "right" : "straight";
    }
    steps.push({
      lat: waypoints[i].lat, lon: waypoints[i].lon,
      type: i === 0 ? "depart" : i === waypoints.length - 1 ? "arrive" : "turn",
      modifier, name: waypoints[i].name || "", ref: "",
      distance: i < waypoints.length - 1 ? haversine(waypoints[i], waypoints[i + 1]) : 0,
      alongM: along,
    });
  }
  return steps;
}

// Join per-segment results ({geometry, steps, distance}) into one route:
// geometry is concatenated without duplicating junction points, step
// alongM values are shifted by the distance already covered, and a
// junction step that duplicates the previous segment's last step (same
// spot, e.g. OSRM "arrive" at a manual boundary) is dropped unless it is
// the final arrival.
export function combineRouteParts(parts) {
  const geometry = [];
  const steps = [];
  let distance = 0;
  for (const part of parts || []) {
    for (const p of part.geometry || []) {
      const last = geometry[geometry.length - 1];
      if (last && haversine(last, p) < 1) continue;
      geometry.push({ lat: p.lat, lon: p.lon });
    }
    for (const step of part.steps || []) {
      const shifted = { ...step, alongM: (step.alongM || 0) + distance };
      const prev = steps[steps.length - 1];
      if (prev && Math.abs(prev.alongM - shifted.alongM) < 1) {
        // Junction duplicate: a road segment ends with "arrive" and the
        // next (manual) segment starts with the real turn — keep the turn.
        // Otherwise keep the first step (e.g. manual turn over OSRM depart).
        if (prev.type === "arrive" && shifted.type !== "arrive") steps[steps.length - 1] = shifted;
        continue;
      }
      steps.push(shifted);
    }
    distance += part.distance || 0;
  }
  return { geometry, steps, distance };
}

// Parse one OSRM route object (all waypoints in a single request) into
// geometry + maneuver steps with cumulative distance (alongM).
// Each step's `distance` is the length from that maneuver to the next one.
export function parseOsrmRoute(route) {
  const geometry = (route?.geometry?.coordinates || []).map(([lon, lat]) => ({ lat, lon }));
  const steps = [];
  let alongM = 0;
  for (const leg of route?.legs || []) {
    for (const step of leg.steps || []) {
      const [lon, lat] = step.maneuver?.location || [];
      steps.push({
        lat, lon,
        type: step.maneuver?.type || "",
        modifier: step.maneuver?.modifier || "",
        name: step.name || "",
        ref: step.ref || "",
        distance: step.distance || 0,
        alongM,
      });
      alongM += step.distance || 0;
    }
  }
  return {
    geometry,
    steps,
    distance: route?.distance ?? alongM,
    duration: route?.duration ?? 0,
  };
}

// Direction of the next maneuver as a rotation (degrees, 0 = straight
// ahead) for the line-SVG arrow in the nav overlay; null on arrival
// (the UI draws a flag instead). No emoji anywhere in the UI.
export function turnArrowDeg(modifier, type) {
  if (type === "arrive") return null;
  switch (modifier) {
    case "left": return -90;
    case "sharp left": return -135;
    case "right": return 90;
    case "sharp right": return 135;
    case "slight left": return -45;
    case "slight right": return 45;
    case "uturn": return 180;
    default: return 0;
  }
}

// ---- Road-number shields (国道 / 県道) along a route ----
// OSRM steps carry the OSM "ref" of the road being travelled (e.g. "248",
// "15; 61"). We place shield markers at intervals along the geometry so
// route numbers are visible "ところどころ" like on Google Maps, without
// any extra network request.
const NATIONAL_ROUTE_REFS = new Set([
  "1","19","21","22","23","41","42","151","153","155","156","157","158",
  "247","248","256","257","258","259","303","363","365","417","418","419",
  "473","475","476","477",
]);

export function classifyRoadRef(ref, name = "") {
  const r = String(ref || "").trim();
  if (/^E\d/i.test(r)) return "expressway";
  if (name.includes("国道")) return "national";
  if (name.includes("県道")) return "prefectural";
  if (name.includes("市道") || name.includes("町道") || name.includes("村道")) return "city";
  if (NATIONAL_ROUTE_REFS.has(r) && (!name || name.includes("号"))) return "national";
  return "prefectural";
}

function pointAtDistance(geometry, cum, targetM) {
  if (!geometry.length) return null;
  if (targetM <= 0) return geometry[0];
  const total = cum[cum.length - 1];
  if (targetM >= total) return geometry[geometry.length - 1];
  let lo = 0, hi = cum.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < targetM) lo = mid + 1; else hi = mid; }
  const i = Math.max(1, lo);
  const seg = cum[i] - cum[i - 1] || 1;
  const t = (targetM - cum[i - 1]) / seg;
  return {
    lat: geometry[i - 1].lat + (geometry[i].lat - geometry[i - 1].lat) * t,
    lon: geometry[i - 1].lon + (geometry[i].lon - geometry[i - 1].lon) * t,
  };
}

// Returns [{lat, lon, ref, label, kind, name, alongM}] spaced along the route.
export function roadShields(steps, geometry, spacingM = 2000) {
  if (!steps?.length || !geometry || geometry.length < 2) return [];
  const cum = [0];
  for (let i = 1; i < geometry.length; i++) cum.push(cum[i - 1] + haversine(geometry[i - 1], geometry[i]));
  const out = [];
  let lastAlong = -Infinity, lastLabel = "";
  for (const step of steps) {
    const refs = String(step.ref || "").split(";").map((x) => x.trim()).filter(Boolean);
    if (!refs.length || !(step.distance > 0)) continue;
    const label = refs.join("・");
    const kind = classifyRoadRef(refs[0], step.name || "");
    const start = step.alongM || 0;
    const end = start + step.distance;
    // First shield shortly after entering this road, then every spacingM.
    let pos = start + Math.min(250, step.distance / 2);
    if (label === lastLabel) pos = Math.max(pos, lastAlong + spacingM);
    else if (pos - lastAlong < 500) pos = lastAlong + 500;
    while (pos < end && out.length < 60) {
      const pt = pointAtDistance(geometry, cum, pos);
      if (pt) out.push({ lat: pt.lat, lon: pt.lon, ref: refs[0], label, kind, name: step.name || "", alongM: Math.round(pos) });
      lastAlong = pos; lastLabel = label;
      pos += spacingM;
    }
  }
  return out;
}

// ---- Share links (route in the URL hash, nothing on a server) ----
// The whole route (waypoints, name, average speed, style) is packed into
// the "#route=..." hash, so the link itself carries the route and opening
// it on another device (PC <-> phone) shows the same route. Hashes are
// not sent to the web server, and there is no account or storage involved:
// anyone who has the link can see the route, so it is for sending to
// yourself / people you trust, not for posting publicly.
// Payload is compact JSON with coordinates rounded to 5 decimals (~1m):
//   {v:1, n:name, s:"road"|"straight", a:avgSpeedKmh,
//    w:[[lat, lon, name?, manual?1:0], ...]}
// Encoded as base64url, prefixed "z." when deflate-compressed with
// CompressionStream (shorter links) or "u." for plain UTF-8 JSON
// (fallback where CompressionStream is unavailable, e.g. older Safari).
const round5 = (x) => Math.round(x * 1e5) / 1e5;

export function shareRoutePayload(route) {
  const waypoints = (route?.waypoints || [])
    .filter((w) => Number.isFinite(w?.lat) && Number.isFinite(w?.lon))
    .map((w) => {
      const entry = [round5(w.lat), round5(w.lon)];
      const name = String(w.name || "").slice(0, 80);
      const flag = w.manual ? 1 : (w.roadProfile === "car" ? 2 : 0);
      if (name || flag) entry.push(name);
      if (flag) entry.push(flag);
      return entry;
    });
  return {
    v: 1,
    n: String(route?.name || "").slice(0, 120),
    s: route?.style === "straight" ? "straight" : "road",
    a: [15, 18, 20, 25].includes(route?.avgSpeedKmh) ? route.avgSpeedKmh : 20,
    w: waypoints,
  };
}

function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function deflateBytes(bytes) {
  const stream = new Blob([bytes]).stream()
    .pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflateBytes(bytes) {
  const stream = new Blob([bytes]).stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Returns the "#route=..." hash value (without the leading "#").
export async function encodeShareRoute(route) {
  const payload = shareRoutePayload(route);
  if (payload.w.length < 2) throw new Error("共有するには経由地が2つ以上必要です");
  const raw = new TextEncoder().encode(JSON.stringify(payload));
  if (typeof CompressionStream === "function") {
    try {
      const packed = await deflateBytes(raw);
      if (packed.length < raw.length) return `route=z.${bytesToBase64Url(packed)}`;
    } catch { /* fall through to uncompressed */ }
  }
  return `route=u.${bytesToBase64Url(raw)}`;
}

// Parses a location.hash (with or without "#"). Returns
// {name, style, avgSpeedKmh, waypoints:[{lat, lon, name, manual?}]}
// or null when there is no (valid) shared route in it.
export async function decodeShareRoute(hash) {
  const match = /(?:^#|^|&)route=([zu])\.([A-Za-z0-9_-]+)/.exec(String(hash || ""));
  if (!match) return null;
  try {
    let bytes = base64UrlToBytes(match[2]);
    if (match[1] === "z") {
      if (typeof DecompressionStream !== "function") return null;
      bytes = await inflateBytes(bytes);
    }
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (payload?.v !== 1 || !Array.isArray(payload.w)) return null;
    if (payload.w.length < 2 || payload.w.length > 200) return null;
    const waypoints = [];
    for (const entry of payload.w) {
      if (!Array.isArray(entry)) return null;
      const [lat, lon, name, manual] = entry;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      if (!inTargetBbox({ lat, lon })) return null;
      const wp = { lat, lon, name: typeof name === "string" ? name.slice(0, 80) : "" };
      if (manual === 1) wp.manual = true;
      if (manual === 2) { wp.roadProfile = "car"; wp.roadName = wp.name; }
      waypoints.push(wp);
    }
    return {
      name: typeof payload.n === "string" ? payload.n.slice(0, 120) : "",
      style: payload.s === "straight" ? "straight" : "road",
      avgSpeedKmh: [15, 18, 20, 25].includes(payload.a) ? payload.a : 20,
      waypoints,
    };
  } catch {
    return null;
  }
}

// ---- Waypoint insertion / saved-route overwrite (pure) ----
// Insert positions are indexes *between* pins: 0 is before the first pin,
// waypoints.length is after the last one, and anything in between lands
// between pin index and index + 1 (1-based in the UI). Clamping here keeps
// a stale insert target (pins deleted / list shortened while insert mode
// was armed) from ever writing outside the array.
export function clampInsertIndex(index, length) {
  const n = Number.isFinite(length) ? Math.max(0, Math.trunc(length)) : 0;
  if (!Number.isFinite(index)) return n;
  return Math.max(0, Math.min(n, Math.trunc(index)));
}

export function insertWaypointAt(waypoints, index, waypoint) {
  const list = Array.isArray(waypoints) ? waypoints : [];
  const at = clampInsertIndex(index, list.length);
  return [...list.slice(0, at), waypoint, ...list.slice(at)];
}

// Build the record written by a route save. Overwriting keeps the
// original id (so sync merge sees one record, not a duplicate) and the
// original savedAt, while updatedAt always advances to `now` so the
// edited copy wins merges against older copies on other devices. A
// brand-new save (existing == null) gets the supplied id and stamps
// both timestamps with `now`. Tombstone flags never carry over.
export function buildSavedRouteRecord({ existing = null, id, name, fields = {}, now = new Date() } = {}) {
  const at = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const record = {
    ...(existing && !existing.deleted ? existing : {}),
    ...fields,
    id: String(existing && !existing.deleted && existing.id ? existing.id : id),
    name,
    savedAt: existing && !existing.deleted && existing.savedAt ? existing.savedAt : at,
    updatedAt: at,
  };
  delete record.deleted;
  delete record.deletedAt;
  return record;
}

// ---- Firebase sync merge (pure; transport lives in sync.js) ----
// Every synced record has a stable id and an updatedAt timestamp. Deletes
// are kept as tombstones ({id, deleted:true, updatedAt, deletedAt}) so a
// deletion made on one device wins over an older copy still present on
// another device, instead of the record coming back on the next sync.
export function syncTimestampMs(record) {
  if (!record || typeof record !== "object") return 0;
  for (const key of ["updatedAt", "deletedAt", "savedAt", "finishedAt", "createdAt", "startedAt"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    if (typeof value === "string" && value) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

export function normalizeSyncRecord(record) {
  if (!record || typeof record !== "object" || !record.id) return null;
  const ts = syncTimestampMs(record);
  return {
    ...record,
    id: String(record.id),
    // Legacy records predate updatedAt. Deriving it from savedAt /
    // finishedAt / createdAt keeps the merge deterministic and prevents a
    // first login from stamping every old local record as "newest".
    updatedAt: new Date(ts || 0).toISOString(),
    ...(record.deleted ? { deleted: true, deletedAt: record.deletedAt || new Date(ts || 0).toISOString() } : {}),
  };
}

function cloneSyncRecord(record) {
  return JSON.parse(JSON.stringify(record));
}

// If a very large ride/route had to be thinned to fit a Firestore
// document, the cloud copy is marked. When that copy later wins a merge
// (for example only its memo was edited elsewhere), keep this device's
// fuller track/geometry instead of throwing detail away.
function preserveFullDetail(winner, loser) {
  if (!winner || !loser || winner.deleted || loser.deleted) return winner;
  const out = { ...winner };
  if (winner.cloudTrackThinned && Array.isArray(loser.track) &&
      loser.track.length > (winner.track?.length || 0)) {
    out.track = loser.track;
    delete out.cloudTrackThinned;
  }
  if (winner.cloudGeometryThinned && Array.isArray(loser.geometry) &&
      loser.geometry.length > (winner.geometry?.length || 0)) {
    out.geometry = loser.geometry;
    if (Array.isArray(loser.elevationProfile)) out.elevationProfile = loser.elevationProfile;
    delete out.cloudGeometryThinned;
  }
  return out;
}

export function mergeSyncRecords(localRecords = [], remoteRecords = []) {
  const byId = new Map();
  const consider = (raw, source) => {
    const record = normalizeSyncRecord(raw);
    if (!record) return;
    const current = byId.get(record.id);
    if (!current) {
      byId.set(record.id, { record, source });
      return;
    }
    const currentTs = syncTimestampMs(current.record);
    const nextTs = syncTimestampMs(record);
    let winner;
    let loser;
    let winnerSource;
    if (nextTs > currentTs) {
      winner = record; loser = current.record; winnerSource = source;
    } else if (nextTs < currentTs) {
      winner = current.record; loser = record; winnerSource = current.source;
    } else if (!!record.deleted !== !!current.record.deleted) {
      // Same instant: a deletion wins over a live copy, so an old backup
      // or a simultaneous sync cannot resurrect a deleted record.
      if (record.deleted) { winner = record; loser = current.record; winnerSource = source; }
      else { winner = current.record; loser = record; winnerSource = current.source; }
    } else if (source === "local" && current.source !== "local") {
      // Exact tie: prefer this device's copy. Repeated logins therefore
      // converge without duplicates or needless rewrites, and a full
      // local track is not replaced by a thinned cloud copy.
      winner = record; loser = current.record; winnerSource = source;
    } else {
      winner = current.record; loser = record; winnerSource = current.source;
    }
    byId.set(record.id, { record: preserveFullDetail(winner, loser), source: winnerSource });
  };
  // Remote first, then local: the tie rules above make the result stable
  // regardless of which side a record originally came from.
  for (const record of remoteRecords || []) consider(record, "remote");
  for (const record of localRecords || []) consider(record, "local");
  return [...byId.values()]
    .map(({ record }) => cloneSyncRecord(record))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function visibleSyncRecords(records = []) {
  return (records || []).filter((record) => record && record.id && !record.deleted);
}

export function makeSyncTombstone(id, now = new Date()) {
  const at = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  return { id: String(id), deleted: true, deletedAt: at, updatedAt: at };
}

export function touchSyncRecord(record, now = new Date()) {
  const at = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  return { ...record, updatedAt: at };
}

// ---- Shared basemap style (v30) ----
// The route-creation map and the past-ride detail map must look identical,
// so both build their basemap from this one transform (mint-green
// mountains/forest/parks, light-blue water, blue-grey arterials, white
// minor streets, railway styling, Noto Sans labels, blue/green shields).
// It lives in core.js (pure, no DOM) so tests can pin the colours and the
// two maps can never drift apart again. `pale` is the 淡色 variant.
export function basemapChoiceFor(baseKind, styleName, rasterExplicit = false) {
  // Mirror the main map's layer choice on the detail map, but only when
  // the user actually picked the raster layer. If the main map merely
  // fell back to raster (slow tiles / a transient error), the detail map
  // still tries the recoloured vector map first, so it shows the same
  // mint-green / light-blue colours as the route-creation map (v32).
  if (baseKind === "raster" && rasterExplicit) return { kind: "raster", styleName: null };
  return { kind: "vector", styleName: styleName === "pale" ? "pale" : "standard" };
}

// Decide whether a MapLibre "error" event means the basemap cannot render
// at all (v32). MapLibre reports every failed tile / glyph / sprite the
// same way, and `loaded()` stays false until the first idle, so treating
// any pre-idle error as fatal silently swapped the detail map to the
// differently coloured raster map after a single tile hiccup. Only an
// error with no source/tile attached before the style has loaded (invalid
// style, WebGL/context failure) is fatal; source and tile errors just
// leave that tile blank and the rest of the map still draws.
export function glBasemapErrorIsFatal({ styleLoaded = false, sourceId = null, tile = null } = {}) {
  if (styleLoaded) return false;
  if (sourceId || tile) return false;
  return true;
}

export function modernizeMapStyle(style, pale = false) {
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
