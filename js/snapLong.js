// snapLong.js: "edge snap" for the mid-esophageal long-axis views (ME 4C / ME 2C). No AI.
// The user taps hinge, hinge, apex (the app's existing order). The app's initialOutline() draws a
// fixed half-ellipse of 15 dots through them. This module starts from the SAME outline and moves
// every non-hinge dot along its outward normal onto the dark->bright endocardial edge.
// Pure functions, no DOM, no imports. Frame format matches the app: Uint8Array gray, row-major, w x h.
//
// Method (per call):
//  1. Build the app's half-ellipse (identical formula to main.js initialOutline) and a dense copy
//     of it: 4 "rays" per dot interval (57 rays for 15 dots), each with its outward normal.
//  2. Gaussian-smooth a crop around the outline (sigma ~1.5 px).
//  3. Sample an intensity profile along each normal, from a little inside to well outside the
//     initial line. The search band is wide along the walls (the LV is usually much wider than
//     the annulus) and narrows to +-6% of the length near the apex, so the apex stays where tapped.
//  4. On each ray list candidate endocardial edges (as in ml/snap/snap.js): dark->bright steps
//     with blood-dark just inside and bright tissue SUSTAINED outward. The sustained-run rule
//     skips thin bright things inside the cavity: trabeculae, chordae, open mitral leaflets.
//  5. Pick one candidate (or "no edge") per ray with an open-chain Viterbi from hinge to hinge:
//     rewards strong edges, penalises offset jumps between neighbouring rays. Hinges are fixed.
//  6. Cleanup: reject offsets far from the local median; fill gaps by interpolating the offset between
//     the found wall on either side (opts.longGap = 'initial' instead sends gaps longer than
//     maxGapDots back to the initial outline). Hinges count as offset 0; if the apex ray has no edge
//     it is anchored at offset 0, i.e. it stays exactly where tapped. Smooth, clamp, then read the 15
//     dots back. `found` flags each dot that sits on a real edge (false = interpolated / initial).
//
// Gate: green = use as is; amber = use but check/drag; red = the snap is not trusted and
// `points` is the plain initial outline (so the app can always use r.points).
//
// Drawn outline (opts.outline, used by drawLong.js): instead of the half-ellipse the rays start from a line
// the user drew, given as (nPts-1)*raysPerSeg+1 points with the apex in the middle. The search is then a
// narrow band around that line everywhere (apex included), staying on the line is preferred, and "initial"
// is the drawing itself. Without opts.outline nothing below behaves differently.

const DEF = {
  nPts: 15,           // output dots (hinge ... apex ... hinge); must be odd so the apex is the middle dot
  raysPerSeg: 4,      // dense rays per dot interval
  fullness: 0.12,     // same as main.js initialOutline (mid-cavity fullness)
  sigma: 1.5,         // Gaussian smoothing, px
  step: 0.5,          // profile sampling step, px
  outFrac: 0.8,       // max outward search, fraction of the half-annulus length Ru
  inFrac: 0.45,       // max inward search, fraction of Ru
  apexTol: 0.06,      // apex dot may move +- this fraction of the M->apex length (along its normal)
  apexZone: 0.35,     // the band widens from apexTol to full over this fraction of the half-outline
  minStep: 0.2,       // min edge step, fraction of image contrast (bright - blood)
  runRefFrac: 0.025,  // bright run giving full score, fraction of min(w,h)
  minRunFrac: 0.012,  // shortest bright run that counts as wall, fraction of min(w,h)
  smoothW: 0.5,       // DP weight for offset jumps between neighbouring rays
  jumpRef: 0.12,      // offset jump (fraction of Ru) that costs smoothW
  missCost: 0.25,     // DP cost of switching between "edge" and "no edge"
  inwardBias: 0.05,   // small preference for the inner of two similar candidates (per Ru of offset)
  longGap: 'interp',  // 'interp' (default) or 'initial': what to do with gaps longer than maxGapDots
  maxGapDots: 2,      // gaps longer than this many dot intervals are "long" (never gated green)
  outline: null,      // drawn line to start from (see above); null = the half-ellipse through the three taps
  drawBand: 0.25,     // outline only: search +- this fraction of the drawn cavity's mean half-width
  drawBandMinPx: 4,   // outline only: ...but at least this many px
  drawPriorW: 0.35,   // outline only: cost of sitting at the band edge (quadratic)
  rampRays: 3,        // longGap 'initial' only: ramp length (rays) from a found edge back to the initial line
};

