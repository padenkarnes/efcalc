// snap.js: "T1 tap-and-snap" for TG mid short-axis (no AI).
// The user taps the middle of the LV cavity; this returns ~16 points on the endocardial border
// as a closed loop, in the same {x, y} image-pixel form as the app's TG trace points.
// Pure functions, no DOM. Input frame format matches the app: Uint8Array gray, row-major, w x h.
//
// Method (per call), v2 (hardened on hard_synth.js; v1 = commit 49c658b):
//  1. Gaussian-smooth a crop around the seed (sigma ~1.5 px).
//  2. Cast N rays (default 48) from the seed; sample each at 0.5 px steps.
//  3. On each ray list candidate endocardial edges: dark->bright steps with dark (blood) just
//     inside and tissue sustained outward. "Tissue" is judged against the edge's own local step,
//     so a dim septum/lateral wall still counts next to a bright pericardium.
//     Score = step strength (saturating at 0.3 x contrast) x sustained-run factor.
//  4. Pick one candidate (or "no edge") per ray with a circular dynamic program (Viterbi) that
//     rewards edges, penalises radius jumps between neighbouring rays and prefers inner edges.
//     "No edge" states remember the last radius, so the loop can't step out to the pericardium or
//     the RV free wall across a dropout gap for free.
//  5. Cleanup: reject radii far from the local circular median; replace rays far outside a robust
//     ellipse-like fit; fill gaps; take the convex hull (papillary muscles and trabeculae are
//     cavity, so the border bridges them); smooth. Re-centre on the loop centroid and repeat once.
//  6. Resample to nPts points evenly spaced in angle (default 16).
//
// Gate (see README): green = use as is; amber = use but check/drag; red = fall back to manual.

const DEF = {
  nRays: 48,          // rays cast from the seed
  nPts: 16,           // output points
  sigma: 1.5,         // Gaussian smoothing, px
  step: 0.5,          // ray sampling step, px
  rMinFrac: 0.03,     // min plausible radius, fraction of min(w,h)
  rMaxFrac: 0.42,     // max plausible radius, fraction of min(w,h)
  minStep: 0.2,       // min edge step, fraction of image contrast (bright - blood)
  runRefFrac: 0.025,  // bright run giving full score, fraction of min(w,h)
  minRunFrac: 0.008,  // shortest bright run that counts as tissue, fraction of min(w,h)
  smoothW: 0.5,       // DP weight for radius jumps between neighbouring rays
  jumpRef: 0.1,       // relative radius jump that costs smoothW
  missCost: 0.25,     // DP cost of switching between "edge" and "no edge"
  gapBins: 32,        // "no edge" states that remember the last radius (0 = v1 single memoryless state)
  gapW: 1,            // weight of the radius-jump cost when the loop leaves a "no edge" gap
  inwardBias: 1.0,    // preference for the inner of two candidates (v1: 0.1). Strong, because the convex hull
                      // afterwards bridges anything inner it catches (papillary muscles, trabeculae)
  iterations: 2,      // 1 = no re-centre; 2 = re-centre on the centroid once
  localThr: 1,        // 1 = tissue threshold from the local step (dim walls still count); 0 = global (v1)
  sNorm: 0.3,         // edge strength saturates at sNorm x contrast (v1: 1), so a dim wall scores like a bright one
  insideW: 0,         // weight of a "blood-dark just inside the edge" score factor (tested, did not help; 0 = off)
  segTol: 0,          // outward-plateau segment check (tested at 0.1-0.2: removed real wall on lobed shapes; 0 = off)
  shapeTol: 0.18,     // outward-leak check: rays > 18% outside a robust 2nd-order fit are replaced (0 = off)
  hull: 1,            // 1 = bridge inward dents with the convex hull (papillary muscles / trabeculae = cavity)
  refLoEs: 0.45,      // with opts.ref from the ED trace: ES rays searched from 0.45 x ED radius (FAC up to ~80%)
  refHiEs: 1.15,      // ...up to 1.15 x ED radius
  refLoEd: 0.75,      // with opts.ref from the ES trace: ED rays searched from 0.75 x ES radius
  precenter: 3,       // non-green snap: retry after this many pre-centre steps on the dark blob around the tap (0 = off)
  retryMargin: 0.05,  // ...and keep the retry at the same gate only if its confidence is this much higher
};

// Gate thresholds (override with opts.gate = { ... }). v1 was: red fracClean < 0.5, green fracClean >= 0.8,
// no hull or darkIn terms.
const GATE = {
  redClean: 0.55, redHull: 0.012, redShape: 0.35, redConf: 0.5,
  greenClean: 0.75, greenConf: 0.75, greenShape: 0.5, greenDark: 0.05, greenHull: 0.008,
};

