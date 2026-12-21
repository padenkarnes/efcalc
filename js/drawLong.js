// drawLong.js: freehand drawing for the ME 4C / ME 2C views (no AI).
// The user draws the LV endocardium as one open line: mitral hinge, round the apex, to the other hinge. This module
//  1. tells such a drawing from a press-slide-lift that only positions one dot (readStroke),
//  2. turns it into 15 editable dots: first hinge, 6 along that wall, apex, 6 along the other wall, second hinge, and
//  3. optionally snaps them onto the nearby border with the ME edge snap (snapLong.js), seeded with the drawn line.
// Pure functions, no DOM. Points are {x, y} image pixels; frames are Uint8Array gray, row-major, w x h.
import { snapLongAxis } from './snapLong.js';
import { spline } from './geometry.js';

const N_DOTS = 15, RAYS = 4, HALF = ((N_DOTS - 1) / 2) * RAYS;     // 28 dense steps per wall
// A stroke is a drawing only if it is ALL of these (anything else places a dot where the finger lifts):
const RULE = {
  minDepth: 0.18,      // its far point is at least this fraction of the image's shorter side from its hinge line's middle (real ES: from 0.29)
  minFat: 0.18,        // enclosed area / depth²: a real "U", not out and back along the same path (a slim ES LV is ~0.25)
  minDepthWidth: 0.6,  // depth / distance between its ends: it turned back, not a straight or gently curved slide
};
// ...and a drawing is usable only if:
const USE = {
  minGap: 0.15,        // the two ends are at least this fraction of the depth apart (else it's a closed loop: no hinges)
  minWallRatio: 0.7,   // shorter wall / longer wall, hinge to apex (else the line stopped partway up the second wall)
};

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
function farthest(P, M) { let k = 0, d = -1; P.forEach((p, i) => { const v = dist(p, M); if (v > d) { d = v; k = i; } }); return { k, d }; }
function area(P) { let s = 0; for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; s += a.x * b.y - b.x * a.y; } return Math.abs(s) / 2; }
// n + 1 points evenly spaced by arc length along the open line P, ends kept.
function resampleOpen(P, n) {
  const c = [0]; for (let i = 1; i < P.length; i++) c.push(c[i - 1] + dist(P[i - 1], P[i]));
  const L = c[c.length - 1], out = []; let j = 0;
  for (let k = 0; k <= n; k++) {
    const s = (k / n) * L; while (j < P.length - 2 && c[j + 1] < s) j++;
    const seg = c[j + 1] - c[j], t = seg > 0 ? Math.min(1, (s - c[j]) / seg) : 0;
    out.push({ x: P[j].x + (P[j + 1].x - P[j].x) * t, y: P[j].y + (P[j + 1].y - P[j].y) * t });
  }
  out[n] = { ...P[P.length - 1] };
  return out;
}
function smoothOpen(P, passes) {                                    // light [1 2 1] smoothing of finger jitter, ends fixed
  for (let p = 0; p < passes; p++) P = P.map((q, i) => i === 0 || i === P.length - 1 ? q
    : { x: (P[i - 1].x + 2 * q.x + P[i + 1].x) / 4, y: (P[i - 1].y + 2 * q.y + P[i + 1].y) / 4 });
  return P;
}
const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const crosses = (a, b, c, d) => cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;

/**
 * readStroke(stroke, w, h) → { kind, why?, dense? }
 *   'place': not a drawing (a tap, or a slide that positions a dot): place one dot where the finger lifted.
 *   'draw':  a usable drawing. dense = 57 points, hinge → apex (index 28) → hinge, evenly spaced along each wall.
 *   'redo':  clearly a drawing, but not usable: why = 'closed' (ends meet or cross) or 'unfinished' (stopped partway).
 */
