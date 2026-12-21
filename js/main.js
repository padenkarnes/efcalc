// main.js: EF Calc Phase 1 UI. Import or film a clip, straighten it, pick ED/ES, trace, compute.
import * as G from './geometry.js';
import { warpAll } from './warp.js';
import { loadClip, startCamera, stopCamera, refitCamera, captureFrames } from './capture.js';
import { motionMap, movingBox, sharpness, clippedFraction, roiCurve, suggestEdEs } from './quality.js';
import { makeDemo, demoTrace, DEMO_TRUTH } from './synth.js';
import { snapShortAxis } from './snap.js';
import { snapLongAxis } from './snapLong.js';
import { drawingToTrace } from './drawSnap.js';
import { drawingToLongTrace, readStroke, sweepWalls } from './drawLong.js';
import { trackBeat } from './track.js';
import { autoEdEs } from './autoEdEs.js';
import { proposeOther, traceSeed } from './propose.js';
import { buildSample, deliver, randomId, APP_VERSION } from './sample.js';
import * as ACC from './accuracy.js';

const $ = id => document.getElementById(id);
const VIEWS = {
  me4c: { label: 'ME 4C', kind: 'long', angle: '0–10°, up to ~20° to drop the LVOT' },
  me2c: { label: 'ME 2C', kind: 'long', angle: '80–100°' },
  tg:   { label: 'TG SAX', kind: 'short', angle: '0–20°, mid-papillary' },
};
const blank = () => ({ stage: 'empty', raw: null, quad: null, img: null, cur: 0, ed: null, es: null,
  tr: { ed: [], es: [] }, k: null, demo: false, curve: null, motion: null, stats: '', meta: blankMeta(), track: null });
// Per-phase notes for training samples: snap proposal, snap gate, drag count, seconds spent tracing.
// auto = the outline was proposed by the app from the other phase's trace (propose.js), not tapped or drawn;
// edited = the user changed that proposal before Done (set at Done and when saving).
// start = the outline the user was first shown { how: tap|draw|draw-snap|auto, gate, conf, pts (null if none shown) };
// tries = every snap attempt { how, gate, conf } (a red one leaves no proposal). Both feed the accuracy scores (accuracy.js).
function blankMeta() {
  const m = () => ({ proposal: null, snap: null, drags: 0, seconds: 0, auto: false, edited: false, start: null, tries: [] });
  return { ed: m(), es: m() };
}
const samePts = (a, b) => !!a && !!b && a.length === b.length && a.every((p, i) => Math.abs(p.x - b[i].x) < 1e-6 && Math.abs(p.y - b[i].y) < 1e-6);
// Forget an auto-proposal on this phase (Clear, Undo back to empty, a new drawing or snap replaces it).
function dropAuto(v, w) { if (v.meta[w].auto) Object.assign(v.meta[w], { auto: false, edited: false, proposal: null, snap: null, start: null }); }

const store = {
  get(k, d) { try { const v = localStorage.getItem('efcalc.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('efcalc.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

const S = {
  view: 'me4c', sex: store.get('sex', ''), v: { me4c: blank(), me2c: blank(), tg: blank() },
  mode: 'view', which: 'ed', drag: null, pointer: null, showMotion: false, calibPts: [], roi: null,
  estimate: '', revealed: false, playTimer: null, undo: [], noSnap: false, lastSnap: null,
  drawSnap: store.get('drawSnap', true), lastDraw: null,   // freehand drawing: snap it to the border?; last stroke + result
};
const V = () => S.v[S.view];

// ---------- canvas ----------
const cv = $('cv'), ctx = cv.getContext('2d');
const off = document.createElement('canvas'), offCtx = off.getContext('2d');
let imgData = null, fit = { s: 1, w: 1, h: 1, cw: 1, ch: 1 };
// Image-only zoom: k = zoom (1–8), tx/ty = pan in CSS px. Only the picture zooms; the page stays put.
const Z = { k: 1, tx: 0, ty: 0 };
function clampZoom() {
  Z.k = Math.max(1, Math.min(8, Z.k));
  Z.tx = Math.min(0, Math.max(fit.cw - fit.cw * Z.k, Z.tx));
  Z.ty = Math.min(0, Math.max(fit.ch - fit.ch * Z.k, Z.ty));
}
function resetZoom() { Z.k = 1; Z.tx = 0; Z.ty = 0; }
function zoomAt(cx, cy, factor) {          // keep the point under (cx, cy) fixed
  const k0 = Z.k; Z.k = Math.max(1, Math.min(8, Z.k * factor));
  const f = Z.k / k0; Z.tx = cx - (cx - Z.tx) * f; Z.ty = cy - (cy - Z.ty) * f;
  clampZoom();
}

function currentImage() {
  const v = V();
  if (v.stage === 'quad' && v.raw) return { g: v.raw.frames[Math.min(v.cur, v.raw.frames.length - 1)], w: v.raw.w, h: v.raw.h };
  if (v.stage === 'ready' && v.img) {
    // While tracing, always show (and snap on) the frame being traced, never a stepped-to one.
    const i = S.mode === 'trace' && v[S.which] !== null ? v[S.which] : v.cur;
    return { g: v.img.frames[i], w: v.img.w, h: v.img.h };
  }
  return null;
}

// Small-viewport height (100svh): steady while Safari's toolbar shows/hides, so the image doesn't
// resize mid-scroll. Falls back to innerHeight where svh isn't supported.
const svhProbe = document.createElement('div');
svhProbe.style.cssText = 'position:fixed;top:0;left:0;width:0;height:100vh;height:100svh;visibility:hidden;pointer-events:none';
document.body.appendChild(svhProbe);
const screenH = () => svhProbe.clientHeight || window.innerHeight;

function draw() {
  const im = currentImage();
  const v = V();
  $('emptyMsg').hidden = v.stage !== 'empty';
  cv.hidden = !im;
  if (!im) return drawTimeline();          // hides the timeline when no clip is loaded
  // Fit the image (no distortion) inside a box no taller than it is wide and no taller than ~62% of the
  // screen, so on a phone there is always page above/below the image to scroll with. The canvas is
  // exactly the image's size and is centred, so touch → image coordinates stay a plain scale.
  const boxW = cv.parentElement.clientWidth, maxH = Math.max(160, Math.min(boxW, screenH() * 0.62));
  const s = Math.min(boxW / im.w, maxH / im.h), cssW = im.w * s, cssH = im.h * s;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr) || cv.style.width !== cssW + 'px') {
    cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr);
    cv.style.width = cssW + 'px'; cv.style.height = cssH + 'px';
  }
  fit = { s, w: im.w, h: im.h, cw: cssW, ch: cssH };
  clampZoom();
  $('bZoomReset').hidden = Z.k <= 1.01;
  if (off.width !== im.w || off.height !== im.h || !imgData) { off.width = im.w; off.height = im.h; imgData = offCtx.createImageData(im.w, im.h); }
  const d = imgData.data;
  for (let i = 0, j = 0; i < im.g.length; i++, j += 4) { const g = im.g[i]; d[j] = d[j + 1] = d[j + 2] = g; d[j + 3] = 255; }
  offCtx.putImageData(imgData, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cssW, cssH);
  ctx.drawImage(off, Z.tx, Z.ty, cssW * Z.k, cssH * Z.k);
  const sk = s * Z.k;
  const P = p => ({ x: p.x * sk + Z.tx, y: p.y * sk + Z.ty });

  if (v.stage === 'quad' && v.quad) {
    ctx.strokeStyle = '#3fd68a'; ctx.lineWidth = 2; ctx.beginPath();
    v.quad.forEach((p, i) => { const q = P(p); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); });
    ctx.closePath(); ctx.stroke();
    v.quad.forEach(p => dot(P(p), 11, 'rgba(63,214,138,.35)', '#3fd68a'));
  }
  if (v.stage === 'ready') {
    if (S.showMotion && v.motion) drawMotion(v.motion, sk);
    for (const w of ['ed', 'es']) {
      const active = S.mode === 'trace' && S.which === w;
      if (active || v[w] === v.cur) drawTrace(v.tr[w], w, P, active);
    }
    if (S.mode === 'calib') S.calibPts.forEach(p => dot(P(p), 7, '#fff', '#000'));
    if (S.mode === 'roi' && S.roi) {
      ctx.strokeStyle = '#fff'; ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5;
      const a = P({ x: S.roi.x0, y: S.roi.y0 });
      ctx.strokeRect(a.x, a.y, (S.roi.x1 - S.roi.x0) * sk, (S.roi.y1 - S.roi.y0) * sk);
      ctx.setLineDash([]);
    }
  }
  if (S.pointer && S.drag && (S.drag.kind === 'add' || S.drag.kind === 'calib')) dot(P(S.pointer), 6, 'rgba(63,214,138,.45)', '#3fd68a');   // pending dot under the finger
  if (S.drag && S.drag.line && S.drag.moved) drawOpenStroke(S.drag.line, P);   // ME: maybe a drawing (hinge → apex → hinge)
  if (S.drag && S.drag.path && (S.drag.sweep || S.drag.kind === 'sweep')) drawSweep(S.drag.path, P, !!S.drag.sweep);
  const drawing = S.drag && S.drag.kind === 'draw';      // TG freehand stroke: magnifier too (the finger hides the border)
  if (drawing) drawStroke(S.drag.stroke, P);
  if (S.pointer && (drawing || loupeWanted(S.drag))) drawLoupe(S.pointer, sk, cssW);
  drawTimeline();
}

function dot(q, r, fill, stroke) {
  ctx.beginPath(); ctx.arc(q.x, q.y, r, 0, Math.PI * 2);
  ctx.fillStyle = fill; ctx.fill(); ctx.strokeStyle = stroke; ctx.lineWidth = 2; ctx.stroke();
}

