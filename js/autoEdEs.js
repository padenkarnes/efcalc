// autoEdEs.js: suggest the ED and ES frames of a straightened loop with NO user input (no AI). No DOM.
//
// autoEdEs(frames, w, h, view, { fps }) -> { ed, es, ok, reason, curve, period, debug }
//   frames: straightened Uint8Array frames (w*h). view: 'me4c' | 'me2c' | 'tg'.
//   ok = false (ed/es null) when the clip's cavity curve is too flat, too noisy or not cardiac-looking:
//   the app then shows no automatic suggestion rather than a wrong one. reason says why, in plain words.
//
// Method:
//  1. Average the image into ~48 x 48 blocks per frame. Find the ultrasound sector as the blocks that
//     change over time (text, borders and the black surround don't). Blocks that change in a few jumps
//     only (a screen recording's progress bar, a clock) are ignored. Blocks that change clearly seed the
//     sector, which then grows into touching blocks that change only a little (the dark near field).
//  2. View prior: a soft weight centred where the LV usually sits inside the sector (TG SAX: the middle;
//     ME 4C: middle-to-far field, a little right of centre; ME 2C: middle-to-far field, centred). It keeps
//     the left atrium (near field in ME views, which fills while the LV empties) mostly out.
//  3. Cavity signal = weighted "darkness" (minus brightness) of the prior blocks: blood is dark, and
//     the myocardium's own area is conserved, so a region around the LV gets darker as the cavity grows.
//     Then refine 3 times: keep only blocks whose darkness rises and falls WITH the signal (positive
//     correlation), weighted by prior x correlation^2. Atrium-like blocks (moving the opposite way) drop out.
//     The blocks used here are re-averaged with each pixel capped at the blood/tissue level (Otsu of the
//     sector), and slow drift (sigma 0.5 s: the heart or probe shifting over a long loop) is removed first.
//  4. Smooth over time (3-frame median, then Gaussian), estimate the beat length by autocorrelation.
//  5. ED = a clear maximum, ES = the next clear minimum after it, 15-70% of a beat later (systole is the
//     shorter part of the cycle). Of the complete ED->ES pairs, the one with the largest swing wins.
//     Never the first or last frame (an extremum there is unconfirmed).
//     Each extremum is then re-located on a lightly smoothed curve (heavy smoothing biases lopsided peaks).
//  TG SAX only: the cavity is small and the darkness signal too weak, so the centre of the dark cavity blob
//     (time-averaged image) seeds the existing border tracker (track.js) instead, with no tap. Its red gate
//     = decline (reason "too faint" when the border snapped on too few frames).
//  6. Refuse (ok = false) when: the swing is under 6x the frame-to-frame noise, the loop isn't periodic
//     (when it is long enough to show two beats), or no ED->ES pair has a plausible systolic duration.

import { trackBeat } from './track.js';

const PRIOR = {
  tg:   { u: 0.50, v: 0.52, su: 0.22, sv: 0.22 },
  me4c: { u: 0.56, v: 0.58, su: 0.21, sv: 0.25 },
  me2c: { u: 0.50, v: 0.58, su: 0.21, sv: 0.25 },
};