// Separable Gaussian blur of a crop [x0,x1) x [y0,y1). Returns Float32Array crop.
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
      for (let i = -rad; i <= rad; i++) {
        const xx = Math.min(w - 1, Math.max(0, x + x0 + i));
        s += k[i + rad] * gray[row + xx];
      }
      tmp[y * cw + x] = s;
    }
  }
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    let s = 0;
    for (let i = -rad; i <= rad; i++) {
      const yy = Math.min(ch - 1, Math.max(0, y + i));
      s += k[i + rad] * tmp[yy * cw + x];
    }
    out[y * cw + x] = s;
  }
  return { img: out, cw, ch, x0, y0 };
}

function sampler(c) {
  return (x, y) => {
    const fx = x - c.x0, fy = y - c.y0;
    if (fx < 0 || fy < 0 || fx > c.cw - 1 || fy > c.ch - 1) return NaN;
    const ix = Math.min(c.cw - 2, Math.floor(fx)), iy = Math.min(c.ch - 2, Math.floor(fy));
    const ax = fx - ix, ay = fy - iy, i = iy * c.cw + ix, m = c.img;
    return (m[i] * (1 - ax) + m[i + 1] * ax) * (1 - ay) + (m[i + c.cw] * (1 - ax) + m[i + c.cw + 1] * ax) * ay;
  };
}

const median = a => { const s = Float64Array.from(a).sort(); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const pct = (a, p) => { const s = Float64Array.from(a).sort(); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))] : NaN; };
const clamp01 = v => Math.max(0, Math.min(1, v));
const wrap = (i, n) => ((i % n) + n) % n;

// Circular linear interpolation over NaN gaps. Returns null if no valid entries.
function fillCircular(r) {
  const n = r.length, valid = [];
  for (let i = 0; i < n; i++) if (Number.isFinite(r[i])) valid.push(i);
  if (!valid.length) return null;
  const out = Float64Array.from(r);
  if (valid.length === 1) return out.fill(r[valid[0]]);
  for (let j = 0; j < valid.length; j++) {
    const a = valid[j], b = valid[(j + 1) % valid.length], gap = wrap(b - a, n) || n;
    for (let k = 1; k < gap; k++) out[(a + k) % n] = r[a] + (r[b] - r[a]) * (k / gap);
  }
  return out;
}

function smoothCircular(r, passes) {
  let a = Float64Array.from(r);
  const n = a.length;
  for (let p = 0; p < passes; p++) {
    const b = new Float64Array(n);
    for (let i = 0; i < n; i++) b[i] = (a[wrap(i - 1, n)] + 2 * a[i] + a[wrap(i + 1, n)]) / 4;
    a = b;
  }
  return a;
}