function drawTrace(pts, which, P, active) {
  if (!pts.length) return;
  const col = which === 'ed' ? '#4fb3ff' : '#ffb547';
  const long = VIEWS[S.view].kind === 'long';
  const sm = pts.length >= 3 ? G.spline(pts, !long) : pts;
  ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.beginPath();
  sm.forEach((p, i) => { const q = P(p); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); });
  if (!long && pts.length >= 3) ctx.closePath();
  ctx.stroke();
  if (long && pts.length >= 3) {
    const pr = G.longAxisProfile(pts);
    if (pr) {
      ctx.setLineDash([5, 4]); ctx.beginPath();
      let q = P(pr.A); ctx.moveTo(q.x, q.y); q = P(pr.B); ctx.lineTo(q.x, q.y);   // annulus line
      q = P(pr.M); ctx.moveTo(q.x, q.y); q = P(pr.apex); ctx.lineTo(q.x, q.y);    // long axis
      ctx.stroke(); ctx.setLineDash([]);
      ctx.globalAlpha = 0.35; ctx.lineWidth = 1; ctx.beginPath();
      pr.chords.forEach(c => { if (!c) return; const a = P(c[0]), b = P(c[1]); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); });
      ctx.stroke(); ctx.globalAlpha = 1;
    }
  }
  if (active || S.mode !== 'trace') pts.forEach((p, i) => {
    const hinge = long && (i === 0 || i === pts.length - 1);
    dot(P(p), active ? (hinge ? 8 : 6) : 3, hinge ? '#fff' : col, '#000');
  });
}

// TG freehand drawing in progress: the finger's path, with a dashed line back to the start (how it will close).
function drawStroke(st, P) {
  if (st.length < 2) return;
  ctx.strokeStyle = S.which === 'ed' ? '#4fb3ff' : '#ffb547'; ctx.lineWidth = 2.5; ctx.lineJoin = ctx.lineCap = 'round';
  ctx.beginPath(); st.forEach((p, i) => { const q = P(p); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); }); ctx.stroke();
  const a = P(st[st.length - 1]), b = P(st[0]);
  ctx.globalAlpha = 0.5; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  ctx.setLineDash([]); ctx.globalAlpha = 1;
}

// ME one-finger stroke in progress. Thin and faint while lifting would only place a dot; solid, with the dashed
// annulus line, once lifting would turn it into an outline (the same readStroke rule decides on lift).
function drawOpenStroke(st, P) {
  const ready = readStroke(st, fit.w, fit.h).kind === 'draw';
  ctx.strokeStyle = S.which === 'ed' ? '#4fb3ff' : '#ffb547'; ctx.lineWidth = ready ? 2.5 : 2; ctx.lineJoin = ctx.lineCap = 'round';
  ctx.globalAlpha = ready ? 1 : 0.8;
  ctx.beginPath(); st.forEach((p, i) => { const q = P(p); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); }); ctx.stroke();
  if (ready) {
    const a = P(st[st.length - 1]), b = P(st[0]);
    ctx.globalAlpha = 0.5; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.globalAlpha = 1;
}

// ME: a stroke along a wall. Solid green once lifting would redraw that wall; faint while lifting would do nothing.
function drawSweep(st, P, ready) {
  if (st.length < 2) return;
  ctx.strokeStyle = '#3fd68a'; ctx.lineWidth = ready ? 3 : 2; ctx.lineJoin = ctx.lineCap = 'round'; ctx.globalAlpha = ready ? 1 : 0.6;
  ctx.beginPath(); st.forEach((p, i) => { const q = P(p); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); }); ctx.stroke(); ctx.globalAlpha = 1;
}

function drawMotion(mm, s) {
  ctx.fillStyle = 'rgba(255,60,60,0.35)';
  let mx = 0; for (const x of mm.m) if (x > mx) mx = x;
  for (let y = 0; y < mm.mh; y++) for (let x = 0; x < mm.mw; x++) {
    if (mm.m[y * mm.mw + x] > mx * 0.25) ctx.fillRect(x * mm.step * s + Z.tx, y * mm.step * s + Z.ty, mm.step * s + 0.5, mm.step * s + 0.5);
  }
}

// The magnifier is only for dots: dragging a corner or tracing dot (incl. one just pulled
// off the outline), or a finger held down to place a new dot / calibration point. Never for
// panning, pinch, the motion box, or a tap that slides off (which places nothing).
function loupeWanted(d) {
  if (!d) return false;
  if (d.kind === 'quad' || d.kind === 'pt') return true;
  if (d.kind === 'sweep') return d.path.length > 1;          // ME: sweeping along a wall
  if (d.kind === 'add' || d.kind === 'calib') return true;   // press, slide as far as you like, lift to place
  return false;
}

let loupeSide = 0;   // 1 = right, -1 = left, 0 = choose on the next press
function drawLoupe(p, s, cssW) {
  const R = 60, M = 3, fx = p.x * s + Z.tx, cy = R + 8;
  loupeSide = G.nextLoupeSide(loupeSide, fx, cssW, R);
  const cx = loupeSide === 1 ? cssW - R - 8 : R + 8;
  ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
  ctx.fillStyle = '#000'; ctx.fillRect(cx - R, cy - R, 2 * R, 2 * R);
  // Clip the source square to the image ourselves: near an edge/corner, iOS Safari stretches
  // an out-of-bounds source rect, which shifts the picture off the crosshair.
  const sw = (2 * R) / (s * M), k = (2 * R) / sw;
  const x0 = Math.max(0, p.x - sw / 2), y0 = Math.max(0, p.y - sw / 2);
  const x1 = Math.min(off.width, p.x + sw / 2), y1 = Math.min(off.height, p.y + sw / 2);
  if (x1 > x0 && y1 > y0) ctx.drawImage(off, x0, y0, x1 - x0, y1 - y0,
    cx + (x0 - p.x) * k, cy + (y0 - p.y) * k, (x1 - x0) * k, (y1 - y0) * k);
  ctx.restore();
  ctx.strokeStyle = '#3fd68a'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx - 10, cy); ctx.lineTo(cx + 10, cy); ctx.moveTo(cx, cy - 10); ctx.lineTo(cx, cy + 10); ctx.stroke();
}

// Timeline: darkness curve (if suggested), ED/ES ticks, playhead. Tap or drag to seek.
const tl = $('timeline'), tctx = tl.getContext('2d');
function drawTimeline() {
  const v = V(), n = v.img ? v.img.frames.length : 0, dpr = window.devicePixelRatio || 1;
  const W = tl.clientWidth, H = tl.clientHeight;
  tl.width = Math.round(W * dpr); tl.height = Math.round(H * dpr);
  tctx.setTransform(dpr, 0, 0, dpr, 0, 0); tctx.clearRect(0, 0, W, H);
  tl.hidden = v.stage !== 'ready';
  if (!n) return;
  const X = i => (n > 1 ? (i / (n - 1)) * (W - 12) + 6 : W / 2);
  if (v.curve) {
    const lo = Math.min(...v.curve), hi = Math.max(...v.curve), r = hi - lo || 1;
    tctx.strokeStyle = '#93a2ab'; tctx.lineWidth = 1.5; tctx.beginPath();
    v.curve.forEach((c, i) => { const y = H - 6 - ((c - lo) / r) * (H - 12); i ? tctx.lineTo(X(i), y) : tctx.moveTo(X(i), y); });
    tctx.stroke();
  }
  const tick = (i, col, lbl) => { if (i === null) return; tctx.fillStyle = col; tctx.fillRect(X(i) - 1.5, 0, 3, H); tctx.font = '11px system-ui'; tctx.fillText(lbl, Math.min(X(i) + 3, W - 20), 12); };
  tick(v.ed, '#4fb3ff', 'ED'); tick(v.es, '#ffb547', 'ES');
  tctx.fillStyle = '#3fd68a'; tctx.fillRect(X(v.cur) - 1, 0, 2, H);
}
tl.addEventListener('pointerdown', e => {
  const seek = ev => {
    const v = V(); if (!v.img || S.mode === 'trace') return;
    const r = tl.getBoundingClientRect(), n = v.img.frames.length;
    setFrame(Math.round(((ev.clientX - r.left - 6) / (r.width - 12)) * (n - 1)));
  };
  seek(e); tl.setPointerCapture(e.pointerId); tl.onpointermove = seek;
  tl.onpointerup = () => { tl.onpointermove = null; };
});

// ---------- pointer on the image ----------
const toCss = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
const toImg = e => { const c = toCss(e); return { x: (c.x - Z.tx) / (fit.s * Z.k), y: (c.y - Z.ty) / (fit.s * Z.k) }; };
const near = (pts, p, px) => {
  let best = -1, bd = px / (fit.s * Z.k);
  pts.forEach((q, i) => { const d = Math.hypot(q.x - p.x, q.y - p.y); if (d < bd) { bd = d; best = i; } });
  return best;
};
const clampImg = p => ({ x: Math.max(0, Math.min(fit.w - 1, p.x)), y: Math.max(0, Math.min(fit.h - 1, p.y)) });