function median3(a) { return a.map((v, i) => { const t = [a[Math.max(0, i - 1)], v, a[Math.min(a.length - 1, i + 1)]].sort((p, q) => p - q); return t[1]; }); }
function gaussSmooth(a, s) {
  if (!(s > 0)) return a.slice();
  const R = Math.ceil(2.5 * s), k = [];
  for (let i = -R; i <= R; i++) k.push(Math.exp(-(i * i) / (2 * s * s)));
  return a.map((_, i) => { let t = 0, ws = 0; for (let j = -R; j <= R; j++) { const q = i + j; if (q < 0 || q >= a.length) continue; t += k[j + R] * a[q]; ws += k[j + R]; } return t / ws; });
}
function refine(c, i) {                       // parabolic refinement of an extremum, to the nearest frame
  if (i <= 0 || i >= c.length - 1) return i;
  const d = c[i - 1] - 2 * c[i] + c[i + 1];
  if (Math.abs(d) < 1e-12) return i;
  const off = 0.5 * (c[i - 1] - c[i + 1]) / d;
  return Math.abs(off) <= 1 ? Math.round(i + off) : i;
}
const pct = (arr, p) => { const s = Array.from(arr).sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// Beat length in frames from the autocorrelation of the (smoothed) signal, or null.
function beatPeriod(c, fps) {
  const n = c.length, m = c.reduce((s, v) => s + v, 0) / n, x = c.map(v => v - m);
  const v0 = x.reduce((s, v) => s + v * v, 0) || 1e-12;
  const lagMin = Math.max(5, fps ? Math.round(0.3 * fps) : 6);       // HR <= 200
  const lagMax = Math.min(Math.floor(0.75 * n), fps ? Math.round(2 * fps) : n);   // HR >= 30
  const r = [];
  for (let L = 0; L <= lagMax; L++) { let s = 0; for (let i = 0; i + L < n; i++) s += x[i] * x[i + L]; r.push((s / v0) * (n / (n - L))); }
  let best = -Infinity;
  for (let L = lagMin; L < lagMax; L++) if (r[L] >= r[L - 1] && r[L] >= r[L + 1] && r[L] > best) best = r[L];
  if (!(best > 0)) return { T: null, r: 0 };
  // the shortest lag nearly as good as the best (so 2 beats is never chosen over 1)
  for (let L = lagMin; L < lagMax; L++) if (r[L] >= r[L - 1] && r[L] >= r[L + 1] && r[L] >= 0.85 * best) return { T: L, r: Math.min(1, r[L]) };
  return { T: null, r: 0 };
}

// Dark connected blob of the block-mean image (blocks under the Otsu threshold of the prior region),
// the one with the most prior weight. Returns { w: per-block weight 1 inside, falling off outside, size } or null.
// Otsu threshold (blood vs tissue) of the pixels inside the sector blocks, from up to 12 frames.
function sectorOtsu(frames, w, h, inSec, bs, gw) {
  const hist = new Float64Array(256), n = frames.length, step = Math.max(1, Math.floor(n / 12));
  for (let f = 0; f < n; f += step) {
    const g = frames[f];
    for (let y = 0; y < h; y += 3) { const row = ((y / bs) | 0) * gw; for (let x = 0; x < w; x += 3) if (inSec[row + ((x / bs) | 0)]) hist[g[y * w + x]]++; }
  }
  let total = 0, sum = 0; for (let i = 0; i < 256; i++) { total += hist[i]; sum += i * hist[i]; }
  let wB = 0, sB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue; const wF = total - wB; if (!wF) break;
    sB += t * hist[t]; const v = wB * wF * (sB / wB - (sum - sB) / wF) ** 2;
    if (v > best) { best = v; thr = t + 1; }
  }
  return thr;
}