// One pass: rays from (cx, cy). band = optional [lo, hi] radius limits.
function onePass(samp, cx, cy, o, band) {
  const N = o.nRays, st = o.step;
  const rLo = band ? band[0] : o.rMin, rHi = band ? band[1] : o.rMax;
  const nS = Math.ceil(o.rMax / st) + 1;
  // Profiles
  const prof = [], allS = [];
  for (let i = 0; i < N; i++) {
    const t = (i / N) * 2 * Math.PI, dx = Math.cos(t), dy = Math.sin(t);
    const p = new Float32Array(nS);
    for (let k = 0; k < nS; k++) {
      p[k] = samp(cx + dx * k * st, cy + dy * k * st);
      if (Number.isFinite(p[k]) && k * st >= o.rMin) allS.push(p[k]);
    }
    prof.push(p);
  }
  // Intensity levels: blood from a small disc at the seed, bright from the upper tail of the rays.
  const disc = [], rd = Math.max(3, Math.round(0.02 * o.minDim));
  for (let y = -rd; y <= rd; y++) for (let x = -rd; x <= rd; x++) if (x * x + y * y <= rd * rd) {
    const v = samp(cx + x, cy + y); if (Number.isFinite(v)) disc.push(v);
  }
  const blood = Math.min(median(disc), pct(allS, 0.1));
  const bright = pct(allS, 0.92);
  const C = bright - blood;
  const tHi = blood + 0.5 * C, tDark = blood + 0.4 * C;
  const hs = Math.round(2 / st);                         // derivative half-span: 2 px
  const win = Math.round(5 / st);                        // sub-pixel / dark-inside window: 5 px
  const runRef = o.runRef, minRun = o.minRun, gap = Math.round(1.5 / st);
  const inNear = Math.round(3 / st), inFar = Math.round(Math.max(8, 0.04 * o.minDim) / st);

  // Candidates per ray
  const cands = [];
  for (let i = 0; i < N; i++) {
    const p = prof[i], list = [];
    const kLo = Math.max(hs + 1, Math.ceil(rLo / st)), kHi = Math.min(nS - hs - 2, Math.floor(rHi / st));
    let prevD = -Infinity;
    const D = k => p[k + hs] - p[k - hs];
    for (let k = kLo; k <= kHi; k++) {
      const d = D(k), dn = D(k + 1);
      if (!(d >= prevD && d > dn)) { prevD = d; continue; }   // local max of the derivative
      prevD = d;
      if (!(C > 0) || d < o.minStep * C) continue;
      // dark (blood-like) just inside
      let mn = Infinity, kMn = k;
      for (let j = Math.max(0, k - win); j <= k; j++) if (p[j] < mn) { mn = p[j]; kMn = j; }
      if (!(mn <= tDark)) continue;
      // bright sustained outward
      let mx = -Infinity, kMx = k;
      for (let j = k; j <= Math.min(nS - 1, k + win); j++) if (p[j] > mx) { mx = p[j]; kMx = j; }
      // Tissue threshold: v1 used a global level (blood + 50% contrast), which a bright pericardium pushes
      // above a dim septum/lateral wall. localThr uses halfway between this edge's own dark and bright.
      const thr = o.localThr ? Math.min(tHi, (mn + mx) / 2) : tHi;
      if (o.localThr && mx - mn < o.minStep * C) continue;
      let j = k, lastHi = -1, misses = 0;
      while (j < nS && Number.isFinite(p[j])) {
        if (p[j] >= thr) { lastHi = j; misses = 0; } else if (lastHi >= 0 && ++misses > gap) break;
        else if (lastHi < 0 && j - k > win) break;
        j++;
      }
      const run = lastHi < 0 ? 0 : (lastHi - k) * st;
      if (run < minRun) continue;
      // sub-pixel: 50% crossing between local min (inside) and local max (outside)
      const mid = (mn + mx) / 2;
      let r = k * st;
      for (let q = kMn; q < kMx; q++) if (p[q] < mid && p[q + 1] >= mid) { r = (q + (mid - p[q]) / (p[q + 1] - p[q])) * st; break; }
      // Inside darkness: median of the profile 3..14 px inside the edge should be blood-like. A far edge
      // reached through a dropped-out wall (pericardium, RV free wall) has dim tissue there instead.
      let inF = 1;
      if (o.insideW > 0) {
        const a0 = Math.max(0, k - inFar), a1 = Math.max(0, k - inNear);
        if (a1 > a0) {
          const seg = []; for (let q = a0; q <= a1; q++) seg.push(p[q]);
          inF = 1 - o.insideW * (1 - clamp01(1 - (median(seg) - blood) / (0.35 * C)));
        }
      }
      const s = clamp01(d / (o.sNorm * C)) * Math.min(1, run / runRef) * inF;
      list.push({ r, s, run, d, inF, mn, mx });
    }
    cands.push(list);
  }

  // Circular Viterbi over 3 laps, keep the middle lap.
  // "No edge" states: v1 had one, which forgot the radius, so the loop could step out to a far edge
  // (pericardium, RV free wall) across a dropout gap for free. With gapBins > 0 there is one "no edge" state
  // per radius bin, remembering the last edge radius, and leaving the gap pays the jump from that radius.
  const L = 3 * N, cost = [], back = [];
  const nB = Math.max(0, o.gapBins | 0);
  const lr0 = Math.log(Math.max(1, o.rMin * 0.5)), lr1 = Math.log(o.rMax * 1.6);
  const binOf = r => nB ? Math.max(0, Math.min(nB - 1, Math.round((Math.log(Math.max(r, 1)) - lr0) / (lr1 - lr0) * (nB - 1)))) : 0;
  const gaps = nB ? Array.from({ length: nB }, (_, b) => ({ gap: true, b, r: Math.exp(lr0 + (lr1 - lr0) * b / (nB - 1)) })) : [{ gap: true, b: 0, r: NaN }];
  const G = gaps.length;
  const unary = (c) => c.gap ? 0 : -c.s + o.inwardBias * (c.r / o.rMax);
  const jumpC = (ra, rb) => { const rel = Math.abs(ra - rb) / Math.max(ra, rb, 1) / o.jumpRef; return o.smoothW * rel * rel; };
  const trans = (a, b) => {
    if (a.gap && b.gap) return a.b === b.b ? 0 : Infinity;
    if (b.gap) return (!nB || binOf(a.r) === b.b) ? o.missCost : Infinity;
    if (a.gap) return o.missCost + (nB ? o.gapW * jumpC(a.r, b.r) : 0);
    return jumpC(a.r, b.r);
  };
  for (let t = 0; t < L; t++) {
    const st_ = [...gaps, ...cands[t % N]], c = new Float64Array(st_.length), bk = new Int32Array(st_.length);
    if (t === 0) st_.forEach((s, j) => { c[j] = unary(s); });
    else {
      const prev = [...gaps, ...cands[(t - 1) % N]], pc = cost[t - 1];
      st_.forEach((s, j) => {
        let best = Infinity, bi = 0;
        if (s.gap) {                                       // from the same gap bin, or from a candidate in that bin
          if (pc[j] < best) { best = pc[j]; bi = j; }
          for (let i = G; i < prev.length; i++) { const v = pc[i] + trans(prev[i], s); if (v < best) { best = v; bi = i; } }
        } else prev.forEach((q, i) => { const v = pc[i] + trans(q, s); if (v < best) { best = v; bi = i; } });
        c[j] = best + unary(s); bk[j] = bi;
      });
    }
    cost.push(c); back.push(bk);
  }
  let j = 0, best = Infinity;
  cost[L - 1].forEach((v, i) => { if (v < best) { best = v; j = i; } });
  const pick = new Array(L);
  for (let t = L - 1; t >= 0; t--) { pick[t] = j; j = back[t][j]; }
  const chosen = [], rawR = new Float64Array(N).fill(NaN);
  for (let i = 0; i < N; i++) {
    const s = pick[N + i], c = s >= G ? cands[i][s - G] : null;
    chosen.push(c);
    if (c) rawR[i] = c.r;
  }

  // Cleanup: local circular median outlier rejection, then fill + smooth.
  const valid = rawR.filter(Number.isFinite);
  const gMed = median(valid);
  const r = Float64Array.from(rawR);
  let rejected = 0;
  for (let i = 0; i < N; i++) {
    if (!Number.isFinite(rawR[i])) continue;
    const nb = [];
    for (let k = -3; k <= 3; k++) { const v = rawR[wrap(i + k, N)]; if (Number.isFinite(v)) nb.push(v); }
    const lm = median(nb);
    if (Math.abs(rawR[i] - lm) > Math.max(0.15 * lm, 3) || rawR[i] < 0.5 * gMed || rawR[i] > 1.8 * gMed) { r[i] = NaN; rejected++; }
  }
  // Outward-leak check: a dropped-out septum or lateral wall lets the loop follow the RV free wall or the
  // pericardium. Fit a smooth 2nd-order polar curve (ellipse-like) with weights that ignore outward
  // outliers; rays more than shapeTol outside it take the candidate nearest the fit, or become gaps.
  let leakRays = 0, leakExcess = 0;
  if (o.segTol > 0) {
    // Segment check first: the DP can step out to a far edge through a short "no edge" gap without paying
    // the radius-jump cost, which gives an outward plateau (lateral dropout -> pericardium / background,
    // septal dropout -> RV free wall). Compare each shorter segment with the wall on either side of it.
    const s = rejectOutwardSegments(r, cands, o.segTol);
    leakRays += s.n; leakExcess = Math.max(leakExcess, s.excess);
  }
  if (o.shapeTol > 0) {
    // Fit to the hull-bridged loop so papillary dents don't drag the fit inward.
    const f0 = fillCircular(r), src = f0 ? (o.hull ? hullRadii(f0) : f0).map((v, i) => Number.isFinite(r[i]) ? v : NaN) : r;
    const fit = robustFit2(src, o.shapeTol);
    if (fit) for (let i = 0; i < N; i++) {
      if (!Number.isFinite(r[i]) || r[i] <= fit[i] * (1 + o.shapeTol)) continue;
      leakRays++; leakExcess = Math.max(leakExcess, r[i] / fit[i] - 1);
      let alt = NaN, bd = o.shapeTol * fit[i];
      for (const c of cands[i]) { const dd = Math.abs(c.r - fit[i]); if (dd <= bd) { bd = dd; alt = c.r; } }
      r[i] = alt;
    }
  }
  let filled = fillCircular(r), hullGain = 0;
  if (filled && o.hull) {
    // Guideline: papillary muscles and trabeculae are cavity, so the border runs outside them.
    // A fused papillary muscle or a trabecular tip shows up as an inward dent; the convex hull bridges it.
    const hr = hullRadii(filled);
    let s0 = 0, s1 = 0;
    for (let i = 0; i < N; i++) { s0 += filled[i]; s1 += hr[i]; }
    hullGain = s1 / Math.max(s0, 1e-9) - 1;
    filled = hr;
  }
  const radii = filled ? smoothCircular(filled, 2) : null;
  const nClean = r.filter(Number.isFinite).length;
  return { radii, rawR, chosen, cands, nClean, rejected, blood, bright, C, hullGain, leakRays, leakExcess };
}