// Two fingers anywhere on the image = pinch-zoom + pan (cancels whatever one finger started).
const touches = new Map();
let pinch = null;
const pinchState = () => {
  const [a, b] = [...touches.values()];
  return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, dist: Math.hypot(a.x - b.x, a.y - b.y) };
};
// Starting outline for ME views: half-ellipse from hinge A through the apex to hinge B, slightly
// fuller mid-cavity like a real LV. n dots, hinges first and last (the order the geometry expects).
function initialOutline(A, B, apex, n = 15) {
  const M = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 };
  const u = { x: (B.x - A.x) / 2, y: (B.y - A.y) / 2 };          // half annulus, M → B
  const w = { x: apex.x - M.x, y: apex.y - M.y };                // M → apex
  const out = [];
  for (let k = 0; k < n; k++) {
    const th = Math.PI * (1 - k / (n - 1));                       // π at A … 0 at B
    const c = Math.cos(th) * (1 + 0.12 * Math.sin(th)), s = Math.sin(th);
    out.push(clampImg({ x: M.x + c * u.x + s * w.x, y: M.y + c * u.y + s * w.y }));
  }
  out[0] = { ...A }; out[n - 1] = { ...B }; out[(n - 1) / 2] = { ...apex };
  return out;
}
// Index of the outline segment closest to p (within px screen pixels), or -1.
function segDist(a, b, p) {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
function nearSegment(pts, p, px, closed) {
  let best = -1, bd = px / (fit.s * Z.k);
  const m = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < m; i++) {
    const d = segDist(pts[i], pts[(i + 1) % pts.length], p);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

function cancelDrag() {
  const d = S.drag, v = V();
  if (d && d.kind === 'pt' && d.snap) v.tr[S.which] = JSON.parse(d.snap);   // undo the move / inserted dot
  if (d && d.kind === 'quad' && d.orig) v.quad[d.i] = d.orig;
  if (d && d.kind === 'roi') S.roi = null;
  S.drag = null; S.pointer = null;
}

cv.addEventListener('pointerdown', e => {
  stopPlay();
  try { cv.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
  touches.set(e.pointerId, toCss(e));
  if (touches.size === 2) { cancelDrag(); pinch = pinchState(); draw(); return; }
  if (touches.size > 2 || pinch) return;
  const v = V(), p = toImg(e);
  if (v.stage === 'quad') {
    const i = near(v.quad, p, 36);
    if (i >= 0) S.drag = { kind: 'quad', i, orig: { ...v.quad[i] } };
    else if (Z.k > 1) S.drag = { kind: 'pan', last: toCss(e) };
  } else if (S.mode === 'trace') {
    const pts = v.tr[S.which], long = VIEWS[S.view].kind === 'long', snap = JSON.stringify(pts);
    const px = fit.s * Z.k, i = near(pts, p, 26);
    const seg = pts.length >= 3 ? nearSegment(pts, p, 22, !long) : -1;
    const dDot = i >= 0 ? Math.hypot(pts[i].x - p.x, pts[i].y - p.y) * px : Infinity;
    const dSeg = seg >= 0 ? segDist(pts[seg], pts[(seg + 1) % pts.length], p) * px : Infinity;
    if (i >= 0 && dDot <= dSeg + 10) S.drag = { kind: 'pt', i, moved: false, snap };   // finger is on a dot
    else {
      if (seg >= 0) {                                   // grab the line: add a dot there and drag it
        pts.splice(seg + 1, 0, clampImg(p));
        S.drag = { kind: 'pt', i: seg + 1, moved: true, snap }; S.revealed = false;
      } else if (long && pts.length >= 3) {
        S.drag = Z.k > 1 ? { kind: 'pan', last: toCss(e) } : { kind: 'sweep', path: [clampImg(p)], snap };   // outline exists: off-line touches add no dots, but may sweep a wall
      } else S.drag = { kind: 'add', start: p, moved: false, stroke: long ? null : [clampImg(p)],   // TG: a tap, or the start of a drawing
        line: long && !pts.length ? [clampImg(p)] : null };   // ME, no dots yet: tap / slide to place a dot, or a drawing (decided on lift, drawLong.js)
    }
    // ME outline: a drag that runs along a wall redraws the wall instead (sweepWalls). base = the dots as this drag started.
    if (long && S.drag && S.drag.kind === 'pt' && JSON.parse(snap).length >= 3) Object.assign(S.drag, { path: [clampImg(p)], base: JSON.stringify(pts) });
  } else if (S.mode === 'roi') {
    S.roi = { x0: p.x, y0: p.y, x1: p.x, y1: p.y }; S.drag = { kind: 'roi' };
  } else if (S.mode === 'calib') {
    S.drag = { kind: 'calib', start: p, moved: false };
  } else if (Z.k > 1) {
    S.drag = { kind: 'pan', last: toCss(e) };
  }
  S.pointer = p; loupeSide = 0; draw();
});
cv.addEventListener('pointermove', e => {
  if (!touches.has(e.pointerId)) return;
  touches.set(e.pointerId, toCss(e));
  if (pinch && touches.size === 2) {
    const now = pinchState();
    Z.tx += now.mid.x - pinch.mid.x; Z.ty += now.mid.y - pinch.mid.y;   // pan with the fingers
    if (pinch.dist > 10) zoomAt(now.mid.x, now.mid.y, now.dist / pinch.dist);
    clampZoom(); pinch = now; draw(); return;
  }
  if (!S.drag) return;
  const v = V(), p = clampImg(toImg(e));
  S.pointer = p;
  if (S.drag.kind === 'pan') {
    const c = toCss(e); Z.tx += c.x - S.drag.last.x; Z.ty += c.y - S.drag.last.y; S.drag.last = c; clampZoom();
  }
  else if (S.drag.kind === 'quad') v.quad[S.drag.i] = p;
  else if (S.drag.kind === 'pt' || S.drag.kind === 'sweep') {
    const d = S.drag, was = d.sweep;
    if (d.path) { d.path.push(p); d.sweep = sweepWalls(JSON.parse(d.snap), d.path); }
    if (d.sweep) { if (!was) v.tr[S.which] = JSON.parse(d.snap); }       // the grabbed dot goes back while this is a sweep
    else if (d.kind === 'pt') { if (was) v.tr[S.which] = JSON.parse(d.base); v.tr[S.which][d.i] = p; }
    if (d.kind === 'pt') { d.moved = true; S.revealed = false; }
  }
  else if (S.drag.kind === 'draw') S.drag.stroke.push(p);
  else if (S.drag.kind === 'add' || S.drag.kind === 'calib') {
    if (Math.hypot(p.x - S.drag.start.x, p.y - S.drag.start.y) * fit.s * Z.k > 8) S.drag.moved = true;
    if (S.drag.stroke) { S.drag.stroke.push(p); if (S.drag.moved) S.drag.kind = 'draw'; }   // TG: one finger moving = drawing
    if (S.drag.line) S.drag.line.push(p);
  }
  else if (S.drag.kind === 'roi') { S.roi.x1 = p.x; S.roi.y1 = p.y; }
  draw();
});
// Freehand drawing → editable dots, snapped onto the border near the drawing unless the user turned that off:
// TG SAX a loop → 16–24 dots (drawSnap.js); ME an open line, hinge → apex → hinge → 15 dots (drawLong.js). Undo right after a snap goes back to the drawing as drawn. redo = re-run the same
// stroke after the snap switch changed (replaces the trace without new undo steps).
function commitDrawing(v, stroke, redo) {
  const ph = S.which.toUpperCase(), im = currentImage();
  const r = im && (VIEWS[S.view].kind === 'long' ? drawingToLongTrace : drawingToTrace)(im.g, im.w, im.h, stroke, { snap: S.drawSnap });
  if (!r) { hint(`${ph}: stroke too short. Draw all the way around with one finger.`); return render(); }
  const raw = r.raw.map(clampImg), pts = r.points.map(clampImg);
  if (!redo) {
    S.undo.push(JSON.stringify(v.tr[S.which]));
    if (r.snapped) S.undo.push(JSON.stringify(raw));
  }
  v.tr[S.which] = pts; S.revealed = false;
  S.lastDraw = { stroke, result: JSON.stringify(pts) };
  S.lastSnap = r.gate ? { gate: r.gate, confidence: +r.confidence.toFixed(2), draw: true } : null;
  // A drawing is the user's own trace: only a snap that was applied counts as a proposal / gate.
  Object.assign(v.meta[S.which], { snap: r.snapped ? { ...S.lastSnap } : null, proposal: r.snapped ? pts.map(p => ({ ...p })) : null, auto: false, edited: false,
    start: { how: r.snapped ? 'draw-snap' : 'draw', gate: r.snapped ? r.gate : null, conf: r.snapped ? r.confidence : null, pts: pts.map(p => ({ ...p })) } });
  if (!redo && S.drawSnap && r.gate) v.meta[S.which].tries.push({ how: 'draw', gate: r.gate, conf: r.confidence });
  const gapNote = r.gapFrac > 0.2 ? ' The loop didn\'t close, so its ends were joined straight: check that side.' : '';
  hint(!S.drawSnap ? `${ph}: kept as drawn. Drag to adjust or redraw, then Done.${gapNote}`
    : !r.snapped ? `${ph}: no clear border, kept as drawn. Drag to adjust, then Done.${gapNote}`
    : r.gate === 'green' ? `${ph}: snapped to the border. Fix any stray dot, then Done. Undo = as drawn.${gapNote}`
    : `${ph}: snapped, but some wall was faint. Check every dot, then Done.${gapNote}`);
  render();
}

function endPointer(e, cancelled) {
  touches.delete(e.pointerId);
  if (pinch) { if (touches.size === 0) pinch = null; draw(); return; }   // finish the pinch quietly
  const v = V(), d = S.drag, lift = S.pointer || clampImg(toImg(e));   // dot lands where the finger lifts
  S.drag = null; S.pointer = null;
  if (!d || cancelled) return draw();
  if (d.sweep) {                                       // ME: that wall now follows the stroke, exactly as drawn
    S.undo.push(d.snap); v.tr[S.which] = d.sweep.points.map(clampImg); v.meta[S.which].drags++; S.revealed = false;
    hint(`${S.which.toUpperCase()}: ${d.sweep.walls > 1 ? 'both walls' : 'wall'} redrawn as you drew. Sweep again or drag dots, then Done.`);
    return render();
  }
  if (d.kind === 'pt' && d.moved) { S.undo.push(d.snap); v.meta[S.which].drags++; updateTraceHint(); }
  if (d.kind === 'draw') return commitDrawing(v, d.stroke, false);
  if (d.line && d.moved) {                             // ME: was that slide a drawing? If not, it places a dot as always
    const s = readStroke(d.line, fit.w, fit.h), ph = S.which.toUpperCase();
    if (s.kind === 'draw') return commitDrawing(v, d.line, false);
    if (s.kind === 'redo') {
      hint(s.why === 'closed' ? `${ph}: the line's ends met. Draw again and stop at the second hinge; leave the valve open.`
        : `${ph}: the line stopped before the second hinge. Draw again: hinge, apex, other hinge.`);
      return render();
    }
  }
  // A placing press that slid is still a placement (press, slide, lift). In TG a slide becomes a drawing instead (above).
  if (d.kind === 'add') {
    const pts = v.tr[S.which];
    // TG SAX: the first tap in the cavity snaps a full outline (no AI). Red → trace by hand.
    if (VIEWS[S.view].kind === 'short' && pts.length === 0 && !S.noSnap) {
      const im = currentImage(), r = snapShortAxis(im.g, im.w, im.h, lift, { ref: sizeRef(v, S.which === 'ed' ? 'es' : 'ed') });
      S.lastSnap = { gate: r.gate, confidence: +r.confidence.toFixed(2) };
      v.meta[S.which].snap = { ...S.lastSnap };
      v.meta[S.which].proposal = r.gate === 'red' ? null : r.points.map(clampImg);
      v.meta[S.which].tries.push({ how: 'tap', gate: r.gate, conf: r.confidence });
      v.meta[S.which].start = { how: 'tap', gate: r.gate, conf: r.confidence, pts: r.gate === 'red' ? null : r.points.map(clampImg) };
      if (r.gate === 'red') {
        S.noSnap = true;
        hint(`${S.which.toUpperCase()}: no border found there. Draw it with one finger, or tap dots around it.`);
      } else {
        S.undo.push(JSON.stringify(pts));
        v.tr[S.which] = r.points.map(clampImg); S.revealed = false;
        hint(r.gate === 'green'
          ? `${S.which.toUpperCase()}: outline snapped. Drag any dot that is off, papillaries inside. Then Done.`
          : `${S.which.toUpperCase()}: snapped, but some wall was faint. Check every dot, then Done.`);
      }
      return render();
    }
    S.undo.push(JSON.stringify(pts));
    pts.push(lift); S.revealed = false;
    // ME views: hinge, hinge, apex → draw a full editable LV outline through them
    // ...then snap the outline's dots onto the endocardial edge (no AI). Red → keep the plain outline.
    if (VIEWS[S.view].kind === 'long' && pts.length === 3) {
      const plain = initialOutline(pts[0], pts[1], pts[2]), ph = S.which.toUpperCase();
      const im = currentImage(), r = snapLongAxis(im.g, im.w, im.h, pts[0], pts[1], pts[2]);
      S.lastSnap = { gate: r.gate, confidence: +r.confidence.toFixed(2) };
      if (v.meta?.[S.which]) { v.meta[S.which].snap = { ...S.lastSnap }; v.meta[S.which].proposal = r.gate === 'red' ? null : r.points.map(clampImg); }
      v.tr[S.which] = r.gate === 'red' ? plain : r.points.map(clampImg);
      if (v.meta?.[S.which]) {
        v.meta[S.which].tries.push({ how: 'tap', gate: r.gate, conf: r.confidence });
        v.meta[S.which].start = { how: 'tap', gate: r.gate, conf: r.confidence, pts: v.tr[S.which].map(p => ({ ...p })) };
      }
      hint(r.gate === 'green' ? `${ph}: snapped to the border. If a wall is off, sweep along it or drag its dots. Then Done.`
        : r.gate === 'amber' ? `${ph}: snapped, some wall faint. Check it: sweep along a wall or drag dots. Then Done.`
        : `${ph}: couldn't find the border. Sweep along each wall or drag the dots, then Done.`);
    } else updateTraceHint();
  }
  if (d.kind === 'calib' && S.calibPts.length < 2) {
    S.calibPts.push(lift);
    if (S.calibPts.length === 2) { $('calibRow').hidden = false; hint('Enter the distance between the two points.'); }
  }
  if (d.kind === 'roi') finishRoi();
  render();
}
cv.addEventListener('pointerup', e => endPointer(e, false));
cv.addEventListener('pointercancel', e => endPointer(e, true));
// Mouse wheel / trackpad zoom (for testing on a computer).
cv.addEventListener('wheel', e => { e.preventDefault(); const c = toCss(e); zoomAt(c.x, c.y, Math.exp(-e.deltaY * 0.002)); draw(); }, { passive: false });

// ---------- flow ----------
function hint(t) { $('hint').textContent = t || ''; $('hint').scrollTop = 0; }
function busy(t) { $('busy').hidden = !t; $('busyText').textContent = t || ''; }

async function afterCapture(raw) {
  const v = V(); resetZoom();
  v.raw = raw; v.stage = 'quad'; v.cur = 0; v.img = null; v.tr = { ed: [], es: [] }; v.meta = blankMeta(); v.ed = v.es = null; v.curve = null; v.k = null; v.track = null;
  const box = raw.demo ? null : movingBox(motionMap(raw.frames, raw.w, raw.h), raw.w, raw.h);
  const W = raw.w - 1, H = raw.h - 1;
  v.quad = box || [{ x: W * 0.04, y: H * 0.04 }, { x: W * 0.96, y: H * 0.04 }, { x: W * 0.96, y: H * 0.96 }, { x: W * 0.04, y: H * 0.96 }];
  hint('Drag the 4 corners onto the corners of the ultrasound image (or the monitor), then Straighten.');
  render();
}

async function straighten(whole) {
  const v = V(), raw = v.raw;
  stopPlay();
  if (whole) v.img = { frames: raw.frames, w: raw.w, h: raw.h };
  else {
    busy('Straightening…');
    try { v.img = await warpAll(raw.frames, raw.w, raw.h, v.quad, 480, (i, n) => busy(`Straightening… ${Math.round((i / n) * 100)}%`)); }
    catch (err) { busy(); hint('Could not straighten: ' + err.message + '. Move the corners apart and try again.'); return; }
    busy();
  }
  v.stage = 'ready'; v.cur = 0; v.tr = { ed: [], es: [] }; v.meta = blankMeta(); v.ed = v.es = null; v.curve = null; v.k = null; v.track = null; S.mode = 'view'; resetZoom();
  v.motion = motionMap(v.img.frames, v.img.w, v.img.h);
  const st = raw.stats, f0 = v.img.frames[0];
  v.stats = `${st.unique} unique frames of ${st.raw} captured${st.missed ? ` (${st.missed} skipped by the phone)` : ''} · ${st.fps.toFixed(0)} fps effective · ${st.seconds.toFixed(1)} s · ` +
    `sharpness ${sharpness(f0, v.img.w, v.img.h).toFixed(0)} · glare ${(clippedFraction(f0) * 100).toFixed(1)}%`;
  v.auto = { ed: null, es: null }; v.autoPick = { ed: null, es: null }; v.runId = randomId(6);   // autoPick = the app's own pick, kept for scoring
  const lowFps = st.fps && st.fps < 25 ? `Only ${st.fps.toFixed(0)} fps, timing is coarse (film at 60). ` : '';
  hint(lowFps + 'Looking for ED and ES…');
  render(); busy('Finding the ED and ES frames…');
  setTimeout(() => { try { autoSuggest(v, lowFps); } finally { busy(); } }, 30);        // let the straightened image paint first
}

// Automatic ED/ES with no trace or box (autoEdEs.js). Only fills frames that are still empty, so it
// never overwrites a frame the user set. Marks them as suggestions (v.auto) until the user sets or traces them.
function autoSuggest(v, prefix = '') {
  if (v.stage !== 'ready' || !v.img || (v.ed !== null && v.es !== null)) return;
  let r = null;
  try { r = autoEdEs(v.img.frames, v.img.w, v.img.h, Object.keys(S.v).find(id => S.v[id] === v), { fps: v.raw?.stats?.fps || 0 }); } catch { r = null; }
  const manual = 'Step to the largest LV, tap "Use as ED"; then the smallest, "Use as ES".';
  const shown = V() === v;                                  // the user may have switched view meanwhile
  if (!v.demo) accTry(Object.keys(S.v).find(id => S.v[id] === v), r && r.ok ? '' : ACC.reasonCode(r ? r.reason : ''));
  if (!r || !r.ok) {
    if (shown) { hint(prefix + `${manual} (No automatic pick: ${r ? r.reason : 'the check failed'}.)`); render(); }
    return;
  }
  v.auto ||= { ed: null, es: null };
  if (v.ed === null) { v.ed = r.ed; v.auto.ed = 'auto'; v.autoPick.ed = r.ed; }
  if (v.es === null) { v.es = r.es; v.auto.es = 'auto'; v.autoPick.es = r.es; }
  v.curve = r.curve; v.cur = v.ed;
  if (shown) {
    hint(prefix + 'ED and ES picked automatically. Tap ED or ES to check, then Trace ED.');
    render();
  }
}

function setFrame(i) {
  const v = V(); if (!v.img) return;
  v.cur = Math.max(0, Math.min(v.img.frames.length - 1, i));
  render();
}
function stopPlay() { if (S.playTimer) { clearInterval(S.playTimer); S.playTimer = null; } }
function togglePlay() {
  const v = V(); if (!v.img) return;
  if (S.playTimer) return stopPlay(), render();
  const fps = Math.min(60, Math.max(10, v.raw?.stats.fps || 30));
  S.playTimer = setInterval(() => { v.cur = (v.cur + 1) % v.img.frames.length; draw(); updateScrub(); }, 1000 / fps);
  render();
}

function startTrace(which) {
  const v = V(), ph = which.toUpperCase();
  stopPlay(); disarmRetake();
  if (v[which] === null) {
    hint(`Step to ${which === 'ed' ? 'end-diastole (largest LV)' : 'end-systole (smallest LV)'}, tap "Use as ${ph}", then Trace ${ph}.`);
    render(); return;
  }
  v.cur = v[which];
  S.mode = 'trace'; S.which = which; S.undo = []; S.noSnap = false; S.lastDraw = null; S.traceT0 = performance.now();
  updateTraceHint(); render();
}
// Add the time since startTrace to this phase's tracing time (for training samples).
function stopTraceClock() {
  if (S.mode === 'trace' && S.traceT0) V().meta[S.which].seconds += (performance.now() - S.traceT0) / 1000;
  S.traceT0 = 0;
}
function updateTraceHint() {
  const v = V(), n = v.tr[S.which].length, ph = S.which.toUpperCase();
  if (VIEWS[S.view].kind === 'long') {
    hint(n === 0 ? `${ph}: tap one mitral hinge (step 1 of 3), or draw the border in one line: hinge, apex, hinge.`
      : n === 1 ? `${ph} · step 2 of 3: tap the other hinge point, across the annulus.`
      : n === 2 ? `${ph} · step 3 of 3: tap the endocardium at the apex.`
      : `${ph}: drag dots, or sweep along a wall to redraw it. Pinch to zoom. Then Done.`);
  } else {
    hint(n === 0 && !S.noSnap ? `${ph}: tap the cavity centre for an outline, or draw the border.`
      : n === 0 ? `${ph}: draw the border with one finger (or tap dots), papillaries inside.`
      : n < 3 ? `${ph}: tap around the border, papillary muscles inside.`
      : `${ph}: drag the line or dots, tap to add, or redraw. Then Done.`);
  }
}

function finishRoi() {
  const v = V(), r = S.roi;
  S.mode = 'view';
  if (!r || Math.abs(r.x1 - r.x0) < 8 || Math.abs(r.y1 - r.y0) < 8) { hint('Box too small. Try again.'); return; }
  const curve = roiCurve(v.img.frames, v.img.w, r), sug = suggestEdEs(curve);
  v.curve = sug ? sug.curve : curve;
  if (!sug) { hint('No clear beat there. Make the box bigger, or set ED and ES by hand.'); return; }
  v.ed = sug.ed; v.es = sug.es; v.cur = sug.ed; v.auto = { ed: 'box', es: 'box' };
  hint('ED and ES suggested from your box. Tap ED or ES to check, then Trace ED.');
}

// ---------- results ----------
function profiles(id) {
  const v = S.v[id];
  if (v.stage !== 'ready' || v.ed === null || v.es === null) return null;
  if (VIEWS[id].kind === 'long') {
    const ed = G.longAxisProfile(v.tr.ed), es = G.longAxisProfile(v.tr.es);
    return ed && es ? { ed, es, k: v.k } : null;
  }
  const ed = G.shortAxisProfile(v.tr.ed), es = G.shortAxisProfile(v.tr.es);
  return ed && es ? { ed, es } : null;
}

function compute() {
  const p4 = profiles('me4c'), p2 = profiles('me2c'), pt = profiles('tg'), out = [];
  const cal = p4 && p2 && p4.k && p2.k;
  if (p4 && p2) {
    const k4 = cal ? p4.k : 1, k2 = cal ? p2.k : 1;
    const edv = G.biplaneVolume(p4.ed, p2.ed, k4, k2), esv = G.biplaneVolume(p4.es, p2.es, k4, k2);
    const mm = G.lengthMismatch(p4.ed.L * k4, p2.ed.L * k2);
    out.push({ views: ['me4c', 'me2c'], kind: 'Biplane EF', value: G.ejectionFraction(edv, esv), cat: true,
      extra: cal ? `EDV ${edv.toFixed(0)} mL · ESV ${esv.toFixed(0)} mL` : 'Volumes hidden until both views are depth-calibrated. EF assumes both clips were filmed at the same zoom and depth.',
      warn: mm > 0.1 ? `ED long axes differ by ${(mm * 100).toFixed(0)}% (app heuristic; the guideline sets no limit). Check for apical foreshortening.` : '' });
  }
  for (const [id, p] of [['me4c', p4], ['me2c', p2]]) if (p) {
    const k = p.k || 1;
    out.push({ views: [id], single: true, kind: `${VIEWS[id].label} single-plane EF`, value: G.ejectionFraction(G.singlePlaneVolume(p.ed, k), G.singlePlaneVolume(p.es, k)), cat: false, extra: '', warn: '' });
  }
  // A snap that failed (red) and was never adjusted makes the number unreliable: say so.
  const unchecked = ids => ids.flatMap(id => ['ed', 'es'].filter(w => S.v[id].meta[w].snap?.gate === 'red' && !S.v[id].meta[w].drags)
    .map(w => `${VIEWS[id].label} ${w.toUpperCase()}`));
  const redWarn = ids => { const u = unchecked(ids); return u.length ? `Border not found on ${u.join(', ')} and not adjusted: this number may be far off. Drag those dots onto the endocardium.` : ''; };
  for (const r of out) { const ids = r.kind === 'Biplane EF' ? ['me4c', 'me2c'] : r.kind.startsWith('ME 4C') ? ['me4c'] : ['me2c']; const w = redWarn(ids); if (w) r.warn = r.warn ? r.warn + ' ' + w : w; }
  if (pt) out.push({ views: ['tg'], kind: 'TG SAX FAC', value: G.fractionalAreaChange(pt.ed.area, pt.es.area), cat: false,
    extra: 'Fractional area change, not EF. No guideline FAC bands exist.', warn: '' });
  return out;
}

function renderResults() {
  const res = compute(), el = $('resBody');
  if (!res.length) { el.innerHTML = '<p class="small">Trace ED and ES in a view to see results. Biplane EF needs both ME 4C and ME 2C.</p>'; return; }
  const anyDemo = Object.values(S.v).some(v => v.demo);
  let h = '';
  if (!S.revealed) {
    h = `<div class="estimate"><label class="small">Your visual estimate first (%) <input type="number" id="est" inputmode="decimal" min="0" max="100" value="${esc(S.estimate)}"></label>
      <button class="btn primary" id="bReveal">Reveal</button><button class="btn ghost" id="bSkip">Skip</button></div>
      <p class="small">${res.length} result${res.length > 1 ? 's' : ''} ready. Committing to your own estimate first trains your eye.</p>`;
    el.innerHTML = h;
    $('est').oninput = e => { S.estimate = e.target.value; };   // keep what was typed across re-renders
    $('bReveal').onclick = () => { S.estimate = $('est').value; S.revealed = true; renderResults(); };
    $('bSkip').onclick = () => { S.estimate = ''; S.revealed = true; renderResults(); };
    return;
  }
  for (const r of res) {
    const cat = r.cat ? G.efCategory(r.value, S.sex) : '';
    h += `<div class="res"><div class="lbl">${esc(r.kind)}</div><div class="big">${Number.isFinite(r.value) ? r.value.toFixed(0) + '%' : '–'}</div>
      ${cat ? `<div class="cat">${esc(cat)}</div>` : ''}${r.extra ? `<p class="small">${esc(r.extra)}</p>` : ''}${r.warn ? `<p class="warn">${esc(r.warn)}</p>` : ''}</div>`;
  }
  if (S.estimate !== '') h += `<p class="small">Your estimate: ${esc(S.estimate)}%.</p>`;
  if (res.some(r => r.kind === 'Biplane EF')) h += '<p class="small">ME biplane Simpson\'s "has limited validation" on TEE (Hahn 2013). Ranges are TTE reference values, which Lang 2015 applies to TEE.</p>';
  if (anyDemo) h += `<p class="small">Demo truth: EF ${DEMO_TRUTH.ef.toFixed(1)}%, FAC ${DEMO_TRUTH.fac.toFixed(1)}%.</p>`;
  const pend = pendingRows(res);
  const lbl = pend.length ? 'Save beat: ' + pend.map(r => `${shortKind(r)} ${r.value.toFixed(0)}%`).join(' + ') : 'Already saved';
  h += `<div class="row"><button class="btn primary" id="bSave"${pend.length ? '' : ' disabled'}>${esc(lbl)}</button></div>`
    + (pend.length ? '' : '<p class="small">Already saved. Trace another beat (or change a trace) to add one.</p>');
  el.innerHTML = h;
  $('bSave').onclick = () => saveBeat(res);
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- log (numbers only) ----------
// One Save = one beat. Each view's traces get a "stamp" (frames + trace points) when saved; a view is
// "unsaved" while its current stamp differs. Editing a trace, or re-recording/New case, makes it unsaved again.
S.saved = {};
const traceStamp = id => { const v = S.v[id], r = a => a.map(p => `${Math.round(p.x * 10)},${Math.round(p.y * 10)}`).join(';');
  return `${v.ed}|${v.es}|${r(v.tr.ed)}|${r(v.tr.es)}`; };
const isSaved = id => S.saved[id] === traceStamp(id);
// What a Save would log now: Biplane EF if both ME views are traced (the single-plane rows are then not
// logged, so the same beat is never counted twice and each measure keeps one row per beat); otherwise the
// single-plane EF; TG FAC separately. Only results with at least one unsaved view are included.
function pendingRows(res) {
  const hasBi = res.some(r => r.kind === 'Biplane EF');
  return res.filter(r => Number.isFinite(r.value) && !(r.single && hasBi) && r.views.some(id => !isSaved(id)));
}
const shortKind = r => r.kind === 'Biplane EF' ? 'biplane EF' : r.kind === 'TG SAX FAC' ? 'FAC' : r.kind.replace(' single-plane EF', ' EF');
function saveBeat(res) {
  const rows = pendingRows(res);
  if (!rows.length) return;
  const log = store.get('log', []), caseId = store.get('case', 1), now = new Date();
  const t = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  // auto: traces in this result that the app proposed (propose.js), e.g. "tg-es" (kept as proposed) or
  // "tg-es edited" (the user moved dots). Omitted when every trace was the user's own.
  const autoOf = r => r.views.flatMap(id => ['ed', 'es'].filter(w => S.v[id].meta[w].auto)
    .map(w => `${id}-${w}${samePts(S.v[id].meta[w].proposal, S.v[id].tr[w]) ? '' : ' edited'}`));
  for (const r of rows) {
    const a = autoOf(r);
    log.push({ c: caseId, t, kind: r.kind, v: +r.value.toFixed(2),
      est: S.estimate === '' || !r.kind.includes('EF') ? null : +S.estimate, ...(a.length ? { auto: a } : {}) });
  }
  store.set('log', log);
  accScore(rows);
  for (const r of res) for (const id of r.views) S.saved[id] = traceStamp(id);
  hint('Saved. Trace another beat for the average.');
  renderLog(); renderResults();
}
function renderLog() {
  const caseId = store.get('case', 1), rows = store.get('log', []).filter(r => r.c === caseId), el = $('logBody');
  if (!rows.length) { el.innerHTML = '<p class="small">No beats saved for this case yet.</p>'; return; }
  const kinds = [...new Set(rows.map(r => r.kind))];
  let h = '<table><thead><tr><th>Measure</th><th class="n">Beats</th><th class="n">Mean</th><th class="n">SD</th></tr></thead><tbody>';
  for (const k of kinds) {
    const m = G.meanSd(rows.filter(r => r.kind === k).map(r => r.v));
    h += `<tr><td>${esc(k)}</td><td class="n">${m.n}</td><td class="n">${m.mean.toFixed(0)}%</td><td class="n">${m.n > 1 ? m.sd.toFixed(1) : '–'}</td></tr>`;
  }
  h += '</tbody></table><table><thead><tr><th>Time</th><th>Measure</th><th class="n">Value</th><th class="n">Your est.</th></tr></thead><tbody>';
  for (const r of rows.slice().reverse()) h += `<tr><td>${esc(r.t)}</td><td>${esc(r.kind)}</td><td class="n">${r.v.toFixed(0)}%</td><td class="n">${r.est === null ? '–' : r.est + '%'}</td></tr>`;
  el.innerHTML = h + '</tbody></table>';
}

// ---------- snap accuracy (scores kept on this phone only; numbers, no images or names) ----------
// Filled by Save beat (accScore) and by each automatic ED/ES attempt (accTry). Survives New case / Clear log;
// only "Clear scores" erases it. Demo clips are never scored. See accuracy.js for what is kept.
let acc = ACC.cleanData(store.get('accuracy', null));
function accSave() {
  // Storage can be full or blocked: drop the oldest half and retry once, then give up quietly (never crash).
  for (let tries = 0; tries < 2; tries++) {
    try { localStorage.setItem('efcalc.accuracy', JSON.stringify(acc)); return; }
    catch { acc = { ...acc, beats: acc.beats.slice(Math.ceil(acc.beats.length / 2)) }; }
  }
}
function accTry(viewId, reason) { acc = ACC.addAutoTry(acc, viewId, reason); accSave(); renderAcc(); }
function accScore(rows) {
  const day = new Date().toISOString().slice(0, 10), ids = [...new Set(rows.flatMap(r => r.views))];
  for (const id of ids) {
    const v = S.v[id];
    if (v.demo || v.stage !== 'ready' || !v.img || v.ed === null || v.es === null || v.tr.ed.length < 3 || v.tr.es.length < 3) continue;
    try { acc = ACC.addBeat(acc, ACC.scoreBeat({ runId: v.runId || 'x', viewId: id, kind: VIEWS[id].kind, v, day })); } catch { /* scoring must never block saving */ }
  }
  accSave(); renderAcc();
}
function renderAcc() {
  const s = ACC.summarize(acc), el = $('accBody');
  el.innerHTML = s.empty ? 'No scores yet. They are kept automatically each time you Save beat on a real clip (demo clips are not counted).'
    : s.lines.map(l => `<div>${esc(l)}</div>`).join('');
  $('bAccExport').disabled = s.empty;
}
let pendingAcc = null;
$('bAccExport').onclick = async () => {
  const report = r => hint(r === 'shared' || r === 'downloaded' ? 'Accuracy scores saved. Numbers only, nothing was uploaded.'
    : r === 'cancelled' ? 'Scores not saved (cancelled).' : 'Tap "Tap again to save" to finish saving.');
  const b = $('bAccExport');
  if (pendingAcc) { const p = pendingAcc; pendingAcc = null; b.textContent = 'Save scores file'; return report(await deliver(p)); }
  const json = JSON.stringify(ACC.buildExport(acc, APP_VERSION));
  const file = { name: `efcalc-accuracy-${new Date().toISOString().slice(0, 10)}.json`, blob: new Blob([json], { type: 'application/json' }) };
  const r = await deliver(file);
  if (r === 'needs-tap') { pendingAcc = file; b.textContent = 'Tap again to save'; }
  report(r);
};
$('bAccClear').onclick = () => {
  const b = $('bAccClear');
  if (b.dataset.armed) { acc = ACC.emptyData(); accSave(); delete b.dataset.armed; b.textContent = 'Clear scores'; renderAcc(); hint('Accuracy scores cleared.'); }
  else { b.dataset.armed = '1'; b.textContent = 'Tap again to clear scores'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'Clear scores'; }, 4000); }
};

// ---------- render ----------
function updateScrub() {
  const v = V(); if (!v.img) return;
  $('scrub').value = v.cur;
}

function render() {
  const v = V();
  $('tabs').innerHTML = Object.entries(VIEWS).map(([id, d]) =>
    `<button role="tab" aria-selected="${id === S.view}" data-v="${id}">${d.label}${profiles(id) ? '<span class="dot" aria-label="measured"></span>' : ''}</button>`).join('');
  $('gEmpty').hidden = v.stage !== 'empty';
  $('gCamera').hidden = v.stage !== 'camera';
  $('gQuad').hidden = v.stage !== 'quad';
  $('gReady').hidden = v.stage !== 'ready';
  $('vid').hidden = v.stage !== 'camera';
  $('bRestart2').hidden = v.stage !== 'ready' || S.mode === 'trace';
  if (v.stage === 'ready') {
    $('scrub').max = v.img.frames.length - 1;
    updateScrub();
    $('bPlay').textContent = S.playTimer ? '❚❚' : '▶';
    // Frame chips: tap to jump there. "Use as ED / ES" only appears once the shown frame is neither.
    for (const w of ['ed', 'es']) {
      const c = $(w === 'ed' ? 'cEd' : 'cEs'), W = w.toUpperCase();
      c.textContent = v[w] === null ? `${W} –` : `${W} ${v[w] + 1}`;
      c.classList.toggle('here', v[w] !== null && v.cur === v[w]);
      c.disabled = v[w] === null;
    }
    $('useRow').hidden = S.mode === 'trace' || !!S.playTimer || v.cur === v.ed || v.cur === v.es;
    $('useLbl').textContent = `Frame ${v.cur + 1}:`;
    $('traceTools').hidden = S.mode !== 'trace';
    const done = w => v.tr[w].length >= 3;
    const next = !done('ed') ? 'ed' : !done('es') ? 'es' : null;
    for (const w of ['ed', 'es']) {
      const b = $(w === 'ed' ? 'bTraceEd' : 'bTraceEs'), W = w.toUpperCase();
      b.textContent = done(w) ? `✓ Edit ${W}` : `Trace ${W}`;
      b.className = 'btn ' + (w === next ? 'primary' : w);
    }
    $('bDone').textContent = S.mode === 'trace'
      ? (!done(S.which === 'ed' ? 'es' : 'ed') ? `Done → trace ${S.which === 'ed' ? 'ES' : 'ED'}` : 'Done')
      : 'Done';
    $('traceLbl').hidden = S.mode !== 'trace';
    $('drawSnapRow').hidden = S.mode !== 'trace';
    $('cDrawSnap').checked = S.drawSnap;
    if (S.mode === 'trace') {
      const sn = v.meta[S.which].snap, gl = { green: 'border found', amber: 'check every dot', red: 'not found, trace by hand' };
      $('traceLbl').innerHTML = `Tracing ${S.which.toUpperCase()} on frame ${v[S.which] + 1}` +
        (sn ? ` <span class="gate ${sn.gate}">${v.meta[S.which].auto ? 'Proposed' : 'Snap'}: ${gl[sn.gate]}</span>` : '');
    }
    // While tracing, hide the frame controls (the trace is tied to its frame) so Undo / Clear / Done sit right under the image.
    for (const id of ['transport', 'pickRow']) $(id).hidden = S.mode === 'trace';
    if (S.mode !== 'calib') $('calibRow').hidden = true;
    $('bMotion').classList.toggle('on', S.showMotion);
    $('stats').textContent = v.stats + (v.k ? ` · calibrated: 1 cm = ${(1 / v.k).toFixed(1)} px` : '') + ` · expected angle ${VIEWS[S.view].angle}`;
  }
  draw();
  renderResults();
}

// ---------- wiring ----------
$('tabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-v]'); if (!b) return;
  if (V().stage === 'camera') return;
  disarmRetake();
  stopPlay(); stopTraceClock(); resetSampleButton(); S.view = b.dataset.v; S.mode = 'view'; S.calibPts = []; resetZoom();
  if (V().stage === 'empty') loadHint(); else hint('');
  render();
});
$('sex').value = S.sex;
$('sex').onchange = e => { S.sex = e.target.value; store.set('sex', S.sex); renderResults(); };

