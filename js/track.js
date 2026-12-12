// track.js: ED/ES frame suggester that runs the no-AI snap on every frame of the loop. No DOM.
// Imports only the two snap modules. In the app copy, change the two import paths to './snap.js' and
// './snapLong.js' (see README).
//
// Input: the straightened frames of one loop, the view kind and ONE seed from the frame the user traced.
//   long  (ME 4C / 2C): seed = { frame, hingeA, hingeB, apex }   (the user's first, last and middle dot)
//   short (TG SAX)    : seed = { frame, center, ref? }           (the cavity tap, or the trace centroid; ref =
//                       { radius, phase } of the traced loop, a size prior for every frame's snap, see snap.js)
// Method:
//  1. Walk from the seed frame forward to the end and backward to the start, one frame at a time.
//     ME: the hinges move with the annulus (the base descends in systole), so each hinge is re-found by
//         normalised cross-correlation in a +-6 px search (scaled with image size), scored half against
//         the neighbouring frame's patch and half against the TRACED frame's patch (a drift anchor), and
//         never more than 25% of the length from the tap. The apex for frame f is the apex dot the snap
//         returned on the neighbouring frame (the snap itself moves it at most +-6% per frame). Then
//         snapLongAxis. (opts.apexMode 'fixed' / 'ncc' are the tested alternatives.)
//     TG: snapShortAxis seeded at the centroid of the neighbouring frame's loop (or the previous seed
//         if that snap was red).
//  2. Area per frame: ME = area of the snapped outline closed across the annulus; TG = loop area.
//     Red frames count as missing and are filled by interpolation.
//  3. Smooth over time: 3-frame median (kills single-frame snap failures), then Gaussian (sigma 1 frame).
//  4. ED candidates = local maxima in the top 40% of the swing; ES candidates = local minima in the
//     bottom 40% (never the first or last frame: an extremum there is unconfirmed; the traced frame
//     itself may still be ED at an end of the loop).
//     ED = the candidate nearest the traced frame; ES = the nearest minimum after it
//     (before it if the loop ends first). Positions refined by a parabola through the smoothed curve.
//  5. Confidence from: fraction of frames that snapped (not red), swing relative to frame-to-frame
//     noise, and whether a clean max/min pair exists.
import { snapShortAxis } from './snap.js';
import { snapLongAxis } from './snapLong.js';

const DEF = {
  sigmaT: 1.0,        // temporal Gaussian smoothing, frames
  hingeSearch: 6,     // px at 360 px image (scaled with min(w,h))
  apexSearch: 3,
  patch: 7,           // NCC patch half-size, px at 360
  apexMinNcc: 0.6,    // apexMode 'ncc': apex moves only if the best match beats this
  apexMode: 'snap',   // 'snap' (previous frame's snapped apex; best in tests) | 'fixed' (seed apex every frame) | 'ncc' (patch tracking)
  anchorW: 0.5,       // hinge NCC weight of the traced-frame template (drift anchor) vs the previous frame
  maxHingeDrift: 0.25, // a hinge never strays more than this x (seed length) from its tap
  extWin: 3,          // local max/min window, frames (each side)
};

const clamp01 = v => Math.max(0, Math.min(1, v));
function polyArea(pts) {
  let s = 0;
  for (let i = 0, n = pts.length; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; s += a.x * b.y - b.x * a.y; }
  return Math.abs(s) / 2;
}
function centroid(pts) {
  let A = 0, x = 0, y = 0;
  for (let i = 0, n = pts.length; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n], c = a.x * b.y - b.x * a.y; A += c; x += (a.x + b.x) * c; y += (a.y + b.y) * c; }
  return Math.abs(A) < 1e-9 ? null : { x: x / (3 * A), y: y / (3 * A) };
}

