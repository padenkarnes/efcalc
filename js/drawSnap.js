// drawSnap.js: freehand drawing for TG mid short-axis tracing (no AI).
// The user draws a loop around the endocardium with one finger. This module
//  1. closes the stroke (trims an overshoot past the start, or joins the ends) and turns it into
//     15–24 evenly spaced, editable dots (the same {x, y} image-pixel points as every other trace), and
//  2. optionally "snaps" the drawing onto the nearest strong blood→myocardium edge, searching only in a
//     narrow band around the drawing (the drawing is the shape prior), with a green/amber/red label.
// Pure functions, no DOM. Frame format matches the app: Uint8Array gray, row-major, w x h.
//
// Snap method:
//  - Rays from the drawing's centroid (64). On each, the drawing's radius rd; search rd·(1 ± band).
//  - Candidate edges = dark (blood) inside → bright (tissue) sustained outward, as in snap.js.
//  - Circular dynamic program over the rays picks one candidate or "no edge" per ray: rewards strong
//    edges, penalises leaving the drawing and radius jumps between neighbours (so it cannot hop onto a
//    papillary muscle or out through the wall for one or two rays).
//  - "No edge" rays keep the drawing's shape, shifted by the neighbouring rays' offset (interpolated).
//  - Outlier rays (far from the local median) are dropped; inward dents are bridged with the convex hull
//    (papillary muscles and trabeculae are cavity) but never pushed further out than the band; smoothed.
//  - Too few confident edges → red, and the caller keeps the drawing as drawn.

import { blurCrop, sampler, median, pct, fillCircular, smoothCircular, hullRadii, polyCentroid } from './snap.js';

const DEF = {
  nRays: 64,
  band: 0.14,          // search ± this fraction of the drawing's radius on each ray (≈ 3–4 mm at ED)
  bandMinPx: 4,        // ...but at least this many image px
  sigma: 1.5,          // Gaussian smoothing, px
  step: 0.5,           // ray sampling step, px
  minStep: 0.2,        // min edge step, fraction of contrast
  sNorm: 0.3,          // edge strength saturates at sNorm × contrast
  priorW: 0.35,        // cost of sitting at the band edge (quadratic in offset / band)
  smoothW: 0.6,        // cost of a radius jump of jumpRef between neighbouring rays
  jumpRef: 0.06,
  missCost: 0.3,       // cost of switching between "edge" and "no edge"
  minScore: 0.25,      // candidates weaker than this are ignored
  hull: 1,
  capHull: 1,          // cap the bridging at the band around the drawing's convex hull (1) or the drawing itself (0)
  passes: 3,           // 2+ = snap again around the first result (finds the wall behind a papillary muscle the drawing cut into)
};
const GATE = { redClean: 0.4, greenClean: 0.75, greenConf: 0.7, redConf: 0.45 };

