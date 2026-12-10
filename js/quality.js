// quality.js: cheap image checks and timing helpers.

// Per-pixel temporal activity (mean absolute frame-to-frame change), on a coarse grid.
// The beating ultrasound sector moves; text and borders don't.
export function motionMap(frames, w, h, step = 4) {
  const mw = Math.ceil(w / step), mh = Math.ceil(h / step), m = new Float32Array(mw * mh);
  const n = Math.min(frames.length, 120), stride = Math.max(1, Math.floor(frames.length / n));
  let pairs = 0;
  for (let f = stride; f < frames.length; f += stride) {
    const a = frames[f], b = frames[f - stride];
    for (let y = 0, k = 0; y < h; y += step) for (let x = 0; x < w; x += step, k++) {
      const i = y * w + x; m[k] += Math.abs(a[i] - b[i]);
    }
    pairs++;
  }
  if (pairs) for (let k = 0; k < m.length; k++) m[k] /= pairs;
  return { m, mw, mh, step };
}

// Bounding box of the moving region, used as the default straightening corners.
export function movingBox(mm, w, h) {
  const { m, mw, mh, step } = mm;
  const sorted = Array.from(m).sort((a, b) => a - b);
  const thr = Math.max(1.5, sorted[Math.floor(sorted.length * 0.98)] * 0.25);
  let x0 = mw, y0 = mh, x1 = -1, y1 = -1, count = 0;
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) if (m[y * mw + x] > thr) {
    count++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (count < 20) return null;
  const pad = 0.06, bw = (x1 - x0) * step, bh = (y1 - y0) * step;
  const X0 = Math.max(0, x0 * step - bw * pad), Y0 = Math.max(0, y0 * step - bh * pad);
  const X1 = Math.min(w - 1, x1 * step + bw * pad), Y1 = Math.min(h - 1, y1 * step + bh * pad);
  return [{ x: X0, y: Y0 }, { x: X1, y: Y0 }, { x: X1, y: Y1 }, { x: X0, y: Y1 }];
}

// Sharpness = variance of the Laplacian (higher is sharper). Relative use only.
export function sharpness(g, w, h) {
  let s = 0, s2 = 0, n = 0;
  for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) {
    const i = y * w + x;
    const l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w];
    s += l; s2 += l * l; n++;
  }
  const mean = s / n;
  return s2 / n - mean * mean;
}

// Fraction of pixels at full white (glare or overexposure).
export function clippedFraction(g) {
  let c = 0;
  for (let i = 0; i < g.length; i += 3) if (g[i] >= 250) c++;
  return c / Math.ceil(g.length / 3);
}

// Blood-pool proxy inside a box: fraction of dark pixels per frame (Otsu threshold
// over the whole clip). Higher = larger cavity. The box must include the inner wall edges.
export function roiCurve(frames, w, box) {
  const x0 = Math.round(Math.min(box.x0, box.x1)), x1 = Math.round(Math.max(box.x0, box.x1));
  const y0 = Math.round(Math.min(box.y0, box.y1)), y1 = Math.round(Math.max(box.y0, box.y1));
  const hist = new Float64Array(256);
  const step = Math.max(1, Math.floor(frames.length / 30));
  for (let f = 0; f < frames.length; f += step)
    for (let y = y0; y <= y1; y += 2) for (let x = x0; x <= x1; x += 2) hist[frames[f][y * w + x]]++;
  const thr = otsu(hist);
  return frames.map(f => {
    let dark = 0, n = 0;
    for (let y = y0; y <= y1; y += 2) for (let x = x0; x <= x1; x += 2) { if (f[y * w + x] < thr) dark++; n++; }
    return n ? dark / n : 0;
  });
}

function otsu(hist) {
  let total = 0, sum = 0;
  for (let i = 0; i < 256; i++) { total += hist[i]; sum += i * hist[i]; }
  let wB = 0, sB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sB += t * hist[t];
    const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; thr = t; }
  }
  return thr;
}

const smooth = (c, r = 2) => c.map((_, i) => {
  let s = 0, n = 0;
  for (let k = -r; k <= r; k++) if (c[i + k] !== undefined) { s += c[i + k]; n++; }
  return s / n;
});

// Rough ED/ES suggestion from the cavity proxy: ED = a clear peak (largest cavity),
// ES = the lowest point before the next peak. Requires a beat-sized swing; the user confirms.
export function suggestEdEs(curve) {
  const c = smooth(curve, 2), n = c.length;
  if (n < 8) return null;
  const lo = Math.min(...c), hi = Math.max(...c), range = hi - lo;
  if (range < 0.03) return null;                       // under 3% of the box changes: no visible beat
  const resid = curve.map((x, i) => Math.abs(x - c[i])).sort((a, b) => a - b);
  const noise = resid[Math.floor(resid.length / 2)] || 1e-6;
  if (range < 10 * noise) return null;                 // swing not clearly above frame-to-frame noise
  const win = (i, r) => c.slice(Math.max(0, i - r), Math.min(n, i + r + 1));
  const peaks = [];
  for (let i = 0; i < n; i++) if (c[i] >= Math.max(...win(i, 4)) && c[i] > lo + 0.6 * range) {
    if (peaks.length && i - peaks[peaks.length - 1] < 4) continue;
    peaks.push(i);
  }
  let best = null;
  peaks.forEach((p, k) => {
    const end = k + 1 < peaks.length ? peaks[k + 1] : n;
    let es = -1;
    for (let j = p + 3; j < end; j++) if (es < 0 || c[j] < c[es]) es = j;
    if (es < 0 || c[es] > lo + 0.4 * range) return;
    const amp = c[p] - c[es];
    if (!best || amp > best.amp) best = { ed: p, es, amp };
  });
  return best ? { ed: best.ed, es: best.es, curve: c } : null;
}