export function readStroke(stroke, w, h) {
  const place = { kind: 'place' };
  if (!stroke || stroke.length < 6) return place;
  const P = [stroke[0]];
  for (const q of stroke) if (dist(q, P[P.length - 1]) >= 0.75) P.push(q);
  if (P.length < 6) return place;
  const S = smoothOpen(resampleOpen(P, 160), 4), A = S[0], B = S[160], W = dist(A, B);
  const { k, d: D } = farthest(S, mid(A, B));
  if (D < RULE.minDepth * Math.min(w, h) || area(S) < RULE.minFat * D * D || D < RULE.minDepthWidth * W) return place;
  if (W < USE.minGap * D) return { kind: 'redo', why: 'closed' };
  for (let i = 0; i < 56; i++) for (let j = 104; j < 160; j++) if (crosses(S[i], S[i + 1], S[j], S[j + 1])) return { kind: 'redo', why: 'closed' };
  const a = dist(A, S[k]), b = dist(B, S[k]);
  if (Math.min(a, b) < USE.minWallRatio * Math.max(a, b) || k < 8 || k > 152) return { kind: 'redo', why: 'unfinished' };
  return { kind: 'draw', dense: [...resampleOpen(S.slice(0, k + 1), HALF), ...resampleOpen(S.slice(k), HALF).slice(1)] };
}

const dots = dense => dense.filter((_, i) => i % RAYS === 0).map(p => ({ ...p }));

/**
 * drawingToLongTrace(gray, w, h, stroke, { snap = true, passes, ...snapLong options })
 *   → { kind: 'place' | 'redo', why } or { kind: 'draw', raw, points, gate, confidence, snapped, ms }.
 * raw = the drawing as 15 dots; points = what to show (snapped dots, or raw if the snap is off or red).
 */
export function drawingToLongTrace(gray, w, h, stroke, { snap = true, passes = 2, ...opts } = {}) {
  const now = () => (typeof performance !== 'undefined' ? performance : Date).now(), t0 = now();
  const s = readStroke(stroke, w, h);
  if (s.kind !== 'draw') return s;
  const raw = dots(s.dense), out = { kind: 'draw', raw, points: raw, gate: null, confidence: null, snapped: false };
  if (snap && gray) {
    let line = s.dense;
    for (let p = 0; p < passes; p++) {                              // later passes: again around the first result, hinges stay as drawn
      const r = snapLongAxis(gray, w, h, line[0], line[2 * HALF], line[HALF], { nPts: N_DOTS, raysPerSeg: RAYS, ...opts, outline: line });
      if (p === 0) { out.gate = r.gate; out.confidence = r.confidence; }
      if (r.gate === 'red') break;
      Object.assign(out, { gate: r.gate, confidence: r.confidence, points: r.points, snapped: true });
      line = r.debug.dense;
    }
  }
  out.ms = now() - t0;
  return out;
}

// ---------- one-swoop wall adjustment ----------
// With an ME outline on screen, a stroke that runs ALONG a wall redraws that wall; hinges and apex never move.
const SWEEP = {
  minSpan: 0.35,       // it covers at least this fraction of the wall's length, and is itself at least that long
  maxDrift: 0.4,       // it doesn't pull away: change in distance from the wall / length covered along it
  maxOff: 0.35,        // it is never farther from the wall than this fraction of the wall's length
  maxPath: 1.6,        // not a zigzag: its length / length covered
  blend: 0.15,         // a partial sweep eases back into the old wall over this fraction of the wall
  ramp: 0.12,          // ...and into the fixed hinge / apex over this fraction
};
// Nearest place on wall C (cumulative lengths c) to p: s = 0 at the hinge … 1 at the apex, d = distance.
function onWall(C, c, p) {
  let d = Infinity, s = 0;
  for (let i = 0; i < C.length - 1; i++) {
    const a = C[i], b = C[i + 1], dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L)), e = Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
    if (e < d) { d = e; s = c[i] + t * (c[i + 1] - c[i]); }
  }
  return { s: s / c[c.length - 1], d };
}
const lengths = P => { const c = [0]; for (let i = 1; i < P.length; i++) c.push(c[i - 1] + dist(P[i - 1], P[i])); return c; };
function apexDot(pts) {                                             // the untouched 15-dot outline has it in the middle
  if (pts.length === N_DOTS) return (N_DOTS - 1) / 2;
  return farthest(pts, mid(pts[0], pts[pts.length - 1])).k;
}