const clamp01 = v => Math.max(0, Math.min(1, v));
const wrap = (i, n) => ((i % n) + n) % n;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function cumLen(P, closed) {
  const c = [0];
  for (let i = 1; i < P.length; i++) c.push(c[i - 1] + dist(P[i - 1], P[i]));
  if (closed) c.push(c[P.length - 1] + dist(P[P.length - 1], P[0]));
  return c;
}
// n points evenly spaced by arc length along a closed polygon
export function resampleClosed(P, n) {
  const c = cumLen(P, true), L = c[c.length - 1], out = [];
  if (!(L > 0)) return P.slice(0, n);
  let j = 0;
  for (let k = 0; k < n; k++) {
    const s = (k / n) * L;
    while (j < P.length - 1 && c[j + 1] < s) j++;
    const a = P[j], b = P[(j + 1) % P.length], seg = c[j + 1] - c[j], t = seg > 0 ? (s - c[j]) / seg : 0;
    out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  }
  return out;
}
function smoothClosed(P, passes) {
  let a = P;
  for (let p = 0; p < passes; p++) a = a.map((q, i) => {
    const u = a[wrap(i - 1, a.length)], v = a[wrap(i + 1, a.length)];
    return { x: (u.x + 2 * q.x + v.x) / 4, y: (u.y + 2 * q.y + v.y) / 4 };
  });
  return a;
}
function segX(a, b, c, d) {            // intersection parameter t on ab with cd, or -1
  const rx = b.x - a.x, ry = b.y - a.y, sx = d.x - c.x, sy = d.y - c.y, den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return -1;
  const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den, u = ((c.x - a.x) * ry - (c.y - a.y) * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : -1;
}

/**
 * strokeToLoop(stroke, { nMin = 16, nMax = 24 })
 * stroke: [{x, y}] image px, in drawing order. Returns { points, dense, gapFrac, trimmed } or null if the
 * stroke is too short / too small to be a loop. points = 16–24 dots evenly spaced along the loop.
 * Closing: an overshoot past the start (the end crosses the beginning) is trimmed at the crossing;
 * otherwise the ends are joined (gapFrac = straight gap / loop length, > ~0.25 means "not all the way round").
 */
export function strokeToLoop(stroke, { nMin = 16, nMax = 24 } = {}) {
  if (!stroke || stroke.length < 6) return null;
  const P = [stroke[0]];
  for (const q of stroke) if (dist(q, P[P.length - 1]) >= 0.75) P.push(q);
  if (P.length < 6) return null;
  const c = cumLen(P, false), L = c[c.length - 1];
  let xs = Infinity, ys = Infinity, xb = -Infinity, yb = -Infinity;
  for (const q of P) { xs = Math.min(xs, q.x); ys = Math.min(ys, q.y); xb = Math.max(xb, q.x); yb = Math.max(yb, q.y); }
  if (Math.min(xb - xs, yb - ys) < 8 || L < 30) return null;
  // Overshoot: the latest tail segment that crosses an early head segment, keeping the largest loop.
  let best = null;
  for (let j = P.length - 2; j >= 1 && c[j] >= 0.5 * L; j--) {
    for (let i = 0; i < j - 2 && c[i] <= 0.4 * L; i++) {
      const t = segX(P[j], P[j + 1], P[i], P[i + 1]);
      if (t < 0) continue;
      const span = c[j] - c[i];
      if (!best || span > best.span) best = { i, j, t, span };
    }
    if (best) break;
  }
  let loop, trimmed = false;
  if (best) {
    const X = { x: P[best.j].x + (P[best.j + 1].x - P[best.j].x) * best.t, y: P[best.j].y + (P[best.j + 1].y - P[best.j].y) * best.t };
    loop = [X, ...P.slice(best.i + 1, best.j + 1)];
    trimmed = true;
  } else loop = P;
  const Lc = cumLen(loop, true), Lt = Lc[Lc.length - 1];
  const gapFrac = trimmed ? 0 : dist(loop[0], loop[loop.length - 1]) / Lt;
  // light smoothing of finger jitter (the loop is resampled densely first so it is length-independent)
  const dense = smoothClosed(resampleClosed(loop, 128), 2);
  const perim = cumLen(dense, true).at(-1);
  const n = Math.max(nMin, Math.min(nMax, Math.round(perim / 18)));
  return { points: resampleClosed(dense, n), dense, gapFrac, trimmed, perim };
}

// Radius of the closed polygon P along the ray from c at angle t (farthest crossing), or NaN.
function rayRadius(P, c, t) {
  const ux = Math.cos(t), uy = Math.sin(t);
  let best = NaN;
  for (let k = 0; k < P.length; k++) {
    const a = P[k], b = P[(k + 1) % P.length], ex = b.x - a.x, ey = b.y - a.y;
    const den = ux * ey - uy * ex;
    if (Math.abs(den) < 1e-12) continue;
    const ax = a.x - c.x, ay = a.y - c.y;
    const s = (ax * ey - ay * ex) / den, lam = (ax * uy - ay * ux) / den;
    if (s > 0 && lam >= -1e-9 && lam <= 1 + 1e-9 && !(s <= best)) best = s;
  }
  return best;
}

/**
 * snapDrawing(gray, w, h, loopPts, opts)
 * loopPts: the drawn loop (dense is best, e.g. strokeToLoop().dense; 16+ points also work).
 * Returns { points (dense closed loop, 96 pts, or null on bad input), gate, confidence, debug }.
 * The caller resamples to dots (resampleClosed) and keeps the drawing if gate === 'red'.
 */
export function snapDrawing(gray, w, h, loopPts, opts = {}) {
  const t0 = elapsed(0), passes = opts.passes ?? DEF.passes;
  let r = snapOnce(gray, w, h, loopPts, opts);
  for (let p = 1; p < passes && r.points && r.gate !== 'red'; p++) {
    // Again around the first result: the drawing's papillary dent is bridged by now, so the band reaches the wall.
    const r2 = snapOnce(gray, w, h, r.points, opts);
    if (!r2.points || r2.gate === 'red') break;
    r = r2;
  }
  r.debug.ms = elapsed(0) - t0;
  return r;
}

function snapOnce(gray, w, h, loopPts, opts = {}) {
  const t0 = elapsed(0);
  const o = { ...DEF, ...opts };
  const fail = why => ({ points: null, gate: 'red', confidence: 0, debug: { why } });
  if (!gray || gray.length < w * h || !loopPts || loopPts.length < 8) return fail('bad input');
  const P = loopPts.length >= 64 ? loopPts : smoothClosed(resampleClosed(loopPts, 128), 0);
  const c = polyCentroid(P);
  if (!c) return fail('degenerate drawing');
  const N = o.nRays, rd = new Float64Array(N);
  for (let i = 0; i < N; i++) rd[i] = rayRadius(P, c, (i / N) * 2 * Math.PI);
  const rdF = fillCircular(rd);
  if (!rdF) return fail('drawing does not surround its centre');
  for (let i = 0; i < N; i++) rd[i] = rdF[i];
  const R = median(rd), bandPx = i => Math.max(o.bandMinPx, o.band * rd[i]);
  let rMaxAll = 0; for (let i = 0; i < N; i++) rMaxAll = Math.max(rMaxAll, rd[i] + bandPx(i));

  // blur a crop around the drawing
  const m = rMaxAll + 8;
  const x0 = Math.max(0, Math.floor(c.x - m)), y0 = Math.max(0, Math.floor(c.y - m));
  const x1 = Math.min(w, Math.ceil(c.x + m) + 1), y1 = Math.min(h, Math.ceil(c.y + m) + 1);
  if (x1 - x0 < 8 || y1 - y0 < 8) return fail('drawing outside the image');
  const samp = sampler(blurCrop(gray, w, h, x0, y0, x1, y1, o.sigma));

  // Profiles along each ray from the centre out to the band's outer edge + a margin for the tissue run.
  const st = o.step, minDim = Math.min(w, h), runRef = Math.max(4, 0.025 * minDim), minRun = Math.max(2, 0.008 * minDim);
  const prof = [], inner = [], outer = [];
  for (let i = 0; i < N; i++) {
    const t = (i / N) * 2 * Math.PI, dx = Math.cos(t), dy = Math.sin(t);
    const nS = Math.ceil((rd[i] + bandPx(i) + runRef + 6) / st) + 1, p = new Float32Array(nS);
    for (let k = 0; k < nS; k++) p[k] = samp(c.x + dx * k * st, c.y + dy * k * st);
    prof.push(p);
    // levels: blood from the inner half of the drawn cavity, tissue from the band and just beyond
    for (let k = 0; k < nS; k++) {
      const r = k * st;
      if (!Number.isFinite(p[k])) continue;
      if (r < 0.6 * rd[i]) inner.push(p[k]); else if (r > rd[i] - bandPx(i)) outer.push(p[k]);
    }
  }
  const blood = pct(inner, 0.3), bright = pct(outer, 0.9), C = bright - blood;
  if (!(C >= 20)) return { ...fail('low contrast'), debug: { why: 'low contrast', C, ms: 0 } };
  const tDark = blood + 0.45 * C, tHi = blood + 0.5 * C;
  const hs = Math.round(2 / st), win = Math.round(5 / st), gap = Math.round(1.5 / st);

  const cands = [];
  for (let i = 0; i < N; i++) {
    const p = prof[i], nS = p.length, list = [], b = bandPx(i);
    const kLo = Math.max(hs + 1, Math.ceil((rd[i] - b) / st)), kHi = Math.min(nS - hs - 2, Math.floor((rd[i] + b) / st));
    const D = k => p[k + hs] - p[k - hs];
    let prevD = -Infinity;
    for (let k = kLo; k <= kHi; k++) {
      const d = D(k), dn = D(k + 1);
      if (!(d >= prevD && d > dn)) { prevD = d; continue; }
      prevD = d;
      if (!(d >= o.minStep * C)) continue;
      let mn = Infinity, kMn = k;
      for (let j = Math.max(0, k - win); j <= k; j++) if (p[j] < mn) { mn = p[j]; kMn = j; }
      if (!(mn <= tDark)) continue;
      let mx = -Infinity, kMx = k;
      for (let j = k; j <= Math.min(nS - 1, k + win); j++) if (p[j] > mx) { mx = p[j]; kMx = j; }
      if (mx - mn < o.minStep * C) continue;
      const thr = Math.min(tHi, (mn + mx) / 2);
      let j = k, lastHi = -1, misses = 0;
      while (j < nS && Number.isFinite(p[j])) {
        if (p[j] >= thr) { lastHi = j; misses = 0; } else if (lastHi >= 0 && ++misses > gap) break;
        else if (lastHi < 0 && j - k > win) break;
        j++;
      }
      const run = lastHi < 0 ? 0 : (lastHi - k) * st;
      if (run < minRun && lastHi < nS - 1 - gap) continue;      // (run cut short by the profile end still counts)
      const mid = (mn + mx) / 2;
      let r = k * st;
      for (let q = kMn; q < kMx; q++) if (p[q] < mid && p[q + 1] >= mid) { r = (q + (mid - p[q]) / (p[q + 1] - p[q])) * st; break; }
      if (Math.abs(r - rd[i]) > b) continue;
      const s = clamp01(d / (o.sNorm * C)) * Math.min(1, Math.max(run, minRun) / runRef);
      if (s < o.minScore) continue;
      list.push({ r, s, d, mn, mx });
    }
    cands.push(list);
  }

  // Circular Viterbi (3 laps, keep the middle one). State 0 = "no edge" (keeps the drawing's offset).
  const unary = (i, cd) => cd ? -cd.s + o.priorW * ((cd.r - rd[i]) / bandPx(i)) ** 2 : 0;
  const rel = (i, cd) => cd ? cd.r / rd[i] - 1 : null;          // offset as a fraction of the drawing
  const jump = (a, b) => o.smoothW * ((a - b) / o.jumpRef) ** 2;
  const L = 3 * N, cost = [], back = [];
  for (let t = 0; t < L; t++) {
    const i = t % N, S = [null, ...cands[i]], cc = new Float64Array(S.length), bk = new Int32Array(S.length);
    if (t === 0) S.forEach((s, j) => { cc[j] = unary(i, s); });
    else {
      const ip = (t - 1) % N, Sp = [null, ...cands[ip]], pc = cost[t - 1];
      S.forEach((s, j) => {
        let best = Infinity, bi = 0;
        Sp.forEach((q, k) => {
          let tr;
          if (!s && !q) tr = 0;
          else if (!s || !q) tr = o.missCost;
          else tr = jump(rel(ip, q), rel(i, s));
          const v = pc[k] + tr;
          if (v < best) { best = v; bi = k; }
        });
        cc[j] = best + unary(i, s); bk[j] = bi;
      });
    }
    cost.push(cc); back.push(bk);
  }
  let j = 0, best = Infinity;
  cost[L - 1].forEach((v, k) => { if (v < best) { best = v; j = k; } });
  const pick = new Array(L);
  for (let t = L - 1; t >= 0; t--) { pick[t] = j; j = back[t][j]; }
  const chosen = [], off = new Float64Array(N).fill(NaN);
  for (let i = 0; i < N; i++) {
    const s = pick[N + i], cd = s > 0 ? cands[i][s - 1] : null;
    chosen.push(cd);
    if (cd) off[i] = rel(i, cd);
  }
  // Outliers: offset far from the local circular median of offsets
  let rejected = 0;
  const offC = Float64Array.from(off);
  for (let i = 0; i < N; i++) {
    if (!Number.isFinite(off[i])) continue;
    const nb = [];
    for (let k = -4; k <= 4; k++) { const v = off[wrap(i + k, N)]; if (Number.isFinite(v)) nb.push(v); }
    if (nb.length >= 3 && Math.abs(off[i] - median(nb)) > 0.6 * o.band) { offC[i] = NaN; rejected++; }
  }
  const nClean = offC.filter(Number.isFinite).length, fracClean = nClean / N;
  const offF = fillCircular(offC);                    // no-edge rays: the drawing shifted by the neighbours' offset
  if (!offF || fracClean < 0.15) {
    return { points: null, gate: 'red', confidence: 0, debug: { why: 'too few edges', fracClean, C, ms: elapsed(t0) } };
  }
  let radii = Float64Array.from(rd, (r, i) => r * (1 + offF[i]));
  let hullGain = 0;
  if (o.hull) {
    const hr = hullRadii(radii), hd = o.capHull ? hullRadii(rd) : rd;
    // bridge dents (papillary muscles = cavity), but never beyond the band around the drawing's own hull
    for (let i = 0; i < N; i++) hr[i] = Math.min(hr[i], Math.max(radii[i], hd[i] + bandPx(i)));
    let s0 = 0, s1 = 0; for (let i = 0; i < N; i++) { s0 += radii[i]; s1 += hr[i]; }
    hullGain = s1 / Math.max(s0, 1e-9) - 1;
    radii = hr;
  }
  radii = smoothCircular(radii, 2);

  // Confidence and gate
  const strengths = chosen.filter(Boolean).map(cd => cd.s);
  const strength = strengths.length ? median(strengths) : 0;
  const offs = [...offC].filter(Number.isFinite);
  const offSd = offs.length > 2 ? Math.sqrt(offs.reduce((a, v) => a + (v - median(offs)) ** 2, 0) / offs.length) : 1;
  const steady = clamp01(1 - offSd / o.band);
  const confidence = clamp01(0.5 * fracClean + 0.25 * strength + 0.25 * steady);
  let gate = 'amber';
  if (fracClean < GATE.redClean || confidence < GATE.redConf) gate = 'red';
  else if (fracClean >= GATE.greenClean && confidence >= GATE.greenConf && hullGain <= 0.02) gate = 'green';

  const pts = [];
  for (let k = 0; k < 96; k++) {
    const f = (k / 96) * N, i = Math.floor(f), a = f - i, t = (k / 96) * 2 * Math.PI;
    const r = radii[i % N] * (1 - a) + radii[(i + 1) % N] * a;
    pts.push({ x: Math.max(0, Math.min(w - 1, c.x + r * Math.cos(t))), y: Math.max(0, Math.min(h - 1, c.y + r * Math.sin(t))) });
  }
  return { points: pts, gate, confidence, debug: { fracClean, strength, steady, rejected, hullGain, C, blood, bright, R, center: c, ms: elapsed(t0) } };
}
function elapsed(t0) { return (typeof performance !== 'undefined' ? performance : Date).now() - t0; }

/**
 * drawingToTrace(gray, w, h, stroke, { snap = true }) → { raw, points, gate, confidence, gapFrac, ms } or null.
 * raw = the drawing as dots; points = what to put on the screen (snapped dots, or raw if snap is off / red).
 */
export function drawingToTrace(gray, w, h, stroke, { snap = true, ...opts } = {}) {
  const t0 = elapsed(0);
  const lp = strokeToLoop(stroke);
  if (!lp) return null;
  const n = lp.points.length;
  const out = { raw: lp.points, points: lp.points, gate: null, confidence: null, gapFrac: lp.gapFrac, trimmed: lp.trimmed, snapped: false };
  if (snap && gray) {
    const r = snapDrawing(gray, w, h, lp.dense, opts);
    out.gate = r.gate; out.confidence = r.confidence; out.debug = r.debug;
    if (r.points && r.gate !== 'red') { out.points = resampleClosed(r.points, n); out.snapped = true; }
  }
  out.ms = elapsed(0) - t0;
  return out;
}