function darkBlob(mu, prior, gw, gh) {
  const K = gw * gh, hist = new Float64Array(256);
  let any = 0;
  for (let k = 0; k < K; k++) if (prior[k] > 0.05) { hist[Math.max(0, Math.min(255, Math.round(mu[k])))]++; any++; }
  if (any < 20) return null;
  let total = 0, sum = 0; for (let i = 0; i < 256; i++) { total += hist[i]; sum += i * hist[i]; }
  let wB = 0, sB = 0, best = 0, thr = 0;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue; const wF = total - wB; if (!wF) break;
    sB += t * hist[t]; const v = wB * wF * (sB / wB - (sum - sB) / wF) ** 2;
    if (v > best) { best = v; thr = t; }
  }
  const lab = new Int32Array(K).fill(-1), comps = [];
  for (let k = 0; k < K; k++) {
    if (lab[k] >= 0 || prior[k] <= 0.01 || mu[k] > thr) continue;
    const id = comps.length, st = [k], cells = []; lab[k] = id;
    let score = 0;
    while (st.length) {
      const c = st.pop(); cells.push(c); score += prior[c];
      const x = c % gw, y = (c / gw) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const X = x + dx, Y = y + dy, q = Y * gw + X;
        if (X < 0 || Y < 0 || X >= gw || Y >= gh || lab[q] >= 0 || prior[q] <= 0.01 || mu[q] > thr) continue;
        lab[q] = id; st.push(q);
      }
    }
    comps.push({ cells, score });
  }
  if (!comps.length) return null;
  const top = comps.reduce((a, b) => (b.score > a.score ? b : a));
  if (top.cells.length < 4) return null;
  // chessboard distance from the blob, by BFS
  const d = new Float32Array(K).fill(Infinity), qu = top.cells.slice();
  for (const c of qu) d[c] = 0;
  for (let i = 0; i < qu.length; i++) {
    const c = qu[i], x = c % gw, y = (c / gw) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const X = x + dx, Y = y + dy, q = Y * gw + X;
      if (X < 0 || Y < 0 || X >= gw || Y >= gh || d[q] <= d[c] + 1) continue;
      d[q] = d[c] + 1; qu.push(q);
    }
  }
  const re = Math.sqrt(top.cells.length / Math.PI), sc = 0.45 * re + 1;
  let cx = 0, cy = 0; for (const c of top.cells) { cx += c % gw; cy += (c / gw) | 0; }
  return { w: Float32Array.from(d, v => Math.exp(-0.5 * (v / sc) ** 2)), size: top.cells.length, thr, cx: cx / top.cells.length, cy: cy / top.cells.length };
}