// Split the ray radii into continuous segments (broken by gaps or by >jump relative steps). Shorter segments
// that sit more than tol outside the line joining the wall on either side are replaced by the candidate
// nearest that line, or by a gap. Segments more than tol inside it (papillary muscles) are kept but are not
// used as the "wall on either side" for others. Modifies r in place.
function rejectOutwardSegments(r, cands, tol, jump = 0.12) {
  const N = r.length, segs = [];
  let start = -1;
  for (let i = 0; i < N; i++) if (!Number.isFinite(r[i]) || (Number.isFinite(r[wrap(i - 1, N)]) && Math.abs(r[i] - r[wrap(i - 1, N)]) > jump * Math.min(r[i], r[wrap(i - 1, N)]))) { start = i; break; }
  if (start < 0) return { n: 0, excess: 0 };                // one continuous loop
  let cur = null;
  for (let k = 0; k < N; k++) {
    const i = wrap(start + k, N), v = r[i];
    if (!Number.isFinite(v)) { cur = null; continue; }
    const pv = r[wrap(i - 1, N)];
    if (!cur || !Number.isFinite(pv) || Math.abs(v - pv) > jump * Math.min(v, pv)) { cur = []; segs.push(cur); }
    cur.push(i);
  }
  if (segs.length < 2) return { n: 0, excess: 0 };
  const order = segs.map((s, k) => k).sort((a, b) => segs[a].length - segs[b].length);
  const flank = new Uint8Array(N); segs.forEach(s => s.forEach(i => { flank[i] = 1; }));
  let n = 0, excess = 0;
  for (const k of order.slice(0, -1)) {                     // never the longest segment
    const s = segs[k];
    s.forEach(i => { flank[i] = 0; });
    let a = wrap(s[0] - 1, N), da = 1; while (!flank[a] && da < N) { a = wrap(a - 1, N); da++; }
    let b = wrap(s[s.length - 1] + 1, N), db = 1; while (!flank[b] && db < N) { b = wrap(b + 1, N); db++; }
    if (!flank[a] || !flank[b]) { s.forEach(i => { flank[i] = 1; }); continue; }
    const span = da + (s.length - 1) + db, ratios = [], ref = [];
    s.forEach((i, j) => { const f = (da + j) / span, e = r[a] * (1 - f) + r[b] * f; ref.push(e); ratios.push(r[i] / e); });
    const m = median(ratios);
    if (m > 1 + tol) {
      excess = Math.max(excess, m - 1);
      s.forEach((i, j) => {
        let alt = NaN, bd = tol * ref[j];
        for (const c of cands[i]) { const dd = Math.abs(c.r - ref[j]); if (dd <= bd) { bd = dd; alt = c.r; } }
        r[i] = alt; n++;
      });
    } else if (m >= 1 - tol) s.forEach(i => { flank[i] = 1; });   // a wall piece: usable as a flank
  }
  return { n, excess };
}