// Zero-mean patch (2R+1)^2 around p in image a, or null if out of bounds / flat.
function template(a, w, h, p, R) {
  const px = Math.round(p.x), py = Math.round(p.y);
  if (px - R < 0 || py - R < 0 || px + R >= w || py + R >= h) return null;
  const n = (2 * R + 1) ** 2, t = new Float64Array(n);
  let m = 0, k = 0;
  for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) { t[k] = a[(py + y) * w + px + x]; m += t[k++]; }
  m /= n; let v = 0;
  for (let i = 0; i < n; i++) { t[i] -= m; v += t[i] * t[i]; }
  return v < 1e-6 ? null : { t, v };
}
// Find point p (from the previous frame) in image b: best integer shift within +-S, scored by the
// weighted NCC against several templates (previous frame, and the traced frame as a drift anchor).
function nccTrack(b, w, h, p, R, S, temps) {
  const px = Math.round(p.x), py = Math.round(p.y), n = (2 * R + 1) ** 2;
  temps = temps.filter(q => q.T);
  if (!temps.length || px - R - S < 0 || py - R - S < 0 || px + R + S >= w || py + R + S >= h) return { x: p.x, y: p.y, ncc: 0 };
  const wsum = temps.reduce((s, q) => s + q.wt, 0);
  let best = -2, bx = 0, by = 0;
  for (let dy = -S; dy <= S; dy++) for (let dx = -S; dx <= S; dx++) {
    let sb = 0, sbb = 0;
    const sab = new Float64Array(temps.length);
    let k = 0;
    for (let y = -R; y <= R; y++) {
      const row = (py + dy + y) * w + px + dx;
      for (let x = -R; x <= R; x++) { const v = b[row + x]; sb += v; sbb += v * v; for (let j = 0; j < temps.length; j++) sab[j] += temps[j].T.t[k] * v; k++; }
    }
    const vb = sbb - sb * sb / n;
    if (vb < 1e-6) continue;
    let c = 0;
    for (let j = 0; j < temps.length; j++) c += temps[j].wt * sab[j] / Math.sqrt(temps[j].T.v * vb);
    c = c / wsum - 0.002 * (dx * dx + dy * dy);    // tiny preference for no motion
    if (c > best) { best = c; bx = dx; by = dy; }
  }
  return { x: p.x + bx, y: p.y + by, ncc: best };
}

function median3(a) { return a.map((v, i) => { const t = [a[Math.max(0, i - 1)], v, a[Math.min(a.length - 1, i + 1)]].sort((p, q) => p - q); return t[1]; }); }
function gaussSmooth(a, s) {
  if (!(s > 0)) return a.slice();
  const R = Math.ceil(2.5 * s), k = [];
  for (let i = -R; i <= R; i++) k.push(Math.exp(-(i * i) / (2 * s * s)));
  return a.map((_, i) => { let t = 0, ws = 0; for (let j = -R; j <= R; j++) { const q = i + j; if (q < 0 || q >= a.length) continue; t += k[j + R] * a[q]; ws += k[j + R]; } return t / ws; });
}
function fillNaN(a) {
  const idx = []; a.forEach((v, i) => { if (Number.isFinite(v)) idx.push(i); });
  if (!idx.length) return null;
  const out = a.slice();
  for (let i = 0; i < a.length; i++) {
    if (Number.isFinite(a[i])) continue;
    let lo = -1, hi = -1;
    for (const j of idx) { if (j < i) lo = j; else { hi = j; break; } }
    out[i] = lo < 0 ? a[hi] : hi < 0 ? a[lo] : a[lo] + (a[hi] - a[lo]) * (i - lo) / (hi - lo);
  }
  return out;
}
// parabolic refinement of an extremum at integer i; returns the nearest integer frame after refinement
function refine(c, i) {
  if (i <= 0 || i >= c.length - 1) return i;
  const d = c[i - 1] - 2 * c[i] + c[i + 1];
  if (Math.abs(d) < 1e-12) return i;
  const off = 0.5 * (c[i - 1] - c[i + 1]) / d;
  return Math.abs(off) <= 1 ? Math.round(i + off) : i;
}