// ---------- small helpers (copied from ml/snap/snap.js so this file has no imports) ----------
function blurCrop(gray, w, h, x0, y0, x1, y1, sigma) {
  const cw = x1 - x0, ch = y1 - y0, rad = Math.max(1, Math.ceil(sigma * 2.5));
  const k = new Float32Array(2 * rad + 1);
  let ks = 0;
  for (let i = -rad; i <= rad; i++) { k[i + rad] = Math.exp(-(i * i) / (2 * sigma * sigma)); ks += k[i + rad]; }
  for (let i = 0; i < k.length; i++) k[i] /= ks;
  const tmp = new Float32Array(cw * ch), out = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    const row = (y + y0) * w;
    for (let x = 0; x < cw; x++) {
      let s = 0;
      for (let i = -rad; i <= rad; i++) s += k[i + rad] * gray[row + Math.min(w - 1, Math.max(0, x + x0 + i))];
      tmp[y * cw + x] = s;
    }
  }
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    let s = 0;
    for (let i = -rad; i <= rad; i++) s += k[i + rad] * tmp[Math.min(ch - 1, Math.max(0, y + i)) * cw + x];
    out[y * cw + x] = s;
  }
  return { img: out, cw, ch, x0, y0 };
}
function sampler(c) {
  return (x, y) => {
    const fx = x - c.x0, fy = y - c.y0;
    if (!(fx >= 0 && fy >= 0 && fx <= c.cw - 1 && fy <= c.ch - 1)) return NaN;
    const ix = Math.min(c.cw - 2, Math.floor(fx)), iy = Math.min(c.ch - 2, Math.floor(fy));
    const ax = fx - ix, ay = fy - iy, i = iy * c.cw + ix, m = c.img;
    return (m[i] * (1 - ax) + m[i + 1] * ax) * (1 - ay) + (m[i + c.cw] * (1 - ax) + m[i + c.cw + 1] * ax) * ay;
  };
}
const median = a => { const s = Float64Array.from(a).sort(); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const pct = (a, p) => { const s = Float64Array.from(a).sort(); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))] : NaN; };
const clamp01 = v => Math.max(0, Math.min(1, v));
const smoothstep = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
function polyArea(pts) {
  let s = 0;
  for (let i = 0, n = pts.length; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; s += a.x * b.y - b.x * a.y; }
  return Math.abs(s) / 2;
}

// The half-ellipse the app draws after hinge, hinge, apex. Identical to main.js initialOutline()
// except that clamping to the image is done by the caller (snapLongAxis clamps its output).
export function initialOutlineLong(A, B, apex, n = 15, fullness = DEF.fullness) {
  const M = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 };
  const u = { x: (B.x - A.x) / 2, y: (B.y - A.y) / 2 };
  const w = { x: apex.x - M.x, y: apex.y - M.y };
  const out = [];
  for (let k = 0; k < n; k++) {
    const th = Math.PI * (1 - k / (n - 1));
    const c = Math.cos(th) * (1 + fullness * Math.sin(th)), s = Math.sin(th);
    out.push({ x: M.x + c * u.x + s * w.x, y: M.y + c * u.y + s * w.y });
  }
  out[0] = { x: A.x, y: A.y }; out[n - 1] = { x: B.x, y: B.y };
  if (n % 2) out[(n - 1) / 2] = { x: apex.x, y: apex.y };
  return out;
}

/**
 * snapLongAxis(gray, w, h, hingeA, hingeB, apex, opts)
 * gray: Uint8Array (w*h, row-major, 0..255). hingeA, hingeB, apex: {x, y} image pixels, the three taps.
 * Returns { points, confidence, gate, found, offsets, initial, debug }.
 *   points: nPts dots, hinge A first, apex in the middle, hinge B last (the order geometry.js expects).
 *   On gate 'red', points === the plain initial outline (clamped), so the app can always use them.
 */