// Weighted least-squares fit r(t) ~ a0 + a1 cos t + b1 sin t + a2 cos 2t + b2 sin 2t over the finite entries,
// re-weighted so that points more than tol above the fit hardly count (asymmetric: leaks are outward).
function robustFit2(r, tol) {
  const N = r.length, idx = [];
  for (let i = 0; i < N; i++) if (Number.isFinite(r[i])) idx.push(i);
  if (idx.length < 8) return null;
  const B = i => { const t = (i / N) * 2 * Math.PI; return [1, Math.cos(t), Math.sin(t), Math.cos(2 * t), Math.sin(2 * t)]; };
  const w = new Float64Array(N).fill(1);
  let coef = null, fit = null;
  for (let it = 0; it < 6; it++) {
    const A = Array.from({ length: 5 }, () => new Float64Array(6));
    for (const i of idx) {
      const b = B(i);
      for (let p = 0; p < 5; p++) { for (let q = 0; q < 5; q++) A[p][q] += w[i] * b[p] * b[q]; A[p][5] += w[i] * b[p] * r[i]; }
    }
    for (let p = 0; p < 5; p++) A[p][p] += 1e-6;
    coef = solve5(A); if (!coef) return fit;
    fit = new Float64Array(N);
    for (let i = 0; i < N; i++) { const b = B(i); let s = 0; for (let p = 0; p < 5; p++) s += coef[p] * b[p]; fit[i] = Math.max(1, s); }
    for (const i of idx) { const e = r[i] / fit[i] - 1; w[i] = e > tol ? 0.02 : e < -tol ? 0.3 : 1; }
  }
  return fit;
}
function solve5(A) {
  const n = 5;
  for (let c = 0; c < n; c++) {
    let p = c; for (let k = c + 1; k < n; k++) if (Math.abs(A[k][c]) > Math.abs(A[p][c])) p = k;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]];
    for (let k = 0; k < n; k++) if (k !== c) { const f = A[k][c] / A[c][c]; for (let q = c; q <= n; q++) A[k][q] -= f * A[c][q]; }
  }
  return Array.from({ length: n }, (_, c) => A[c][n] / A[c][c]);
}