export function darknessEdEs(frames, w, h, view, fps) {
  const n = frames.length;
  const none = (reason, extra = {}) => ({ ed: null, es: null, ok: false, reason, curve: null, period: null, ...extra });
  if (n < 10) return none('the clip is too short');
  const P = PRIOR[view] || PRIOR.tg;

  // 1. block means (every 2nd pixel)
  const bs = Math.max(4, Math.ceil(Math.min(w, h) / 48)), gw = Math.ceil(w / bs), gh = Math.ceil(h / bs), K = gw * gh;
  const bx = new Int32Array(w); for (let x = 0; x < w; x++) bx[x] = (x / bs) | 0;
  const cnt = new Float32Array(K);
  for (let y = 0; y < h; y += 2) { const row = ((y / bs) | 0) * gw; for (let x = 0; x < w; x += 2) cnt[row + bx[x]]++; }
  const M = new Float32Array(n * K);
  for (let f = 0; f < n; f++) {
    const g = frames[f], base = f * K;
    for (let y = 0; y < h; y += 2) { const row = base + ((y / bs) | 0) * gw, o = y * w; for (let x = 0; x < w; x += 2) M[row + bx[x]] += g[o + x]; }
    for (let k = 0; k < K; k++) M[base + k] /= cnt[k] || 1;
  }
  const mu = new Float32Array(K), sd = new Float32Array(K);
  for (let f = 0; f < n; f++) for (let k = 0; k < K; k++) mu[k] += M[f * K + k];
  for (let k = 0; k < K; k++) mu[k] /= n;
  for (let f = 0; f < n; f++) for (let k = 0; k < K; k++) { const d = M[f * K + k] - mu[k]; sd[k] += d * d; }
  for (let k = 0; k < K; k++) sd[k] = Math.sqrt(sd[k] / n);

  // A block that changes in a few jumps only (a screen recording's progress bar, a clock, a caption) is
  // not ultrasound: echo blocks change a little on almost every new frame. If 3 jumps carry >= 80% of
  // the block's total frame-to-frame change, zero its activity so it is neither sector nor threshold.
  const jumps = new Float32Array(n - 1);
  for (let k = 0; k < K; k++) {
    if (sd[k] < 0.3) continue;
    let tv = 0;
    for (let f = 1; f < n; f++) { jumps[f - 1] = Math.abs(M[f * K + k] - M[(f - 1) * K + k]); tv += jumps[f - 1]; }
    let t1 = 0, t2 = 0, t3 = 0;
    for (const j of jumps) { if (j > t1) { t3 = t2; t2 = t1; t1 = j; } else if (j > t2) { t3 = t2; t2 = j; } else if (j > t3) t3 = j; }
    if (t1 + t2 + t3 >= 0.8 * tv) sd[k] = 0;
  }
  // sector = blocks that change over time; robust bounding box of them. Two levels: blocks clearly
  // changing (vs the busiest, bright tissue), then grown into touching blocks that change only a little.
  // The weak level keeps the dark near field (blood, drop-out), where a TG LV often sits, inside the sector.
  const thr = 0.2 * pct(sd, 0.95), weak = Math.max(1.5, 0.05 * pct(sd, 0.95));
  const inSec = new Uint8Array(K), stack = [];
  for (let k = 0; k < K; k++) if (sd[k] > thr && sd[k] > 0.3) { inSec[k] = 1; stack.push(k); }
  while (stack.length) {
    const k = stack.pop(), x = k % gw, y = (k / gw) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const X = x + dx, Y = y + dy, q = Y * gw + X;
      if (X < 0 || Y < 0 || X >= gw || Y >= gh || inSec[q] || sd[q] <= weak) continue;
      inSec[q] = 1; stack.push(q);
    }
  }
  const xs = [], ys = [];
  for (let k = 0; k < K; k++) if (inSec[k]) { xs.push(k % gw); ys.push((k / gw) | 0); }
  if (xs.length < 30) return none('nothing in the picture moves');
  const X0 = pct(xs, 0.02), X1 = pct(xs, 0.98) + 1, Y0 = pct(ys, 0.02), Y1 = pct(ys, 0.98) + 1;

  // 2. view prior
  const prior = new Float32Array(K);
  for (let k = 0; k < K; k++) {
    const u = ((k % gw) + 0.5 - X0) / Math.max(1, X1 - X0), v = (((k / gw) | 0) + 0.5 - Y0) / Math.max(1, Y1 - Y0);
    if (u < 0 || u > 1 || v < 0 || v > 1 || sd[k] < 0.05) continue;
    prior[k] = Math.exp(-0.5 * (((u - P.u) / P.su) ** 2 + ((v - P.v) / P.sv) ** 2));
  }

  // 2b. the cavity itself: the dark blob of the time-averaged image that the prior favours most.
  //     The region then hugs it (weight falls off with distance from the blob, scaled by its size).
  const blob = darkBlob(mu, prior, gw, gh);
  if (blob) for (let k = 0; k < K; k++) prior[k] *= view === 'tg' ? blob.w[k] : 0.3 + 0.7 * blob.w[k];

  // 3a. Remove slow drift from every block (Gaussian high-pass, sigma 0.5 s): a real loop often drifts
  //     over seconds (the heart or probe shifts, breathing, gain), and that common slow change would
  //     otherwise outweigh the beat in step 3. A beat (0.3-2 s) passes almost untouched.
  //     The blocks are re-averaged with every pixel capped at the blood/tissue level (Otsu threshold of the
  //     sector), so a block's value follows how much of it is blood, not the bright speckle of the wall.
  const cap = sectorOtsu(frames, w, h, inSec, bs, gw);
  const Mc = new Float32Array(n * K);
  for (let f = 0; f < n; f++) {
    const g = frames[f], base = f * K;
    for (let y = 0; y < h; y += 2) { const row = base + ((y / bs) | 0) * gw, o = y * w; for (let x = 0; x < w; x += 2) { const p = g[o + x]; Mc[row + bx[x]] += p < cap ? p : cap; } }
    for (let k = 0; k < K; k++) Mc[base + k] /= cnt[k] || 1;
  }
  const hpS = Math.max(4, 0.5 * (fps || 30));
  const dev = new Float32Array(n * K), sdd = new Float32Array(K), ser = new Array(n);
  for (let k = 0; k < K; k++) {
    if (prior[k] <= 1e-4) continue;
    let m = 0;
    for (let f = 0; f < n; f++) { ser[f] = Mc[f * K + k]; m += ser[f] / n; }
    const slow = n > 2 * hpS ? gaussSmooth(ser, hpS) : null;
    let v = 0;
    for (let f = 0; f < n; f++) { const d = ser[f] - (slow ? slow[f] : m); dev[f * K + k] = d; v += d * d; }
    sdd[k] = Math.sqrt(v / n);
  }

  // 3. darkness signal, refined by correlation with itself
  const sig = wt => {
    const s = new Float64Array(n); let W = 0;
    for (let k = 0; k < K; k++) if (wt[k] > 1e-4) W += wt[k];
    if (!W) return null;
    for (let f = 0; f < n; f++) { let t = 0; for (let k = 0; k < K; k++) if (wt[k] > 1e-4) t -= wt[k] * dev[f * K + k] / Math.max(sdd[k], 0.5); s[f] = t / W; }
    return s;
  };
  let wt = Float32Array.from(prior, (p, k) => p * Math.min(1, sd[k] / Math.max(thr, 0.3)));
  let s = sig(wt);
  if (!s) return none('no ultrasound region found');
  for (let it = 0; it < 3; it++) {
    let sm = 0; for (let f = 0; f < n; f++) sm += s[f]; sm /= n;
    let ss = 0; for (let f = 0; f < n; f++) ss += (s[f] - sm) ** 2;
    ss = Math.sqrt(ss / n) || 1e-9;
    const nw = new Float32Array(K);
    for (let k = 0; k < K; k++) {
      if (prior[k] < 1e-3 || sd[k] < 0.3 || sdd[k] < 0.1) continue;
      let c = 0; for (let f = 0; f < n; f++) c -= dev[f * K + k] * (s[f] - sm);
      c /= n * sdd[k] * ss;                    // correlation of this block's darkness with the signal
      if (c > 0.2) nw[k] = prior[k] * c * c;
    }
    const s2 = sig(nw);
    if (!s2) break;
    s = s2; wt = nw;
  }
  const raw = Array.from(s);

  // 4. smooth, beat length
  const pre = median3(raw);
  let { T, r: rT } = beatPeriod(gaussSmooth(pre, 1), fps);
  const sigma = T ? Math.max(0.8, Math.min(2.5, T / 30)) : 1;
  const c = gaussSmooth(pre, sigma);
  if (T) ({ T, r: rT } = beatPeriod(c, fps));
  const lo = Math.min(...c), hi = Math.max(...c), range = hi - lo;
  const resid = raw.map((x, i) => Math.abs(x - c[i])).sort((a, b) => a - b);
  const noise = resid[Math.floor(resid.length / 2)] || 1e-9;
  const snr = range / noise;
  let rb = null; const wMax = Math.max(...wt);
  for (let k = 0; k < K; k++) if (wt[k] > 0.1 * wMax) {
    const x = (k % gw) * bs, y = ((k / gw) | 0) * bs;
    rb = rb ? { x0: Math.min(rb.x0, x), y0: Math.min(rb.y0, y), x1: Math.max(rb.x1, x + bs), y1: Math.max(rb.y1, y + bs) } : { x0: x, y0: y, x1: x + bs, y1: y + bs };
  }
  const norm = c.map(v => (v - lo) / (range || 1));
  const debug = { snr, T, rT, noise, range, sigma, roi: rb, center: blob ? { x: (blob.cx + 0.5) * bs, y: (blob.cy + 0.5) * bs } : null, sector: { x0: X0 * bs, y0: Y0 * bs, x1: X1 * bs, y1: Y1 * bs } };
  const fail = reason => none(reason, { curve: norm, period: T, debug });
  if (!(range > 0) || snr < 6) return fail('the cavity size barely changes compared with the frame-to-frame noise');

  // periodicity: a loop long enough for two beats should repeat
  const longEnough = n >= (fps ? 1.6 * fps : 40);
  if (longEnough && (!T || rT < 0.3)) return fail("the loop doesn't repeat like a heartbeat");

  // 5. ED/ES pairs
  const win = T ? Math.max(2, Math.round(0.2 * T)) : 3;
  const isExt = (i, sgn) => { for (let j = Math.max(0, i - win); j <= Math.min(n - 1, i + win); j++) if (sgn * (c[j] - c[i]) > 0) return false; return true; };
  const maxs = [], mins = [];
  for (let i = 1; i < n - 1; i++) {
    if (c[i] >= lo + 0.6 * range && isExt(i, 1) && !(maxs.length && i - maxs[maxs.length - 1] <= win)) maxs.push(i);
    if (c[i] <= lo + 0.4 * range && isExt(i, -1) && !(mins.length && i - mins[mins.length - 1] <= win)) mins.push(i);
  }
  let best = null;
  for (const m of maxs) {
    const es = mins.find(j => j > m);
    if (es === undefined) continue;
    const dt = es - m;
    if (dt < 2) continue;
    if (T && (dt < 0.15 * T || dt > 0.7 * T)) continue;   // systole is 15-70% of a beat
    const amp = c[m] - c[es];
    if (!best || amp > best.amp * 1.05) best = { ed: m, es, amp, dt };
  }
  if (!best) return fail(maxs.length && mins.length ? 'the largest and smallest frames are not spaced like systole' : 'no complete beat (largest then smallest cavity) in the loop');
  if (best.amp < 0.5 * range) return fail('the beat-to-beat swing is uneven');
  // Heavy smoothing pulls a lopsided peak toward its flatter (diastolic) side, so re-locate each
  // extremum on a lightly smoothed curve within +-2 frames, then refine by a parabola.
  const c1 = gaussSmooth(pre, 0.8);
  const relocate = (i, sgn) => { let b = i; for (let j = Math.max(1, i - 2); j <= Math.min(n - 2, i + 2); j++) if (sgn * (c1[j] - c1[b]) > 0) b = j; return refine(c1, b); };
  const ed = relocate(best.ed, 1), es = relocate(best.es, -1);
  return { ed, es, ok: true, reason: '', curve: norm, period: T, debug: { ...debug, maxs, mins, sysFrac: T ? best.dt / T : null } };
}

