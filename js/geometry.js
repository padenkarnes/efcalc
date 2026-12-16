// geometry.js: pure measurement math. No DOM.
// Units are image pixels unless a cm-per-pixel factor (k) is passed.
// Guideline sources: Lang 2015 (JASE 28:1-39), Hahn 2013 (JASE 26:921-64).
// See research_notes/.../07_guideline_verification.md for the verified rules.

export const NDISKS = 20; // standard implementation convention (not stated in Lang 2015 text)

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const cross = (a, b) => a.x * b.y - a.y * b.x;

// Uniform Catmull-Rom spline through the tapped points.
// open: hinge -> apex -> hinge (long-axis views); closed: short-axis loop.
export function spline(pts, closed, perSeg = 10) {
  const n = pts.length;
  if (n < 3) return pts.map(p => ({ x: p.x, y: p.y }));
  const at = i => closed ? pts[((i % n) + n) % n] : pts[Math.max(0, Math.min(n - 1, i))];
  const segs = closed ? n : n - 1;
  const out = [];
  for (let k = 0; k < segs; k++) {
    const p0 = at(k - 1), p1 = at(k), p2 = at(k + 1), p3 = at(k + 2);
    for (let s = 0; s < perSeg; s++) {
      const t = s / perSeg, t2 = t * t, t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push({ x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) });
    }
  }
  if (!closed) out.push({ x: pts[n - 1].x, y: pts[n - 1].y });
  return out;
}

// Shoelace area of a polygon (implicitly closed).
export function polygonArea(poly) {
  let s = 0;
  for (let i = 0, n = poly.length; i < n; i++) {
    const a = poly[i], b = poly[(i + 1) % n];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

// Parameters s where the line P + s*dir crosses the closed polygon.
export function lineCrossings(poly, P, dir) {
  const hits = [];
  for (let i = 0, n = poly.length; i < n; i++) {
    const a = poly[i], b = poly[(i + 1) % n];
    const d = sub(b, a), den = cross(dir, d);
    if (Math.abs(den) < 1e-12) continue;
    const w = sub(a, P);
    const t = cross(w, dir) / den;
    if (t < 0 || t >= 1) continue;
    hits.push(cross(w, d) / den);
  }
  return hits;
}

// Long-axis view profile (ME4C / ME2C).
// pts: tapped points, first and last are the two mitral annular hinge points.
// Lang 2015: contour closed by a straight line across the mitral ring; L runs from
// the midpoint of that line to the most distant point of the contour.
export function longAxisProfile(pts, nDisks = NDISKS) {
  if (!pts || pts.length < 3) return null;
  const poly = spline(pts, false);              // hinge ... apex ... hinge; closing edge = annulus line
  const A = poly[0], B = poly[poly.length - 1];
  const M = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 };
  let apex = poly[0], L = 0;
  for (const p of poly) { const d = dist(p, M); if (d > L) { L = d; apex = p; } }
  if (L < 1) return null;
  const u = { x: (apex.x - M.x) / L, y: (apex.y - M.y) / L };
  const nrm = { x: -u.y, y: u.x };
  const diam = [], chords = [];
  for (let i = 0; i < nDisks; i++) {
    const t = ((i + 0.5) / nDisks) * L;
    const P = { x: M.x + u.x * t, y: M.y + u.y * t };
    const s = lineCrossings(poly, P, nrm);
    if (s.length < 2) { diam.push(0); chords.push(null); continue; }
    const lo = Math.min(...s), hi = Math.max(...s);
    diam.push(hi - lo);
    chords.push([{ x: P.x + nrm.x * lo, y: P.y + nrm.y * lo }, { x: P.x + nrm.x * hi, y: P.y + nrm.y * hi }]);
  }
  return { L, diam, chords, area: polygonArea(poly), M, apex, A, B, poly };
}

// Short-axis profile (TG mid SAX): closed loop, papillary muscles inside the cavity.
export function shortAxisProfile(pts) {
  if (!pts || pts.length < 3) return null;
  const poly = spline(pts, true);
  return { area: polygonArea(poly), poly };
}

// Biplane method of disks: V = (pi/4) * h * sum(a_i * b_i), h = L / N.
// Lang 2015: use the LONGER of the two LV lengths. k4/k2 = cm per pixel (1 = relative units).
export function biplaneVolume(p4, p2, k4 = 1, k2 = 1) {
  const n = Math.min(p4.diam.length, p2.diam.length);
  const L = Math.max(p4.L * k4, p2.L * k2), h = L / n;
  let s = 0;
  for (let i = 0; i < n; i++) s += (p4.diam[i] * k4) * (p2.diam[i] * k2);
  return (Math.PI / 4) * h * s;
}

// Single-plane method of disks: V = (pi/4) * h * sum(a_i^2).
export function singlePlaneVolume(p, k = 1) {
  const n = p.diam.length, h = (p.L * k) / n;
  let s = 0;
  for (const a of p.diam) s += (a * k) ** 2;
  return (Math.PI / 4) * h * s;
}

export const ejectionFraction = (edv, esv) => edv > 0 ? ((edv - esv) / edv) * 100 : NaN;
export const fractionalAreaChange = (eda, esa) => eda > 0 ? ((eda - esa) / eda) * 100 : NaN;

// Relative difference between the two views' long axes. The guideline gives NO LV threshold;
// any warning built on this is the app's own heuristic.
export const lengthMismatch = (La, Lb) => Math.abs(La - Lb) / Math.max(La, Lb);

// Lang 2015 Table 4 (2D biplane EF, %). Experience-based cutoffs; "interpret with caution".
const BANDS = {
  male:   { normal: [52, 72], mild: [41, 51], moderate: [30, 40] },
  female: { normal: [54, 74], mild: [41, 53], moderate: [30, 40] },
};
export function efCategory(ef, sex) {
  if (!Number.isFinite(ef)) return '';
  const b = BANDS[sex] || BANDS.male;
  const r = Math.round(ef);
  let label;
  if (r > b.normal[1]) label = 'Above normal range';
  else if (r >= b.normal[0]) label = 'Normal';
  else if (r >= b.mild[0]) label = 'Mildly abnormal';
  else if (r >= b.moderate[0]) label = 'Moderately abnormal';
  else label = 'Severely abnormal';
  return sex === 'male' || sex === 'female' ? label : label + ' (male cutoffs; set sex for exact bands)';
}

// Magnifier side (1 = right, -1 = left, 0 = new press: choose). Sits away from the finger and swaps only when the
// finger is close to the loupe AND at least 20 px past the middle. Without the second rule, images under
// 4R + 48 px wide have overlapping "close" zones and the loupe swaps on every redraw (flutter).
export function nextLoupeSide(side, fx, width, R) {
  const past = fx - width / 2;
  if (side === 0) return past < 0 ? 1 : -1;
  if (side === 1 && fx > width - 2 * R - 24 && past > 20) return -1;
  if (side === -1 && fx < 2 * R + 24 && past < -20) return 1;
  return side;
}

export function meanSd(xs) {
  const v = xs.filter(Number.isFinite);
  if (!v.length) return { n: 0, mean: NaN, sd: NaN };
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = v.length > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (v.length - 1)) : 0;
  return { n: v.length, mean, sd };
}