// Convex hull of a polar loop (radii at evenly spaced angles around the origin), returned as radii on the same rays.
function hullRadii(radii) {
  const N = radii.length, P = [];
  for (let i = 0; i < N; i++) { const t = (i / N) * 2 * Math.PI; P.push([radii[i] * Math.cos(t), radii[i] * Math.sin(t)]); }
  const S = P.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const p of S) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = S.length - 1; i >= 0; i--) { const p = S[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  const H = lo.slice(0, -1).concat(up.slice(0, -1));
  const out = Float64Array.from(radii);
  for (let i = 0; i < N; i++) {
    const t = (i / N) * 2 * Math.PI, ux = Math.cos(t), uy = Math.sin(t);
    let best = Infinity;
    for (let k = 0; k < H.length; k++) {
      const a = H[k], b = H[(k + 1) % H.length], ex = b[0] - a[0], ey = b[1] - a[1];
      const den = ux * ey - uy * ex;
      if (Math.abs(den) < 1e-12) continue;
      const s = (a[0] * ey - a[1] * ex) / den, lam = (a[0] * uy - a[1] * ux) / den;
      if (s > 0 && lam >= -1e-9 && lam <= 1 + 1e-9 && s < best) best = s;
    }
    if (Number.isFinite(best)) out[i] = Math.max(radii[i], best);
  }
  return out;
}

// Centre of the dark blob around (cx, cy): on each ray, the first point from 1 px out where the profile rises
// above halfway between the blood (small disc at the seed) and the bright level and stays there for minRun.
// Rays that run far past the median hit (dropout) are ignored. Returns the centroid of that loop, or null.
function blobCenter(samp, cx, cy, o) {
  const N = o.nRays, st = o.step, nS = Math.ceil(o.rMax / st) + 1, disc = [], all = [], prof = [];
  for (let y = -3; y <= 3; y++) for (let x = -3; x <= 3; x++) if (x * x + y * y <= 9) { const v = samp(cx + x, cy + y); if (Number.isFinite(v)) disc.push(v); }
  for (let i = 0; i < N; i++) {
    const t = (i / N) * 2 * Math.PI, dx = Math.cos(t), dy = Math.sin(t), p = new Float32Array(nS);
    for (let k = 0; k < nS; k++) { p[k] = samp(cx + dx * k * st, cy + dy * k * st); if (Number.isFinite(p[k])) all.push(p[k]); }
    prof.push(p);
  }
  if (disc.length < 5 || all.length < N) return null;
  const blood = median(disc), bright = pct(all, 0.92), C = bright - blood;
  if (!(C >= 25)) return null;
  const thr = blood + 0.5 * C, need = Math.max(2, Math.round(o.minRun / st));
  const hit = new Float64Array(N).fill(NaN);
  for (let i = 0; i < N; i++) {
    const p = prof[i];
    for (let k = Math.round(1 / st), run = 0; k < nS && Number.isFinite(p[k]); k++) {
      run = p[k] >= thr ? run + 1 : 0;
      if (run >= need) { hit[i] = (k - need + 1) * st; break; }
    }
  }
  const ok = hit.filter(Number.isFinite);
  if (ok.length < 0.6 * N) return null;
  const med = median(ok);
  if (!(med >= 2)) return null;                                      // seed sits in tissue / bright speckle
  for (let i = 0; i < N; i++) if (hit[i] > 2.5 * med) hit[i] = NaN;   // ran out through a dropout
  const f = fillCircular(hit);
  const c = f ? polyCentroid(ringPoints(cx, cy, f, N)) : null;
  if (!c) return null;
  // longest run of consecutive rays whose wall is closer than rMin (the near wall the edge passes can't see)
  let near = 0, runN = 0;
  for (let i = 0; i < 2 * N; i++) { if (hit[i % N] < o.rMin) { runN++; near = Math.max(near, Math.min(runN, N)); } else runN = 0; }
  return { x: c.x, y: c.y, med, near, frac: ok.length / N, shift: Math.hypot(c.x - cx, c.y - cy) / med };
}

function ringPoints(cx, cy, radii, n) {
  const N = radii.length, pts = [];
  for (let k = 0; k < n; k++) {
    const t = (k / n) * 2 * Math.PI, f = (k / n) * N, i = Math.floor(f), a = f - i;
    const r = radii[i % N] * (1 - a) + radii[(i + 1) % N] * a;
    pts.push({ x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) });
  }
  return pts;
}

