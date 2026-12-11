// snap.js: "T1 tap-and-snap" for TG mid short-axis (no AI).
// The user taps the middle of the LV cavity; this returns ~16 points on the endocardial border
// as a closed loop, in the same {x, y} image-pixel form as the app's TG trace points.
// Pure functions, no DOM. Input frame format matches the app: Uint8Array gray, row-major, w x h.
//
// Method (per call):
//  1. Gaussian-smooth a crop around the seed (sigma ~1.5 px).
//  2. Cast N rays (default 48) from the seed; sample each at 0.5 px steps.
//  3. On each ray list candidate endocardial edges: dark->bright steps with dark (blood) just
//     inside and bright tissue sustained outward. Score = step strength x sustained-run factor.
//  4. Pick one candidate (or "no edge") per ray with a circular dynamic program (Viterbi) that
//     rewards strong edges and penalises radius jumps between neighbouring rays. This is what
//     keeps free papillary muscles / trabeculae INSIDE the loop: a blob only hits a few rays,
//     and jumping in to it and back out costs more than following the continuous wall.
//  5. Cleanup: reject radii far from the local circular median, fill gaps by circular
//     interpolation, smooth. Re-centre on the loop centroid and repeat once.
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
  inwardBias: 0.1,    // small preference for the inner of two similar candidates
  iterations: 2,      // 1 = no re-centre; 2 = re-centre on the centroid once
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
      let j = k, lastHi = -1, misses = 0;
      while (j < nS && Number.isFinite(p[j])) {
        if (p[j] >= tHi) { lastHi = j; misses = 0; } else if (lastHi >= 0 && ++misses > gap) break;
        else if (lastHi < 0 && j - k > win) break;
        j++;
      }
      const run = lastHi < 0 ? 0 : (lastHi - k) * st;
      if (run < minRun) continue;
      // sub-pixel: 50% crossing between local min (inside) and local max (outside)
      const mid = (mn + mx) / 2;
      let r = k * st;
      for (let q = kMn; q < kMx; q++) if (p[q] < mid && p[q + 1] >= mid) { r = (q + (mid - p[q]) / (p[q + 1] - p[q])) * st; break; }
      const s = clamp01(d / C) * Math.min(1, run / runRef);
      list.push({ r, s, run, d });
    }
    cands.push(list);
  }

  // Circular Viterbi over 3 laps, keep the middle lap. State 0 = "no edge".
  const L = 3 * N, cost = [], back = [];
  const unary = (c) => c ? -c.s + o.inwardBias * (c.r / o.rMax) : 0;
  const trans = (a, b) => {
    if (!a && !b) return 0;
    if (!a || !b) return o.missCost;
    const rel = Math.abs(a.r - b.r) / Math.max(a.r, b.r, 1) / o.jumpRef;
    return o.smoothW * rel * rel;
  };
  for (let t = 0; t < L; t++) {
    const st_ = [null, ...cands[t % N]], c = new Float64Array(st_.length), bk = new Int32Array(st_.length);
    if (t === 0) st_.forEach((s, j) => { c[j] = unary(s); });
    else {
      const prev = [null, ...cands[(t - 1) % N]], pc = cost[t - 1];
      st_.forEach((s, j) => {
        let best = Infinity, bi = 0;
        prev.forEach((q, i) => { const v = pc[i] + trans(q, s); if (v < best) { best = v; bi = i; } });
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
    const s = pick[N + i], c = s ? cands[i][s - 1] : null;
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
  const filled = fillCircular(r);
  const radii = filled ? smoothCircular(filled, 2) : null;
  const nClean = r.filter(Number.isFinite).length;
  return { radii, rawR, chosen, cands, nClean, rejected, blood, bright, C };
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

  // Blur once, on a crop big enough for both passes (seed may move by up to rMax/2 on re-centre).
  const m = o.rMax * 1.5 + 6;
  const x0 = Math.max(0, Math.floor(seed.x - m)), y0 = Math.max(0, Math.floor(seed.y - m));
  const x1 = Math.min(w, Math.ceil(seed.x + m) + 1), y1 = Math.min(h, Math.ceil(seed.y + m) + 1);
  const samp = sampler(blurCrop(gray, w, h, x0, y0, x1, y1, o.sigma));

  let cx = seed.x, cy = seed.y, res = null, band = null;
  const centers = [{ x: cx, y: cy }];
  for (let it = 0; it < Math.max(1, o.iterations); it++) {
    res = onePass(samp, cx, cy, o, band);
    if (!res.radii || it === o.iterations - 1) break;
    const c = polyCentroid(ringPoints(cx, cy, res.radii, o.nRays));
    if (!c || Math.hypot(c.x - cx, c.y - cy) < 1) break;
    const lo = Math.min(...res.radii), hi = Math.max(...res.radii);
    cx = c.x; cy = c.y; centers.push({ x: cx, y: cy });
    band = [Math.max(o.rMin, 0.6 * lo), Math.min(o.rMax, 1.5 * hi)];
  }
  const ms = (typeof performance !== 'undefined' ? performance : Date).now() - t0;
  const dbg = { blood: res.blood, bright: res.bright, contrast: res.C, rawRadii: Array.from(res.rawR),
    nClean: res.nClean, rejected: res.rejected, centers, ms };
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
  // Gate rules (documented in README):
  //  red   : contrast < 25 grey levels, implausible size, < 50% clean rays, shape ratio < 0.35, or confidence < 0.5
  //  green : >= 80% clean rays, confidence >= 0.75, shape ratio >= 0.5
  //  amber : everything else
  let gate = 'amber';
  if (!contrastOk || !sizeOk || fracClean < 0.5 || shapeOk < 0.35 || confidence < 0.5) gate = 'red';
  else if (fracClean >= 0.8 && confidence >= 0.75 && shapeOk >= 0.5) gate = 'green';

  Object.assign(dbg, { fracClean, strength, smoothness, shapeOk, rMean });
  return { points: ringPoints(cx, cy, radii, o.nPts), confidence, gate, radii: Array.from(radii), center: { x: cx, y: cy }, debug: dbg };
}