// Pick ED / ES from a smoothed area curve. f0 = traced frame (ED preferred nearest to it).
export function pickEdEs(c, f0 = 0, win = DEF.extWin) {
  const n = c.length, lo = Math.min(...c), hi = Math.max(...c), r = hi - lo;
  if (!(r > 0) || n < 5) return null;
  const isMax = i => { for (let j = Math.max(0, i - win); j <= Math.min(n - 1, i + win); j++) if (c[j] > c[i]) return false; return true; };
  const isMin = i => { for (let j = Math.max(0, i - win); j <= Math.min(n - 1, i + win); j++) if (c[j] < c[i]) return false; return true; };
  const maxs = [], mins = [];
  for (let i = 0; i < n; i++) {
    const edge = i === 0 || i === n - 1;              // first/last frame: extremum unconfirmed, skip
    if (c[i] >= lo + 0.6 * r && isMax(i) && (!edge || i === f0) && !(maxs.length && i - maxs[maxs.length - 1] <= win)) maxs.push(i);   // ...unless it is the traced frame
    if (c[i] <= lo + 0.4 * r && isMin(i) && !edge && !(mins.length && i - mins[mins.length - 1] <= win)) mins.push(i);
  }
  if (!maxs.length || !mins.length) return { ed: null, es: null, maxs, mins };
  let ed = maxs[0];
  for (const m of maxs) if (Math.abs(m - f0) < Math.abs(ed - f0) || (Math.abs(m - f0) === Math.abs(ed - f0) && c[m] > c[ed])) ed = m;
  const after = mins.filter(m => m > ed), before = mins.filter(m => m < ed);
  const es = after.length ? after[0] : before[before.length - 1];
  return { ed: refine(c, ed), es: refine(c, es), maxs, mins };
}

/**
 * trackBeat(frames, w, h, kind, seed, opts)
 * frames: array of Uint8Array (w*h). kind: 'long' | 'short'. seed: see header.
 * Returns { ed, es, confidence, gate, areas, smooth, outlines, gates, taps, ms, debug }.
 *   ed / es: suggested frame indices (null if none). areas: per-frame raw area, px^2 (NaN = red).
 *   outlines[f]: the snapped points for frame f (null if red) — usable as a starting trace.
 */