function polyCentroid(pts) {
  let A = 0, x = 0, y = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n], c = a.x * b.y - b.x * a.y;
    A += c; x += (a.x + b.x) * c; y += (a.y + b.y) * c;
  }
  return Math.abs(A) < 1e-9 ? null : { x: x / (3 * A), y: y / (3 * A) };
}

/**
 * snapShortAxis(gray, w, h, seed, opts)
 * gray: Uint8Array (w*h, row-major, 0..255), seed: {x, y} in image pixels (tap in the LV cavity).
 * Returns { points, confidence, gate, radii, center, debug }.
 */
export function snapShortAxis(gray, w, h, seed, opts = {}) {
  const t0 = (typeof performance !== 'undefined' ? performance : Date).now();
  const o = { ...DEF, ...opts };
  o.minDim = Math.min(w, h);
  o.rMin = opts.rMin ?? o.rMinFrac * o.minDim;
  o.rMax = opts.rMax ?? o.rMaxFrac * o.minDim;
  o.runRef = opts.runRef ?? Math.max(4, o.runRefFrac * o.minDim);
  o.minRun = opts.minRun ?? Math.max(2, o.minRunFrac * o.minDim);
  const fail = (why, extra = {}) => ({ points: [], confidence: 0, gate: 'red', radii: null, center: seed, debug: { why, ...extra } });
  if (!gray || gray.length < w * h || !seed || !Number.isFinite(seed.x) || !Number.isFinite(seed.y)) return fail('bad input');
  if (seed.x < 0 || seed.y < 0 || seed.x > w - 1 || seed.y > h - 1) return fail('seed outside image');

  // Blur once, on a crop big enough for all passes (seed may move by up to rMax/2 on pre-centre and re-centre).
  const m = o.rMax * (o.precenter ? 2 : 1.5) + 6;
  const x0 = Math.max(0, Math.floor(seed.x - m)), y0 = Math.max(0, Math.floor(seed.y - m));
  const x1 = Math.min(w, Math.ceil(seed.x + m) + 1), y1 = Math.min(h, Math.ceil(seed.y + m) + 1);
  const samp = sampler(blurCrop(gray, w, h, x0, y0, x1, y1, o.sigma));

  // Size prior from the other phase of the same view (opts.ref = { radius, phase }: radius = equivalent radius
  // sqrt(area/pi) of the user's trace at the other phase, phase = 'ed' | 'es' of THAT trace). At ES the cavity
  // is small and the papillary muscles fill much of it, so in normal-function hearts the loop could collapse onto
  // the papillary muscles or speckle around the tap. The ES loop can't be smaller than ~0.45 x the ED radius
  // (FAC ~80%) or larger than the ED one; the ED loop can't be much smaller than the ES one.
  const ref = opts.ref && opts.ref.radius > 0 ? opts.ref : null;
  let prior = null;
  if (ref) {
    const R = ref.radius;
    prior = ref.phase === 'es' ? [Math.max(o.rMin, o.refLoEd * R), o.rMax]
      : [Math.max(o.rMin, o.refLoEs * R), Math.min(o.rMax, o.refHiEs * R)];
    if (!(prior[1] > prior[0] * 1.2)) prior = null;
  }

  // Retry from a pre-centred seed when the snap from the tap isn't green: a tap close to the wall puts the near
  // wall inside rMin, so the rays there miss it and run on into the outer tissue. The same finger error is a larger
  // share of the small ES cavity, so this hit ES more than ED. Keep the retry only if its gate is better, or the
  // same gate with clearly higher confidence (pre-centring on every snap hurt grey-blood frames with large
  // papillary muscles, where the dark-blob centre is unreliable).
  const r1 = attempt(samp, seed, o, prior, 0, opts, fail);
  let out = r1;
  if (o.precenter > 0 && r1.gate !== 'green') {
    const r2 = attempt(samp, seed, o, prior, o.precenter, opts, fail);
    const rank = { green: 0, amber: 1, red: 2 };
    const moved = r2.debug.centers && r2.debug.centers.some(c => c.pre);
    if (moved && (rank[r2.gate] < rank[r1.gate] || (r2.gate === r1.gate && r2.confidence > r1.confidence + o.retryMargin))) out = r2;
    out.debug.retried = true; out.debug.retryUsed = out === r2;
  }
  out.debug.ms = (typeof performance !== 'undefined' ? performance : Date).now() - t0;
  return out;
}