// TG SAX: the block-darkness signal is weak in short axis (small cavity, speckle, papillary muscles), so
// the cavity centre found above seeds the no-AI border tracker (track.js, the same one used after a trace)
// with NO user tap. Its red gate means "decline" (no darkness fallback: it was unreliable in TG).
function trackerEdEs(frames, w, h, center, f0, fps, dark) {
  let r = null;
  try { r = trackBeat(frames, w, h, 'short', { frame: f0, center }); } catch { r = null; }
  if (r && r.debug?.why === 'too few frames snapped') return { failed: 'faint' };
  if (!r || r.gate === 'red' || r.ed === null || r.es === null || !r.smooth) return null;
  const lo = Math.min(...r.smooth), hi = Math.max(...r.smooth);
  const T = dark?.period || null, dt = r.es - r.ed;
  if (T && dt > 0 && (dt < 0.15 * T || dt > 0.7 * T)) return null;   // not spaced like systole
  return { ed: r.ed, es: r.es, ok: true, reason: '', curve: r.smooth.map(v => (v - lo) / (hi - lo || 1)), period: T,
    debug: { ...(dark?.debug || {}), method: 'tracker', gate: r.gate, confidence: r.confidence, center } };
}

export function autoEdEs(frames, w, h, view, { fps = 0 } = {}) {
  const dark = darknessEdEs(frames, w, h, view, fps);
  if (view !== 'tg') return dark;
  const center = dark.debug?.center;
  const tr = center ? trackerEdEs(frames, w, h, center, dark.ok ? dark.ed : Math.floor(frames.length / 2), fps, dark) : null;
  if (tr && !tr.failed) return tr;
  // no darkness fallback in TG: on the bench it was wrong whenever the tracker had failed, and on real
  // TG clips the dark region next to the LV (the RV side) can pull its timing off by a few frames
  const why = tr?.failed === 'faint' ? "the LV border is too faint or broken to follow on most frames" : "the app couldn't follow the LV border through the beat";
  return { ed: null, es: null, ok: false, reason: dark.ok ? why : dark.reason, curve: null, period: dark.period, debug: dark.debug };
}