$('file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const vid = $('vid');
  try {
    busy('Opening clip…');
    await loadClip(vid, f);
    const raw = await captureFrames(vid, { maxSeconds: 6, onProgress: (t, m) => busy(`Reading frames… ${Math.min(100, Math.round((t / m) * 100))}%`) });
    busy();
    V().demo = false;
    if (raw.frames.length < 4) throw new Error('Too few frames were read from this clip');
    afterCapture(raw);
  } catch (err) { busy(); hint(err.message); }
};

$('bCamera').onclick = async () => {
  try {
    const { info } = await startCamera($('vid'));
    V().stage = 'camera'; $('camInfo').textContent = 'This browser allows: ' + info;
    hint('Point at the TEE image, hold steady (or use a mount), then Record.');
    render();
  } catch (err) { hint('Camera unavailable: ' + err.message); }
};
$('bRecord').onclick = async () => {
  const vid = $('vid');
  try {
    busy('Recording…');
    const raw = await captureFrames(vid, { maxSeconds: 4, live: true, onProgress: (t, m) => busy(`Recording… ${Math.max(0, m - t).toFixed(1)} s`) });
    busy(); stopCamera(vid); V().demo = false; afterCapture(raw);
  } catch (err) { busy(); hint(err.message); }
};
$('bCamCancel').onclick = () => { stopCamera($('vid')); V().stage = 'empty'; hint(''); render(); };