function attempt(samp, seed, o, prior, precenter, opts, fail) {
  const inter = (a, b) => !a ? b : !b ? a : [Math.max(a[0], b[0]), Math.min(a[1], b[1])];
  let cx = seed.x, cy = seed.y, res = null, band = prior;
  const centers = [{ x: cx, y: cy }];
  for (let it = 0; it < precenter; it++) {
    const c = blobCenter(samp, cx, cy, o);
    if (!c) break;
    const d = Math.hypot(c.x - seed.x, c.y - seed.y), cap = 0.5 * o.rMax;
    const nx = d > cap ? seed.x + (c.x - seed.x) * cap / d : c.x, ny = d > cap ? seed.y + (c.y - seed.y) * cap / d : c.y;
    if (Math.hypot(nx - cx, ny - cy) < 1) break;
    cx = nx; cy = ny; centers.push({ x: cx, y: cy, pre: true, med: c.med, near: c.near, frac: c.frac, shift: c.shift });
  }
  for (let it = 0; it < Math.max(1, o.iterations); it++) {
    res = onePass(samp, cx, cy, o, band);
    if (!res.radii || it === o.iterations - 1) break;
    const c = polyCentroid(ringPoints(cx, cy, res.radii, o.nRays));
    if (!c || Math.hypot(c.x - cx, c.y - cy) < 1) break;
    const lo = Math.min(...res.radii), hi = Math.max(...res.radii);
    cx = c.x; cy = c.y; centers.push({ x: cx, y: cy });
    band = inter([Math.max(o.rMin, 0.6 * lo), Math.min(o.rMax, 1.5 * hi)], prior);
  }
  const dbg = { blood: res.blood, bright: res.bright, contrast: res.C, rawRadii: Array.from(res.rawR),
    nClean: res.nClean, rejected: res.rejected, hullGain: res.hullGain, leakRays: res.leakRays, leakExcess: res.leakExcess, centers };
  if (!res.radii) return fail('no edges found', dbg);

  // Confidence
  const N = o.nRays, radii = res.radii;
  const fracClean = res.nClean / N;
  const strengths = res.chosen.filter(Boolean).map(c => c.s);
  const strength = strengths.length ? median(strengths) : 0;
  const rMean = radii.reduce((a, b) => a + b, 0) / N;
  const resid = [];
  for (let i = 0; i < N; i++) if (Number.isFinite(res.rawR[i])) resid.push(Math.abs(res.rawR[i] - radii[i]));
  const roughness = resid.length ? median(resid) / Math.max(rMean, 1) : 1;
  const smoothness = clamp01(1 - roughness / 0.08);
  const shapeOk = Math.min(...radii) / Math.max(...radii);   // 1 = circle
  let confidence = clamp01(0.5 * fracClean + 0.25 * strength + 0.25 * smoothness);
  const contrastOk = res.C >= 25;
  const sizeOk = rMean >= o.rMin * 1.2 && rMean <= o.rMax * 0.95;
  if (!contrastOk || !sizeOk) confidence = Math.min(confidence, 0.3);
  const ch = res.chosen.filter(Boolean);
  const edgeC = ch.length ? median(ch.map(c => c.d / res.C)) : 0;                 // unsaturated edge step / contrast
  const darkIn = ch.length ? median(ch.map(c => (c.mn - res.blood) / res.C)) : 1;  // how far above blood the inside is
  const tissueOut = ch.length ? median(ch.map(c => (c.mx - res.blood) / res.C)) : 0;
  // Gate rules (documented in README; calibrated on 256 hard synthetic cases, checked on 256 held-out ones):
  //  red   : contrast < 25 grey levels, implausible size, fracClean < 0.55, hullGain > 0.012, shapeOk < 0.35,
  //          or confidence < 0.5
  //  green : fracClean >= 0.75, confidence >= 0.75, shapeOk >= 0.5, darkIn <= 0.05 and hullGain <= 0.008
  //  amber : everything else
  const g = { ...GATE, ...(opts.gate || {}) };
  let gate = 'amber';
  if (!contrastOk || !sizeOk || fracClean < g.redClean || res.hullGain > g.redHull || shapeOk < g.redShape || confidence < g.redConf) gate = 'red';
  else if (fracClean >= g.greenClean && confidence >= g.greenConf && shapeOk >= g.greenShape && darkIn <= g.greenDark && res.hullGain <= g.greenHull) gate = 'green';

  Object.assign(dbg, { fracClean, strength, smoothness, shapeOk, rMean, edgeC, darkIn, tissueOut });
  return { points: ringPoints(cx, cy, radii, o.nPts), confidence, gate, radii: Array.from(radii), center: { x: cx, y: cy }, debug: dbg };
}

// Internals shared with drawSnap.js (snap a freehand drawing onto the border).
export { blurCrop, sampler, median, pct, fillCircular, smoothCircular, hullRadii, polyCentroid };