export function trackBeat(frames, w, h, kind, seed, opts = {}) {
  const now = () => (typeof performance !== 'undefined' ? performance : Date).now();
  const t0 = now(), o = { ...DEF, ...opts }, n = frames.length, sc = Math.min(w, h) / 360;
  const f0 = Math.max(0, Math.min(n - 1, seed.frame | 0));
  const areas = new Array(n).fill(NaN), outlines = new Array(n).fill(null), gates = new Array(n).fill('red'), taps = new Array(n).fill(null);
  const R = Math.max(3, Math.round(o.patch * sc)), Sh = Math.max(2, Math.round(o.hingeSearch * sc)), Sa = Math.max(1, Math.round(o.apexSearch * sc));

  const runLong = (f, tp) => {
    const r = snapLongAxis(frames[f], w, h, tp.hingeA, tp.hingeB, tp.apex);
    taps[f] = tp; gates[f] = r.gate;
    if (r.gate !== 'red') { outlines[f] = r.points; areas[f] = polyArea(r.debug.dense || r.points); }
    return r;
  };
  const runShort = (f, c) => {
    const r = snapShortAxis(frames[f], w, h, c, seed.ref ? { ref: seed.ref, precenter: 0 } : { precenter: 0 });   // seeds are loop centroids: no tap retry
    taps[f] = { center: c }; gates[f] = r.gate;
    if (r.gate !== 'red' && r.points.length >= 3) { outlines[f] = r.points; areas[f] = polyArea(r.points); }
    return r.gate !== 'red' && r.points.length >= 3 ? (centroid(r.points) || c) : c;
  };

  if (kind === 'long') {
    const first = { hingeA: seed.hingeA, hingeB: seed.hingeB, apex: seed.apex };
    const g0 = frames[f0];
    const anchor = { A: template(g0, w, h, first.hingeA, R), B: template(g0, w, h, first.hingeB, R), P: template(g0, w, h, first.apex, R) };
    const Lseed = Math.hypot(first.apex.x - (first.hingeA.x + first.hingeB.x) / 2, first.apex.y - (first.hingeA.y + first.hingeB.y) / 2);
    const maxDrift = o.maxHingeDrift * Lseed;
    // keep a tracked hinge within maxDrift of where the user tapped it
    const limit = (q, s0) => { const d = Math.hypot(q.x - s0.x, q.y - s0.y); return d <= maxDrift ? q : { x: s0.x + (q.x - s0.x) * maxDrift / d, y: s0.y + (q.y - s0.y) * maxDrift / d }; };
    const snapped0 = runLong(f0, first);
    for (const dir of [1, -1]) {
      let tp = first, prevSnap = snapped0;
      for (let f = f0 + dir; f >= 0 && f < n; f += dir) {
        const a = frames[f - dir], b = frames[f], wA = o.anchorW;
        const hA = nccTrack(b, w, h, tp.hingeA, R, Sh, [{ T: template(a, w, h, tp.hingeA, R), wt: 1 - wA }, { T: anchor.A, wt: wA }]);
        const hB = nccTrack(b, w, h, tp.hingeB, R, Sh, [{ T: template(a, w, h, tp.hingeB, R), wt: 1 - wA }, { T: anchor.B, wt: wA }]);
        let apex = first.apex;                                   // 'fixed': TEE apex barely moves; the snap may still adjust it +-6%
        if (o.apexMode === 'ncc') {
          const ap = nccTrack(b, w, h, tp.apex, R, Sa, [{ T: template(a, w, h, tp.apex, R), wt: 1 - wA }, { T: anchor.P, wt: wA }]);
          apex = ap.ncc >= o.apexMinNcc ? { x: ap.x, y: ap.y } : tp.apex;
        } else if (o.apexMode === 'snap' && prevSnap) apex = prevSnap.points[(prevSnap.points.length - 1) / 2];
        tp = { hingeA: limit({ x: hA.x, y: hA.y }, first.hingeA), hingeB: limit({ x: hB.x, y: hB.y }, first.hingeB), apex };
        const r = runLong(f, tp);
        if (r.gate !== 'red') prevSnap = r;
      }
    }
  } else {
    const c0 = runShort(f0, seed.center);
    for (const dir of [1, -1]) {
      let c = c0;
      for (let f = f0 + dir; f >= 0 && f < n; f += dir) c = runShort(f, c);
    }
  }

  const nOk = areas.filter(Number.isFinite).length, fracOk = nOk / n;
  const fail = why => ({ ed: null, es: null, confidence: 0, gate: 'red', areas, smooth: null, outlines, gates, taps, ms: now() - t0, debug: { why, fracOk } });
  if (nOk < Math.max(5, 0.4 * n)) return fail('too few frames snapped');
  const filled = fillNaN(areas);
  const smooth = gaussSmooth(median3(filled), o.sigmaT);
  const pk = pickEdEs(smooth, f0, o.extWin);
  const lo = Math.min(...smooth), hi = Math.max(...smooth), range = hi - lo;
  const resid = filled.map((v, i) => Math.abs(v - smooth[i])).sort((a, b) => a - b);
  const noise = resid[Math.floor(resid.length / 2)] || 1e-6;
  const snr = range / noise, swing = range / Math.max(hi, 1);
  if (!pk || pk.ed === null || pk.es === null) return { ...fail('no clear max/min pair'), smooth, debug: { why: 'no clear max/min pair', fracOk, snr, swing } };
  let confidence = clamp01(0.4 * fracOk + 0.4 * clamp01((snr - 4) / 16) + 0.2 * clamp01((swing - 0.08) / 0.2));
  // red: < 60% of frames snapped, swing < 8% of the largest area, or swing < 4x the frame noise
  // green: confidence >= 0.75 and >= 85% of frames snapped. amber otherwise.
  let gate = 'amber';
  if (fracOk < 0.6 || swing < 0.08 || snr < 4) gate = 'red';
  else if (confidence >= 0.75 && fracOk >= 0.85) gate = 'green';
  if (gate === 'red') confidence = Math.min(confidence, 0.4);
  return { ed: pk.ed, es: pk.es, confidence, gate, areas, smooth, outlines, gates, taps, ms: now() - t0,
    debug: { fracOk, snr, swing, noise, maxs: pk.maxs, mins: pk.mins } };
}