/**
 * sweepWalls(pts, stroke) → { points, walls } or null if the stroke is not a sweep along a wall (then it is a normal drag).
 * pts: the ME outline's dots (hinge … apex … hinge). points: same number of dots; those along the swept stretch now lie on
 * the stroke, exactly as drawn. walls = 1, or 2 when one stroke ran round the apex and covered both walls.
 */
export function sweepWalls(pts, stroke) {
  const ia = apexDot(pts), n = pts.length;
  if (ia < 3 || n - 1 - ia < 3 || !stroke || stroke.length < 4) return null;
  const P0 = [stroke[0]];
  for (const q of stroke) if (dist(q, P0[P0.length - 1]) >= 0.75) P0.push(q);
  if (P0.length < 4) return null;
  const P = smoothOpen(resampleOpen(P0, 80), 2), len = X => lengths(X)[X.length - 1];
  if (len(P0) > 2.5 * len(P)) return null;                          // a scribble that smoothing flattened
  const curve = spline(pts, false, 10);
  const walls = [{ C: curve.slice(0, ia * 10 + 1), dot: k => k, m: ia }, { C: curve.slice(ia * 10).reverse(), dot: k => n - 1 - k, m: n - 1 - ia }];
  for (const w of walls) { w.c = lengths(w.C); w.L = w.c[w.c.length - 1]; }
  let k = 0; P.forEach((p, i) => { if (dist(p, pts[ia]) < dist(P[k], pts[ia])) k = i; });   // split where it passes the apex
  const points = pts.map(p => ({ x: p.x, y: p.y })), done = new Set();
  for (const part of [P.slice(0, k + 1), P.slice(k)]) {
    if (part.length < 4) continue;
    const [w, on] = walls.map(x => [x, part.map(p => onWall(x.C, x.c, p))]).sort((a, b) => a[1].reduce((s, q) => s + q.d, 0) - b[1].reduce((s, q) => s + q.d, 0))[0];
    let Q = part, u = on;
    if (u[0].s > u[u.length - 1].s) { Q = [...Q].reverse(); u = [...u].reverse(); }          // hinge → apex
    let i0 = 0, i1 = Q.length - 1;                                                          // drop what ran past the hinge or apex
    while (i0 < i1 && u[i0 + 1].s < 0.005) i0++;
    while (i1 > i0 && u[i1 - 1].s > 0.995) i1--;
    Q = Q.slice(i0, i1 + 1); u = u.slice(i0, i1 + 1);
    if (Q.length < 4) continue;
    const s0 = u[0].s, s1 = u[u.length - 1].s, span = (s1 - s0) * w.L, q = lengths(Q), Lq = q[q.length - 1];
    if (s1 - s0 < SWEEP.minSpan || Lq < SWEEP.minSpan * w.L || Lq > SWEEP.maxPath * span || Math.max(...u.map(x => x.d)) > SWEEP.maxOff * w.L
      || Math.abs(u[u.length - 1].d - u[0].d) > SWEEP.maxDrift * span || done.has(w)) continue;
    const at = (A, c, L) => { let j = 0; while (j < A.length - 2 && c[j + 1] < L) j++; const t = Math.min(1, Math.max(0, (L - c[j]) / (c[j + 1] - c[j] || 1))); return { x: A[j].x + (A[j + 1].x - A[j].x) * t, y: A[j].y + (A[j + 1].y - A[j].y) * t }; };
    for (let j = 1; j < w.m; j++) {
      const s = w.c[j * 10] / w.L, sIn = Math.max(s0, Math.min(s1, s)), from = at(w.C, w.c, sIn * w.L), to = at(Q, q, (sIn - s0) / (s1 - s0) * Lq);
      const g = Math.max(0, 1 - Math.abs(s - sIn) / SWEEP.blend) * Math.min(1, s / SWEEP.ramp, (1 - s) / SWEEP.ramp), o = points[w.dot(j)];
      points[w.dot(j)] = { x: o.x + g * (to.x - from.x), y: o.y + g * (to.y - from.y) };
    }
    done.add(w);
  }
  return done.size ? { points, walls: done.size } : null;
}