export function snapLongAxis(gray, w, h, hingeA, hingeB, apex, opts = {}) {
  const now = () => (typeof performance !== 'undefined' ? performance : Date).now();
  const t0 = now();
  const o = { ...DEF, ...opts };
  if (o.nPts % 2 === 0) o.nPts += 1;
  const minDim = Math.min(w, h);
  const runRef = opts.runRef ?? Math.max(4, o.runRefFrac * minDim);
  const minRun = opts.minRun ?? Math.max(2, o.minRunFrac * minDim);
  const clampP = p => ({ x: Math.max(0, Math.min(w - 1, p.x)), y: Math.max(0, Math.min(h - 1, p.y)) });
  const ok = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
  const n = o.nPts;
  const OL = o.outline;
  if (OL && (OL.length !== (n - 1) * o.raysPerSeg + 1 || !OL.every(ok))) return { points: [], confidence: 0, gate: 'red', found: [], offsets: null, initial: [], debug: { why: 'bad outline', ms: 0 } };
  const initial = OL ? OL.filter((_, j) => j % o.raysPerSeg === 0).map(clampP) : (ok(hingeA) && ok(hingeB) && ok(apex)) ? initialOutlineLong(hingeA, hingeB, apex, n, o.fullness).map(clampP) : [];
  const fail = (why, extra = {}) => ({ points: initial, confidence: 0, gate: 'red', found: initial.map(() => false), offsets: null, initial, debug: { why, ms: now() - t0, ...extra } });
  if (!gray || gray.length < w * h || !initial.length) return fail('bad input');

  const A = hingeA, B = hingeB;
  const M = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 };
  const u = { x: (B.x - A.x) / 2, y: (B.y - A.y) / 2 };
  const wv = { x: apex.x - M.x, y: apex.y - M.y };
  const Ru = Math.hypot(u.x, u.y), Lw = Math.hypot(wv.x, wv.y);
  if (Ru < 3 || Lw < 6) return fail('taps too close together');

  // ---- 1. dense rays along the initial outline
  const rps = o.raysPerSeg, N = (n - 1) * rps + 1, jA = (N - 1) / 2, f = o.fullness;
  const P = [], nr = [], tA = [];
  for (let j = 0; j < N; j++) {
    const th = Math.PI * (1 - j / (N - 1)), sn = Math.sin(th), cs = Math.cos(th);
    const c = cs * (1 + f * sn), dc = -sn * (1 + f * sn) + cs * f * cs, ds = cs;
    P.push({ x: M.x + c * u.x + sn * wv.x, y: M.y + c * u.y + sn * wv.y });
    const T = { x: dc * u.x + ds * wv.x, y: dc * u.y + ds * wv.y }, tl = Math.hypot(T.x, T.y) || 1;
    nr.push({ x: -T.y / tl, y: T.x / tl });
    tA.push(Math.abs(th - Math.PI / 2) / (Math.PI / 2));     // 0 at the apex, 1 at the hinges
  }
  if (OL) for (let j = 0; j < N; j++) {                        // drawn line: its own points and normals
    P[j] = { x: OL[j].x, y: OL[j].y };
    const a = OL[Math.max(0, j - 2)], b = OL[Math.min(N - 1, j + 2)], tl = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    nr[j] = { x: -(b.y - a.y) / tl, y: (b.x - a.x) / tl };
  }
  P[0] = { x: A.x, y: A.y }; P[N - 1] = { x: B.x, y: B.y }; P[jA] = { x: apex.x, y: apex.y };
  // orient normals outward: at the apex the outward normal points away from M (along wv)
  if (nr[jA].x * wv.x + nr[jA].y * wv.y < 0) for (const v of nr) { v.x = -v.x; v.y = -v.y; }

  // search bands
  const drawPx = OL ? Math.max(o.drawBandMinPx, o.drawBand * polyArea(P) / (2 * Lw)) : 0;
  const apexPx = OL ? drawPx : o.apexTol * Lw;
  const pa = { x: -wv.y / Lw, y: wv.x / Lw };                // unit perpendicular to the long axis
  const bandIn = new Float64Array(N), bandOut = new Float64Array(N);
  for (let j = 1; j < N - 1; j++) {
    const g = smoothstep(0, o.apexZone, tA[j]);
    bandOut[j] = OL ? drawPx : apexPx + g * (o.outFrac * Ru - apexPx);
    let bi = OL ? drawPx : apexPx + g * (o.inFrac * Ru - apexPx);
    // never search across the long axis
    const dAx = (P[j].x - M.x) * pa.x + (P[j].y - M.y) * pa.y, dn = nr[j].x * pa.x + nr[j].y * pa.y;
    if (Math.abs(dn) > 0.3 && Math.sign(dn) === Math.sign(dAx)) bi = Math.min(bi, 0.85 * Math.abs(dAx) / Math.abs(dn));
    bandIn[j] = Math.max(1, bi);
  }

  // ---- 2. blur a crop covering every profile
  const st = o.step, pre = 6, post = runRef + 6;
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  const grow = (x, y) => { bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y); };
  for (let j = 0; j < N; j++) {
    grow(P[j].x - nr[j].x * (bandIn[j] + pre), P[j].y - nr[j].y * (bandIn[j] + pre));
    grow(P[j].x + nr[j].x * (bandOut[j] + post), P[j].y + nr[j].y * (bandOut[j] + post));
  }
  grow(M.x, M.y); grow(apex.x, apex.y);
  const mg = Math.ceil(o.sigma * 3) + 2;
  const x0 = Math.max(0, Math.floor(bx0) - mg), y0 = Math.max(0, Math.floor(by0) - mg);
  const x1 = Math.min(w, Math.ceil(bx1) + mg + 1), y1 = Math.min(h, Math.ceil(by1) + mg + 1);
  if (x1 - x0 < 4 || y1 - y0 < 4) return fail('outline outside image');
  const samp = sampler(blurCrop(gray, w, h, x0, y0, x1, y1, o.sigma));

  // ---- 3. profiles
  const prof = [], s0 = new Float64Array(N), allS = [];
  for (let j = 1; j < N - 1; j++) {
    const sa = -bandIn[j] - pre, sb = bandOut[j] + post, nS = Math.ceil((sb - sa) / st) + 1;
    const p = new Float32Array(nS);
    for (let k = 0; k < nS; k++) {
      const s = sa + k * st;
      p[k] = samp(P[j].x + nr[j].x * s, P[j].y + nr[j].y * s);
      if (Number.isFinite(p[k])) allS.push(p[k]);
    }
    prof[j] = p; s0[j] = sa;
  }
  // levels: blood from the mid long axis (between 30% and 80% of M->apex), bright from the profiles
  const axisS = [];
  for (let t = 0.3; t <= 0.8; t += 1 / Lw) { const v = samp(M.x + wv.x * t, M.y + wv.y * t); if (Number.isFinite(v)) axisS.push(v); }
  const blood = Math.min(axisS.length ? median(axisS) : Infinity, pct(allS, 0.1));
  const bright = pct(allS, 0.92);
  const C = bright - blood;
  const tHi = blood + 0.5 * C, tDark = blood + 0.4 * C;
  const hs = Math.round(2 / st), win = Math.round(5 / st), gap = Math.round(1.5 / st);

  // ---- 4. candidates per ray (offset o along the normal, score q)
  const cands = [[]];
  for (let j = 1; j < N - 1; j++) {
    const p = prof[j], nS = p.length, list = [];
    const kLo = Math.max(hs + 1, Math.ceil((-bandIn[j] - s0[j]) / st)), kHi = Math.min(nS - hs - 2, Math.floor((bandOut[j] - s0[j]) / st));
    const D = k => p[k + hs] - p[k - hs];
    let prevD = -Infinity;
    for (let k = kLo; k <= kHi; k++) {
      const d = D(k), dn = D(k + 1);
      if (!(d >= prevD && d > dn)) { prevD = d; continue; }
      prevD = d;
      if (!(C > 0) || d < o.minStep * C) continue;
      let mn = Infinity, kMn = k;
      for (let q = Math.max(0, k - win); q <= k; q++) if (p[q] < mn) { mn = p[q]; kMn = q; }
      if (!(mn <= tDark)) continue;
      let mx = -Infinity, kMx = k;
      for (let q = k; q <= Math.min(nS - 1, k + win); q++) if (p[q] > mx) { mx = p[q]; kMx = q; }
      let q = k, lastHi = -1, misses = 0;
      while (q < nS && Number.isFinite(p[q])) {
        if (p[q] >= tHi) { lastHi = q; misses = 0; } else if (lastHi >= 0 && ++misses > gap) break;
        else if (lastHi < 0 && q - k > win) break;
        q++;
      }
      const run = lastHi < 0 ? 0 : (lastHi - k) * st;
      if (run < minRun) continue;
      const mid = (mn + mx) / 2;
      let off = s0[j] + k * st;
      for (let r = kMn; r < kMx; r++) if (p[r] < mid && p[r + 1] >= mid) { off = s0[j] + (r + (mid - p[r]) / (p[r + 1] - p[r])) * st; break; }
      list.push({ o: off, q: clamp01(d / C) * Math.min(1, run / runRef), run });
    }
    cands.push(list);
  }
  cands.push([]);

  // ---- 5. open-chain Viterbi, hinge (offset 0) to hinge (offset 0). State 0 = "no edge".
  const HINGE = { o: 0, q: 0 };
  const jumpPx = o.jumpRef * Ru;
  const trans = (a, b) => {
    if (!a && !b) return 0;
    if (!a || !b) return o.missCost;
    const r = (a.o - b.o) / jumpPx; return o.smoothW * r * r;
  };
  const unary = c => c ? -c.q + o.inwardBias * (c.o / Ru) + (OL ? o.drawPriorW * (c.o / drawPx) ** 2 : 0) : 0;
  let prevStates = [HINGE], prevCost = [0];
  const back = [];
  for (let j = 1; j < N - 1; j++) {
    const sts = [null, ...cands[j]], cost = new Float64Array(sts.length), bk = new Int32Array(sts.length);
    sts.forEach((s, a) => {
      let best = Infinity, bi = 0;
      prevStates.forEach((q, i) => { const v = prevCost[i] + trans(q, s); if (v < best) { best = v; bi = i; } });
      cost[a] = best + unary(s); bk[a] = bi;
    });
    back[j] = bk; prevStates = sts; prevCost = cost;
  }
  let sel = 0, bestEnd = Infinity;
  prevStates.forEach((q, i) => { const v = prevCost[i] + trans(q, HINGE); if (v < bestEnd) { bestEnd = v; sel = i; } });
  const pick = new Int32Array(N);
  for (let j = N - 2; j >= 1; j--) { pick[j] = sel; sel = back[j][sel]; }
  const rawO = new Float64Array(N).fill(NaN), chosen = new Array(N).fill(null);
  rawO[0] = 0; rawO[N - 1] = 0;
  for (let j = 1; j < N - 1; j++) if (pick[j]) { chosen[j] = cands[j][pick[j] - 1]; rawO[j] = chosen[j].o; }

  // ---- 6. cleanup
  const off = Float64Array.from(rawO);
  let rejected = 0;
  for (let j = 1; j < N - 1; j++) {
    if (!Number.isFinite(rawO[j])) continue;
    const nb = [];
    for (let k = -3; k <= 3; k++) { const v = rawO[j + k]; if (j + k >= 0 && j + k < N && Number.isFinite(v)) nb.push(v); }
    const lm = median(nb);
    if (Math.abs(rawO[j] - lm) > Math.max(0.12 * Ru, 3)) { off[j] = NaN; rejected++; }
  }
  let nClean = 0;
  for (let j = 1; j < N - 1; j++) if (Number.isFinite(off[j])) nClean++;
  const apexFound = Number.isFinite(off[jA]);
  const foundRay = Array.from(off, Number.isFinite);           // before the apex anchor is added
  if (!apexFound) off[jA] = 0;                               // no apical edge: the apex stays where tapped
  // fill gaps
  const filled = Float64Array.from(off), maxGap = o.maxGapDots * rps, ramp = o.rampRays;
  let longGapRays = 0;
  for (let a = 0; a < N - 1;) {
    let b = a + 1;
    while (!Number.isFinite(off[b])) b++;
    const g = b - a - 1;
    for (let k = 1; k <= g; k++) {
      if (g <= maxGap || o.longGap !== 'initial') filled[a + k] = off[a] + (off[b] - off[a]) * (k / (g + 1));
      else filled[a + k] = off[a] * Math.max(0, 1 - k / ramp) + off[b] * Math.max(0, 1 - (g + 1 - k) / ramp);
    }
    if (g > maxGap) longGapRays += g;
    a = b;
  }
  // smooth (ends pinned), clamp to the search band and the apex tolerance
  let sm = filled;
  for (let pass = 0; pass < 2; pass++) {
    const nx = Float64Array.from(sm);
    for (let j = 1; j < N - 1; j++) nx[j] = (sm[j - 1] + 2 * sm[j] + sm[j + 1]) / 4;
    sm = nx;
  }
  for (let j = 1; j < N - 1; j++) sm[j] = Math.max(-bandIn[j], Math.min(bandOut[j], sm[j]));
  sm[jA] = Math.max(-apexPx, Math.min(apexPx, sm[jA]));
  sm[0] = 0; sm[N - 1] = 0;

  const dense = P.map((p, j) => ({ x: p.x + nr[j].x * sm[j], y: p.y + nr[j].y * sm[j] }));
  const points = [];
  for (let k = 0; k < n; k++) points.push(clampP(dense[k * rps]));
  points[0] = clampP(A); points[n - 1] = clampP(B);
  // a dot counts as "found" if its ray or a direct neighbour ray had a real edge (hinges always)
  const found = points.map((_, k) => k === 0 || k === n - 1 || [-1, 0, 1].some(d => foundRay[k * rps + d]));

  // ---- confidence and gate
  const Nint = N - 2;
  const fracClean = nClean / Nint;
  const qs = chosen.filter(Boolean).map(c => c.q);
  const strength = qs.length ? median(qs) : 0;
  const resid = [];
  for (let j = 1; j < N - 1; j++) if (Number.isFinite(off[j]) && Number.isFinite(rawO[j])) resid.push(Math.abs(rawO[j] - sm[j]));
  const roughness = resid.length ? median(resid) / Math.max(Ru, 1) : 1;
  const smoothness = clamp01(1 - roughness / 0.08);
  const areaRatio = polyArea(dense) / Math.max(1, polyArea(P));
  let confidence = clamp01(0.5 * fracClean + 0.25 * strength + 0.25 * smoothness);
  const contrastOk = C >= 25, areaOk = areaRatio > 0.6 && areaRatio < 2.6;
  if (!contrastOk || !areaOk) confidence = Math.min(confidence, 0.3);
  // red  : contrast < 25 grey levels, area ratio outside 0.6..2.6, < 35% clean rays, or confidence < 0.45
  // green: >= 70% clean rays, confidence >= 0.7, the apex edge was found and no gap longer than maxGapDots
  // amber: everything else
  let gate = 'amber';
  if (!contrastOk || !areaOk || fracClean < 0.35 || confidence < 0.45) gate = 'red';
  else if (fracClean >= 0.7 && confidence >= 0.7 && apexFound && longGapRays === 0) gate = 'green';

  const debug = { blood, bright, contrast: C, fracClean, strength, smoothness, areaRatio, apexFound, rejected,
    longGapRays, nRays: N, rawOffsets: Array.from(rawO), dense, ms: now() - t0 };
  if (gate === 'red') return { points: initial, confidence, gate, found: initial.map(() => false), offsets: Array.from(sm), initial, debug: { why: 'low confidence', ...debug } };
  return { points, confidence, gate, found, offsets: Array.from(sm), initial, debug };
}