$('bDemo').onclick = () => {
  busy('Making a demo clip…');
  setTimeout(() => { const raw = makeDemo(S.view); busy(); V().demo = true; afterCapture(raw); }, 30);
};
$('bWarp').onclick = () => straighten(false);
$('bWhole').onclick = () => straighten(true);
$('bZoomReset').onclick = () => { resetZoom(); draw(); };
// Two-tap confirm (same pattern as Clear log): the first tap arms the button for 4 s, the second acts.
function disarm(b, label) { clearTimeout(+b.dataset.timer); delete b.dataset.armed; b.textContent = label; }
function armOrRun(b, label, armedLabel, needsConfirm, run, expired) {
  if (!needsConfirm || b.dataset.armed) { disarm(b, label); return run(); }
  b.dataset.armed = '1'; b.textContent = armedLabel;
  b.dataset.timer = setTimeout(() => { disarm(b, label); expired?.(); }, 4000);
  return false;
}
const hasTraces = v => v.tr.ed.length > 0 || v.tr.es.length > 0;
const loadHint = (prefix = '') => hint(`${prefix}Load the ${VIEWS[S.view].label} clip · angle ${VIEWS[S.view].angle}. Record live (camera) films the monitor now; Import clip uses a video from the Camera app.`);
// Retake: discard this view's clip and traces, back to the record/import step. Other views stay.
const RETAKE = { bRestart1: 'Retake', bRestart2: '↻ Retake' };
const RETAKE_WARN = 'Tap Retake again to discard this view\'s clip and traces.';
let hintBeforeRetake = '';
// Both buttons are shared by all views, so a half-done confirm must not carry over to another view.
function disarmRetake() {
  for (const [id, label] of Object.entries(RETAKE)) if ($(id).dataset.armed) disarm($(id), label);
  if ($('hint').textContent === RETAKE_WARN) hint(hintBeforeRetake);
}
function restart(b) {
  if (!b.dataset.armed && hasTraces(V())) { hintBeforeRetake = $('hint').textContent; hint(RETAKE_WARN); }
  armOrRun(b, RETAKE[b.id], 'Tap again', hasTraces(V()), () => {
    stopPlay(); stopTraceClock(); resetSampleButton(); resetZoom();
    S.v[S.view] = blank(); delete S.saved[S.view]; S.mode = 'view'; S.calibPts = []; S.roi = null; S.undo = []; S.noSnap = false; S.revealed = false;
    loadHint(`${VIEWS[S.view].label} clip discarded. `); render();
    $('hint').scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, disarmRetake);
}
$('bRestart1').onclick = e => restart(e.currentTarget); $('bRestart2').onclick = e => restart(e.currentTarget);
$('bCorners').onclick = () => { const v = V(); stopPlay(); v.stage = 'quad'; v.cur = 0; S.mode = 'view'; hint('Adjust the corners. Straightening again clears this view\'s traces.'); render(); };

$('scrub').oninput = e => { stopPlay(); setFrame(+e.target.value); };
$('bPrev').onclick = () => { stopPlay(); setFrame(V().cur - 1); };
$('bNext').onclick = () => { stopPlay(); setFrame(V().cur + 1); };
$('bPlay').onclick = togglePlay;
// "Use as ED / ES": move that phase to the frame on screen. An auto-proposed outline the user hasn't changed
// moves with it (re-proposed on the new frame); any other trace stays and the user is asked to check it.
function useFrameAs(w) {
  const v = V(), W = w.toUpperCase(), other = w === 'ed' ? 'es' : 'ed';
  stopPlay();
  v[w] = v.cur; if (v.auto) v.auto[w] = null; S.revealed = false;
  if (v.tr[w].length) {
    const m = v.meta[w];
    if (m.auto && samePts(m.proposal, v.tr[w]) && v.tr[other].length >= 3) {
      const p = proposeFor(v, w);
      if (p.ok) { applyProposal(v, w, p); hint(`${W} is now frame ${v.cur + 1}, outline redrawn. Tap "✓ Edit ${W}" to check.`); }
      else hint(`${W} is now frame ${v.cur + 1}. Old trace: "✓ Edit ${W}", Clear, retrace.`);
    } else hint(`${W} is now frame ${v.cur + 1}. Tap "✓ Edit ${W}" to check your trace fits.`);
  } else {
    const next = v.ed === null ? 'Now pick the ED frame.' : v.es === null ? 'Now pick the ES frame.' : !v.tr.ed.length && !v.tr.es.length ? 'Then Trace ED.' : `Then Trace ${W}.`;
    hint(`${W} is now frame ${v.cur + 1}. ${next}`);
  }
  render();
}
$('bSetEd').onclick = () => useFrameAs('ed');
$('bSetEs').onclick = () => useFrameAs('es');
$('cEd').onclick = () => { const v = V(); if (v.ed !== null) setFrame(v.ed); };
$('cEs').onclick = () => { const v = V(); if (v.es !== null) setFrame(v.es); };
$('bTraceEd').onclick = () => startTrace('ed');
$('bTraceEs').onclick = () => startTrace('es');
$('bUndo').onclick = () => {
  const v = V(), wasAuto = v.meta[S.which].auto;
  if (S.undo.length) v.tr[S.which] = JSON.parse(S.undo.pop());
  S.revealed = false;
  if (!v.tr[S.which].length) { dropAuto(v, S.which); S.noSnap = false; }
  updateTraceHint();
  if (wasAuto && !v.meta[S.which].auto) hint('Proposal removed. ' + $('hint').textContent);
  render();
};
$('bClear').onclick = () => { S.undo.push(JSON.stringify(V().tr[S.which])); V().tr[S.which] = []; Object.assign(V().meta[S.which], { proposal: null, snap: null, auto: false, edited: false, start: null }); S.revealed = false; S.noSnap = false; updateTraceHint(); render(); };
// Snap the freehand drawing to the border, or keep it as drawn. Flipping it re-does the last drawing if untouched.
$('cDrawSnap').onchange = e => {
  S.drawSnap = e.target.checked; store.set('drawSnap', S.drawSnap);
  const v = V(), ld = S.lastDraw;
  if (S.mode === 'trace' && ld && JSON.stringify(v.tr[S.which]) === ld.result) commitDrawing(v, ld.stroke, true);
};
$('bDone').onclick = () => {
  const v = V(), n = v.tr[S.which].length;
  if (n < 3) { hint('Needs at least 3 points. Keep tapping, or Clear to start over.'); return; }
  const other = S.which === 'ed' ? 'es' : 'ed', OT = other.toUpperCase();
  stopTraceClock(); S.mode = 'view';
  if (v.auto) v.auto[S.which] = null;          // tracing on the suggested frame accepts it
  const m = v.meta[S.which];
  if (m.auto) m.edited = !samePts(m.proposal, v.tr[S.which]);
  if (v.tr[other].length >= 3) {
    hint('Both traced. See Results below, or switch view at the top.');
  } else if (!proposeNext(S.which)) {
    hint(`Step to ${other === 'es' ? 'end-systole (smallest LV)' : 'end-diastole (largest LV)'}, tap "Use as ${OT}", then Trace ${OT}.`);
  }
  render();
};
// After the first phase's Done: follow the trace through the beat (track.js), pick the other phase's frame
// (unless the user set it), then go straight to tracing that phase with a PROPOSED outline already drawn
// (propose.js), or, if none can be proposed, the usual tap / trace. Returns false if there is nothing to follow.
function proposeNext(which) {
  const v = V(), other = which === 'ed' ? 'es' : 'ed', OT = other.toUpperCase(), WT = which.toUpperCase();
  if (!v.img || v.tr[which].length < 3 || v[which] === null) return false;
  const long = VIEWS[S.view].kind === 'long', kind = long ? 'long' : 'short';
  const userSet = v[other] !== null && !v.auto?.[other];
  busy(userSet ? `Proposing the ${OT} outline…` : `Finding ${other === 'es' ? 'end-systole (smallest LV)' : 'end-diastole (largest LV)'}…`);
  setTimeout(() => {                                     // let the message paint first
    if (V() !== v || v.stage !== 'ready' || S.mode === 'trace') { busy(); return; }   // the user moved on meanwhile
    let r = null;
    try { r = trackBeat(v.img.frames, v.img.w, v.img.h, kind, traceSeed(kind, v.tr[which], v[which], long ? null : sizeRef(v, which))); } catch { r = null; }
    const ok = r && r.ed !== null && r.es !== null && r.gate !== 'red';
    const prev = v.auto?.[other] && v[other] !== null ? v[other] : null;   // the automatic guess, if any
    let frameNote;
    if (ok) {
      const mx = Math.max(...r.smooth.filter(Number.isFinite)) || 1;
      v.curve = r.smooth.map(a => Number.isFinite(a) ? a / mx : 0);
    }
    if (userSet) frameNote = `Frame ${v[other] + 1} is the one you set.`;
    else if (ok) {
      const was = prev === null ? '' : prev === r[other] ? ', same as auto' : `, auto pick ${prev + 1}`;
      v[other] = r[other]; v.auto ||= { ed: null, es: null }; v.auto[other] = 'trace';
      frameNote = `Frame ${r[other] + 1} found from your ${WT} trace${r.gate === 'amber' ? ' (low confidence)' : ''}${was}.`;
    } else if (prev !== null) frameNote = `Frame ${prev + 1} is the automatic pick (couldn't check it).`;
    else {
      busy();
      hint(`Step to ${other === 'es' ? 'end-systole (smallest LV)' : 'end-diastole (largest LV)'}, tap "Use as ${OT}", then Trace ${OT}.`);
      return render();
    }
    v.track = { res: r, which, frame: v[which] };    // kept so a moved frame can be re-proposed
    S.revealed = false;
    startTrace(other);
    const p = proposeFor(v, other);
    busy();
    const doubt = ok && r[which] !== v[which] ? ` Check ${WT} too: frame ${r[which] + 1} looks ${which === 'ed' ? 'larger' : 'smaller'}.` : '';
    if (p.ok) {
      applyProposal(v, other, p);
      hint(`${OT} proposed${p.gate === 'green' ? '' : ' (faint wall)'}: check it, then Done (Undo removes it).${doubt} ${frameNote}`);
    } else {
      const how = $('hint').textContent.replace(/^[A-Z]{2}(: | · )/, '');
      hint(`${OT}: ${how}${doubt} ${frameNote} (No outline proposed: ${p.why}.)`);
    }
    render();
  }, 30);
  return true;
}
// Propose phase w's outline on its frame from the other phase's finished trace, using the last tracking run.
function proposeFor(v, w) {
  const from = w === 'ed' ? 'es' : 'ed', long = VIEWS[S.view].kind === 'long';
  const t = v.track && v.track.which === from && v.track.frame === v[from] ? v.track.res : null;
  try {
    return proposeOther(v.img.frames, v.img.w, v.img.h, long ? 'long' : 'short',
      { traced: v.tr[from], tracedPhase: from, tracedFrame: v[from], target: v[w], track: t, ref: long ? null : sizeRef(v, from) });
  } catch (err) { return { ok: false, why: 'error: ' + err.message }; }
}
// Put a proposal on phase w as an editable trace. Undo right after removes it (back to tap / trace).
function applyProposal(v, w, p) {
  const pts = p.points.map(q => ({ x: Math.max(0, Math.min(v.img.w - 1, q.x)), y: Math.max(0, Math.min(v.img.h - 1, q.y)) }));
  if (S.mode === 'trace' && S.which === w) { S.undo = [JSON.stringify([])]; S.noSnap = false; S.lastDraw = null; }
  v.tr[w] = pts; S.revealed = false;
  const snap = { gate: p.gate, confidence: Number.isFinite(p.confidence) ? +p.confidence.toFixed(2) : null, auto: true, from: w === 'ed' ? 'es' : 'ed', method: p.source };
  S.lastSnap = snap;
  Object.assign(v.meta[w], { proposal: pts.map(q => ({ ...q })), snap, auto: true, edited: false,
    start: { how: 'auto', gate: p.gate, conf: snap.confidence, pts: pts.map(q => ({ ...q })) } });
}
// TG SAX size prior for the snap: the equivalent radius of this view's finished trace at phase `ph`
// (null if there isn't one). Keeps the small ES loop from collapsing onto the papillary muscles.
function sizeRef(v, ph) {
  const pts = v.tr[ph];
  if (!pts || pts.length < 3) return null;
  const a = G.shortAxisProfile(pts)?.area;
  return a > 0 ? { radius: Math.sqrt(a / Math.PI), phase: ph } : null;
}
// ED/ES from a finished trace: follow the snapped border through the beat, then set the OTHER phase
// (never moves the frame the user traced). Returns false when there is no trace to start from.
// Used by More tools → Suggest ED/ES; after Done the app uses proposeNext() instead (frame + outline).
function suggestFromTrace() {
  const v = V(), which = v.tr.ed.length >= 3 && v.ed !== null ? 'ed' : v.tr.es.length >= 3 && v.es !== null ? 'es' : null;
  if (!which || !v.img) return false;
  const pts = v.tr[which], long = VIEWS[S.view].kind === 'long', other = which === 'ed' ? 'es' : 'ed', OT = other.toUpperCase();
  const seed = traceSeed(long ? 'long' : 'short', pts, v[which], long ? null : sizeRef(v, which));
  busy(`Finding ${other === 'es' ? 'end-systole (smallest LV)' : 'end-diastole (largest LV)'}…`);
  setTimeout(() => {                                     // let the message paint first
    let r = null;
    try { r = trackBeat(v.img.frames, v.img.w, v.img.h, long ? 'long' : 'short', seed); } catch { r = null; }
    busy();
    const prev = v.auto?.[other] && v[other] !== null ? v[other] : null;   // the automatic guess, if any
    if (!r || r.ed === null || r.es === null || r.gate === 'red') {
      hint('Couldn\'t follow the border. Set ED and ES by hand with "Use as".');
      return render();
    }
    const mx = Math.max(...r.smooth.filter(Number.isFinite)) || 1;
    v.curve = r.smooth.map(a => Number.isFinite(a) ? a / mx : 0);
    v[other] = r[other]; v.cur = r[other]; S.revealed = false;
    v.auto ||= { ed: null, es: null }; v.auto[other] = 'trace';     // still a suggestion until set or traced
    const low = r.gate === 'amber' ? ' (low confidence)' : '';
    const doubt = r[which] !== v[which] ? ` Check ${which.toUpperCase()} too: frame ${r[which] + 1} looks ${which === 'ed' ? 'larger' : 'smaller'}.` : '';
    const was = prev === null ? '' : prev === r[other] ? ' The automatic guess agrees.' : ` Replaces the automatic guess, frame ${prev + 1}.`;
    hint(`Suggested ${OT} frame ${r[other] + 1}${low}. Check it, then Trace ${OT}.${doubt}${was}`);
    render();
  }, 30);
  return true;
}
$('bSuggest').onclick = () => { stopPlay(); if (suggestFromTrace()) return; S.mode = 'roi'; S.roi = null; hint('Drag a box over the LV, reaching past the inner wall edges.'); render(); };
$('bCalib').onclick = () => { stopPlay(); S.mode = 'calib'; S.calibPts = []; hint('Tap two depth-scale marks a known distance apart (volumes only).'); render(); };
$('bCalibSet').onclick = () => {
  const cm = parseFloat($('calibCm').value), [a, b] = S.calibPts, px = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  if (!(cm > 0) || px < 5) { hint('Tap two points farther apart and enter a distance above 0.'); return; }
  V().k = cm / px; S.mode = 'view'; S.calibPts = []; hint('Calibrated. Volumes show once both ME views are calibrated.'); render();
};
$('bCalibCancel').onclick = () => { S.mode = 'view'; S.calibPts = []; hint(''); render(); };
$('bMotion').onclick = () => { S.showMotion = !S.showMotion; render(); };

// ---------- training sample (Phase 2, M1): zip to Files, never uploaded ----------
$('sampleSrc').value = store.get('sampleSource', 'patient');
$('sampleSrc').onchange = e => store.set('sampleSource', e.target.value);
// A random id shared by every sample of the current case (changes with New case). Never a name or MRN.
function sampleCaseId() {
  const c = store.get('case', 1);
  let sc = store.get('sampleCase', null);
  if (!sc || sc.c !== c) { sc = { c, id: randomId(8) }; store.set('sampleCase', sc); }
  return sc.id;
}
function resetSampleButton() { S.pendingSample = null; $('bSample').textContent = 'Save training sample'; }
$('bSample').onclick = async () => {
  const b = $('bSample'), report = r => hint(r === 'shared' || r === 'downloaded' ? `Training sample saved (${r === 'shared' ? 'share sheet' : 'download'}). Nothing was uploaded.`
    : r === 'cancelled' ? 'Sample not saved (cancelled).' : 'Tap "Tap again to save zip" to finish saving.');
  if (S.pendingSample) {                       // Safari needed a fresh tap to open the share sheet
    const p = S.pendingSample; resetSampleButton(); return report(await deliver(p));
  }
  const v = V();
  if (S.mode === 'trace') { hint('Tap Done to finish this trace first, then save the sample.'); return; }
  if (v.stage !== 'ready' || v.ed === null || v.es === null || v.tr.ed.length < 3 || v.tr.es.length < 3) {
    hint('Trace both ED and ES in this view first, then save the training sample.'); return;
  }
  b.disabled = true; busy('Packing sample…');
  try {
    const s = await buildSample({ viewId: S.view, view: v, caseId: sampleCaseId(),
      source: v.demo ? 'demo' : $('sampleSrc').value, meta: v.meta });
    busy();
    const r = await deliver(s);
    if (r === 'needs-tap') { S.pendingSample = s; b.textContent = 'Tap again to save zip'; }
    report(r);
  } catch (err) { busy(); hint('Could not save the sample: ' + err.message); }
  finally { b.disabled = false; }
};
// New case: new log average AND clear every view's clip and traces, then show the record/import step.
$('bNewCase').onclick = e => {
  armOrRun(e.currentTarget, 'New case', 'Tap again: clear all views', Object.values(S.v).some(hasTraces), () => {
    stopPlay(); stopTraceClock(); resetSampleButton(); resetZoom();
    if (Object.values(S.v).some(v => v.stage === 'camera')) stopCamera($('vid'));
    for (const id of Object.keys(VIEWS)) S.v[id] = blank();
    S.saved = {};
    S.mode = 'view'; S.calibPts = []; S.roi = null; S.undo = []; S.noSnap = false; S.showMotion = false; S.lastSnap = null;
    S.estimate = ''; S.revealed = false;
    store.set('case', store.get('case', 1) + 1);
    renderLog(); render(); loadHint('New case started. ');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
};
$('bClearLog').onclick = () => {
  const b = $('bClearLog');
  if (b.dataset.armed) { store.set('log', []); delete b.dataset.armed; b.textContent = 'Clear log'; renderLog(); hint('Log cleared.'); }
  else { b.dataset.armed = '1'; b.textContent = 'Tap again to clear'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'Clear log'; }, 4000); }
};
window.addEventListener('resize', () => { draw(); refitCamera($('vid')); });
document.addEventListener('keydown', e => {
  if (V().stage !== 'ready' || S.mode === 'trace' || e.target.tagName === 'INPUT') return;
  if (e.key === 'ArrowLeft') setFrame(V().cur - 1);
  if (e.key === 'ArrowRight') setFrame(V().cur + 1);
});

// Self-test hook: fill exact traces on demo clips (used by automated checks).
window.EFCALC = { Z,
  S, render,
  fillDemoTraces() {
    for (const id of Object.keys(VIEWS)) {
      const v = S.v[id]; if (!v.demo || v.stage !== 'ready') continue;
      v.ed = 0; v.es = 24; v.tr.ed = demoTrace(id, 'ed'); v.tr.es = demoTrace(id, 'es');
    }
    S.revealed = true; render();
    return compute().map(r => ({ kind: r.kind, value: +r.value.toFixed(2) }));
  },
};

// No page zoom: iOS Safari ignores user-scalable=no, so block pinch gestures directly.
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(ev, e => e.preventDefault(), { passive: false });
document.addEventListener('touchmove', e => { if (e.touches.length > 1 || (e.scale && e.scale !== 1)) e.preventDefault(); }, { passive: false });
let lastTouchEnd = 0;
document.addEventListener('touchend', e => {
  const now = Date.now();
  // Controls are protected by touch-action: manipulation, so fast repeat taps (frame stepping) still work.
  if (now - lastTouchEnd < 300 && !e.target.closest('button, input, select, textarea, label, summary, canvas')) e.preventDefault();
  lastTouchEnd = now;
}, { passive: false });

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
loadHint();
render(); renderLog(); renderAcc();
