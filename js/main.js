// main.js: EF Calc Phase 1 UI. Import or film a clip, straighten it, pick ED/ES, trace, compute.
import * as G from './geometry.js';
import { warpAll } from './warp.js';
import { loadClip, startCamera, stopCamera, captureFrames } from './capture.js';
import { motionMap, movingBox, sharpness, clippedFraction, roiCurve, suggestEdEs } from './quality.js';
import { makeDemo, demoTrace, DEMO_TRUTH } from './synth.js';

const $ = id => document.getElementById(id);
const VIEWS = {
  me4c: { label: 'ME 4C', kind: 'long', angle: '0–10° (to ~20° to drop the LVOT)' },
  me2c: { label: 'ME 2C', kind: 'long', angle: '80–100°' },
  tg:   { label: 'TG SAX', kind: 'short', angle: '0–20°, mid-papillary' },
};
const blank = () => ({ stage: 'empty', raw: null, quad: null, img: null, cur: 0, ed: null, es: null,
  tr: { ed: [], es: [] }, k: null, demo: false, curve: null, motion: null, stats: '' });

const store = {
  get(k, d) { try { const v = localStorage.getItem('efcalc.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('efcalc.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

const S = {
  view: 'me4c', sex: store.get('sex', ''), v: { me4c: blank(), me2c: blank(), tg: blank() },
  mode: 'view', which: 'ed', drag: null, pointer: null, showMotion: false, calibPts: [], roi: null,
  estimate: '', revealed: false, playTimer: null,
};
const V = () => S.v[S.view];

// ---------- canvas ----------
const cv = $('cv'), ctx = cv.getContext('2d');
const off = document.createElement('canvas'), offCtx = off.getContext('2d');
let imgData = null, fit = { s: 1, w: 1, h: 1 };

function currentImage() {
  const v = V();
  if (v.stage === 'quad' && v.raw) return { g: v.raw.frames[Math.min(v.cur, v.raw.frames.length - 1)], w: v.raw.w, h: v.raw.h };
  if (v.stage === 'ready' && v.img) return { g: v.img.frames[v.cur], w: v.img.w, h: v.img.h };
  return null;
}

function draw() {
  const im = currentImage();
  const v = V();
  $('emptyMsg').hidden = v.stage !== 'empty';
  cv.hidden = !im;
  if (!im) return;
  const cssW = cv.parentElement.clientWidth, s = cssW / im.w, cssH = im.h * s, dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
    cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr); cv.style.height = cssH + 'px';
  }
  fit = { s, w: im.w, h: im.h };
  if (off.width !== im.w || off.height !== im.h || !imgData) { off.width = im.w; off.height = im.h; imgData = offCtx.createImageData(im.w, im.h); }
  const d = imgData.data;
  for (let i = 0, j = 0; i < im.g.length; i++, j += 4) { const g = im.g[i]; d[j] = d[j + 1] = d[j + 2] = g; d[j + 3] = 255; }
  offCtx.putImageData(imgData, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, 0, 0, cssW, cssH);
  const P = p => ({ x: p.x * s, y: p.y * s });

  if (v.stage === 'quad' && v.quad) {
    ctx.strokeStyle = '#3fd68a'; ctx.lineWidth = 2; ctx.beginPath();
    v.quad.forEach((p, i) => { const q = P(p); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); });
    ctx.closePath(); ctx.stroke();
    v.quad.forEach(p => dot(P(p), 11, 'rgba(63,214,138,.35)', '#3fd68a'));
  }
  if (v.stage === 'ready') {
    if (S.showMotion && v.motion) drawMotion(v.motion, s);
    for (const w of ['ed', 'es']) {
      const active = S.mode === 'trace' && S.which === w;
      if (active || v[w] === v.cur) drawTrace(v.tr[w], w, P, active);
    }
    if (S.mode === 'calib') S.calibPts.forEach(p => dot(P(p), 7, '#fff', '#000'));
    if (S.mode === 'roi' && S.roi) {
      ctx.strokeStyle = '#fff'; ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5;
      ctx.strokeRect(S.roi.x0 * s, S.roi.y0 * s, (S.roi.x1 - S.roi.x0) * s, (S.roi.y1 - S.roi.y0) * s);
      ctx.setLineDash([]);
    }
  }
  if (S.drag && S.pointer) drawLoupe(S.pointer, s, cssW);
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

function drawMotion(mm, s) {
  ctx.fillStyle = 'rgba(255,60,60,0.35)';
  let mx = 0; for (const x of mm.m) if (x > mx) mx = x;
  for (let y = 0; y < mm.mh; y++) for (let x = 0; x < mm.mw; x++) {
    if (mm.m[y * mm.mw + x] > mx * 0.25) ctx.fillRect(x * mm.step * s, y * mm.step * s, mm.step * s + 0.5, mm.step * s + 0.5);
  }
}

function drawLoupe(p, s, cssW) {
  const R = 60, Z = 3, cx = p.x * s < cssW / 2 ? cssW - R - 8 : R + 8, cy = R + 8;
  ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
  ctx.fillStyle = '#000'; ctx.fillRect(cx - R, cy - R, 2 * R, 2 * R);
  const sw = (2 * R) / (s * Z);
  ctx.drawImage(off, p.x - sw / 2, p.y - sw / 2, sw, sw, cx - R, cy - R, 2 * R, 2 * R);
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
    const v = V(); if (!v.img) return;
    const r = tl.getBoundingClientRect(), n = v.img.frames.length;
    setFrame(Math.round(((ev.clientX - r.left - 6) / (r.width - 12)) * (n - 1)));
  };
  seek(e); tl.setPointerCapture(e.pointerId); tl.onpointermove = seek;
  tl.onpointerup = () => { tl.onpointermove = null; };
});

// ---------- pointer on the image ----------
const toImg = e => { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left) / fit.s, y: (e.clientY - r.top) / fit.s }; };
const near = (pts, p, px) => {
  let best = -1, bd = px / fit.s;
  pts.forEach((q, i) => { const d = Math.hypot(q.x - p.x, q.y - p.y); if (d < bd) { bd = d; best = i; } });
  return best;
};
const clampImg = p => ({ x: Math.max(0, Math.min(fit.w - 1, p.x)), y: Math.max(0, Math.min(fit.h - 1, p.y)) });

cv.addEventListener('pointerdown', e => {
  stopPlay();
  const v = V(), p = toImg(e);
  cv.setPointerCapture(e.pointerId);
  if (v.stage === 'quad') {
    const i = near(v.quad, p, 36);
    if (i >= 0) S.drag = { kind: 'quad', i };
  } else if (S.mode === 'trace') {
    const pts = v.tr[S.which], i = near(pts, p, 26);
    S.drag = i >= 0 ? { kind: 'pt', i, moved: false } : { kind: 'add', start: p, moved: false };
  } else if (S.mode === 'roi') {
    S.roi = { x0: p.x, y0: p.y, x1: p.x, y1: p.y }; S.drag = { kind: 'roi' };
  } else if (S.mode === 'calib') {
    if (S.calibPts.length < 2) S.calibPts.push(clampImg(p));
    if (S.calibPts.length === 2) { $('calibRow').hidden = false; hint('Enter the distance between the two points.'); }
  }
  S.pointer = p; draw();
});
cv.addEventListener('pointermove', e => {
  if (!S.drag) return;
  const v = V(), p = clampImg(toImg(e));
  S.pointer = p;
  if (S.drag.kind === 'quad') v.quad[S.drag.i] = p;
  else if (S.drag.kind === 'pt') { v.tr[S.which][S.drag.i] = p; S.drag.moved = true; S.revealed = false; }
  else if (S.drag.kind === 'add') { if (Math.hypot(p.x - S.drag.start.x, p.y - S.drag.start.y) * fit.s > 8) S.drag.moved = true; }
  else if (S.drag.kind === 'roi') { S.roi.x1 = p.x; S.roi.y1 = p.y; }
  draw();
});
cv.addEventListener('pointerup', e => {
  const v = V(), d = S.drag;
  S.drag = null; S.pointer = null;
  if (!d) return draw();
  if (d.kind === 'add' && !d.moved) { v.tr[S.which].push(clampImg(toImg(e))); S.revealed = false; updateTraceHint(); }
  if (d.kind === 'roi') finishRoi();
  render();
});

// ---------- flow ----------
function hint(t) { $('hint').textContent = t || ''; }
function busy(t) { $('busy').hidden = !t; $('busyText').textContent = t || ''; }

async function afterCapture(raw) {
  const v = V();
  v.raw = raw; v.stage = 'quad'; v.cur = 0; v.img = null; v.tr = { ed: [], es: [] }; v.ed = v.es = null; v.curve = null; v.k = null;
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
  v.stage = 'ready'; v.cur = 0; v.tr = { ed: [], es: [] }; v.ed = v.es = null; v.curve = null; v.k = null; S.mode = 'view';
  v.motion = motionMap(v.img.frames, v.img.w, v.img.h);
  const st = raw.stats, f0 = v.img.frames[0];
  v.stats = `${st.unique} unique frames of ${st.raw} captured${st.missed ? ` (${st.missed} skipped by the phone)` : ''} · ${st.fps.toFixed(0)} fps effective · ${st.seconds.toFixed(1)} s · ` +
    `sharpness ${sharpness(f0, v.img.w, v.img.h).toFixed(0)} · glare ${(clippedFraction(f0) * 100).toFixed(1)}%`;
  if (st.fps && st.fps < 25) hint(`Only ${st.fps.toFixed(0)} distinct frames per second: ED/ES timing will be coarse. Film at 60 fps if you can.`);
  else hint('Step to end-diastole and tap "Set ED here", then to end-systole and "Set ES here". Or try More tools → Suggest ED/ES.');
  render();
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
  S.playTimer = setInterval(() => { v.cur = (v.cur + 1) % v.img.frames.length; draw(); updateFrameLabel(); }, 1000 / fps);
  render();
}

function startTrace(which) {
  const v = V();
  stopPlay();
  if (v[which] === null) v[which] = v.cur;
  v.cur = v[which];
  S.mode = 'trace'; S.which = which;
  updateTraceHint(); render();
}
function updateTraceHint() {
  const v = V(), n = v.tr[S.which].length, ph = S.which.toUpperCase();
  if (VIEWS[S.view].kind === 'long') {
    hint(n === 0 ? `${ph}: tap one mitral annulus hinge point first.`
      : n < 3 ? `${ph}: keep tapping along the endocardium toward the apex (trabeculae inside the cavity).`
      : `${ph}: continue around the apex and finish ON the other hinge point, then Done. Drag any dot to adjust.`);
  } else {
    hint(n < 3 ? `${ph}: tap around the endocardial border, papillary muscles inside the cavity.` : `${ph}: keep going around, then Done. Drag any dot to adjust.`);
  }
}

function finishRoi() {
  const v = V(), r = S.roi;
  S.mode = 'view';
  if (!r || Math.abs(r.x1 - r.x0) < 8 || Math.abs(r.y1 - r.y0) < 8) { hint('Box too small. Try again.'); return; }
  const curve = roiCurve(v.img.frames, v.img.w, r), sug = suggestEdEs(curve);
  v.curve = sug ? sug.curve : curve;
  if (!sug) { hint('No clear beat in that box. Make the box bigger so it covers where the walls move, or set ED and ES by hand.'); return; }
  v.ed = sug.ed; v.es = sug.es; v.cur = sug.ed;
  hint(`Suggested ED frame ${sug.ed + 1} and ES frame ${sug.es + 1} (largest and smallest blood pool in the box). Check them: step ±1 frame and re-set if needed.`);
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
    out.push({ kind: 'Biplane EF', value: G.ejectionFraction(edv, esv), cat: true,
      extra: cal ? `EDV ${edv.toFixed(0)} mL · ESV ${esv.toFixed(0)} mL` : 'Volumes hidden until both views are depth-calibrated. EF assumes both clips were filmed at the same zoom and depth.',
      warn: mm > 0.1 ? `ED long axes differ by ${(mm * 100).toFixed(0)}% (app heuristic; the guideline sets no limit). Check for apical foreshortening.` : '' });
  }
  for (const [id, p] of [['me4c', p4], ['me2c', p2]]) if (p) {
    const k = p.k || 1;
    out.push({ kind: `${VIEWS[id].label} single-plane EF`, value: G.ejectionFraction(G.singlePlaneVolume(p.ed, k), G.singlePlaneVolume(p.es, k)), cat: false, extra: '', warn: '' });
  }
  if (pt) out.push({ kind: 'TG SAX FAC', value: G.fractionalAreaChange(pt.ed.area, pt.es.area), cat: false,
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
  h += '<div class="row"><button class="btn primary" id="bSave">Save this beat</button></div>';
  el.innerHTML = h;
  $('bSave').onclick = () => saveBeat(res);
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- log (numbers only) ----------
function saveBeat(res) {
  const log = store.get('log', []), caseId = store.get('case', 1), now = new Date();
  const t = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  for (const r of res) if (Number.isFinite(r.value)) log.push({ c: caseId, t, kind: r.kind, v: +r.value.toFixed(2),
    est: S.estimate === '' || !r.kind.includes('EF') ? null : +S.estimate });
  store.set('log', log);
  hint('Saved. Measure another beat for the average.');
  renderLog();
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

// ---------- render ----------
function updateFrameLabel() {
  const v = V(); if (!v.img) return;
  const n = v.img.frames.length, t = v.raw?.times?.[v.cur];
  $('frameLbl').textContent = `Frame ${v.cur + 1} / ${n}${Number.isFinite(t) ? ` · ${t.toFixed(2)} s` : ''}${v.cur === v.ed ? ' · ED' : ''}${v.cur === v.es ? ' · ES' : ''}`;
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
  if (v.stage === 'ready') {
    $('scrub').max = v.img.frames.length - 1;
    updateFrameLabel();
    $('bPlay').textContent = S.playTimer ? '❚❚' : '▶';
    $('cEd').textContent = v.ed === null ? 'ED –' : `ED: frame ${v.ed + 1}`;
    $('cEs').textContent = v.es === null ? 'ES –' : `ES: frame ${v.es + 1}`;
    $('traceStart').hidden = S.mode === 'trace';
    $('traceTools').hidden = S.mode !== 'trace';
    $('bTraceEd').textContent = v.tr.ed.length ? 'Edit ED trace' : 'Trace ED';
    $('bTraceEs').textContent = v.tr.es.length ? 'Edit ES trace' : 'Trace ES';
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
  stopPlay(); S.view = b.dataset.v; S.mode = 'view'; S.calibPts = [];
  hint(V().stage === 'empty' ? `Load a ${VIEWS[S.view].label} clip (${VIEWS[S.view].angle}).` : '');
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
const restart = () => { stopPlay(); S.v[S.view] = blank(); S.mode = 'view'; S.revealed = false; hint(''); render(); };
$('bRestart1').onclick = restart; $('bRestart2').onclick = restart;
$('bCorners').onclick = () => { const v = V(); stopPlay(); v.stage = 'quad'; v.cur = 0; S.mode = 'view'; hint('Adjust the corners. Straightening again clears this view\'s traces.'); render(); };

$('scrub').oninput = e => { stopPlay(); setFrame(+e.target.value); };
$('bPrev').onclick = () => { stopPlay(); setFrame(V().cur - 1); };
$('bNext').onclick = () => { stopPlay(); setFrame(V().cur + 1); };
$('bPlay').onclick = togglePlay;
$('bSetEd').onclick = () => { const v = V(); v.ed = v.cur; S.revealed = false; if (v.tr.ed.length) hint('ED moved. Check the ED trace still fits this frame.'); render(); };
$('bSetEs').onclick = () => { const v = V(); v.es = v.cur; S.revealed = false; if (v.tr.es.length) hint('ES moved. Check the ES trace still fits this frame.'); render(); };
$('cEd').onclick = () => { const v = V(); if (v.ed !== null) setFrame(v.ed); };
$('cEs').onclick = () => { const v = V(); if (v.es !== null) setFrame(v.es); };
$('bTraceEd').onclick = () => startTrace('ed');
$('bTraceEs').onclick = () => startTrace('es');
$('bUndo').onclick = () => { V().tr[S.which].pop(); S.revealed = false; updateTraceHint(); render(); };
$('bClear').onclick = () => { V().tr[S.which] = []; S.revealed = false; updateTraceHint(); render(); };
$('bDone').onclick = () => {
  const n = V().tr[S.which].length;
  S.mode = 'view';
  hint(n < 3 ? 'That trace needs at least 3 points.' : (V().tr.ed.length >= 3 && V().tr.es.length >= 3 ? 'Both traces done for this view.' : 'Now trace the other phase.'));
  render();
};
$('bSuggest').onclick = () => { stopPlay(); S.mode = 'roi'; S.roi = null; hint('Drag a box over the LV that reaches past the inner edge of the walls (where they move).'); render(); };
$('bCalib').onclick = () => { stopPlay(); S.mode = 'calib'; S.calibPts = []; hint('Tap two marks on the depth scale a known distance apart (for volumes only; EF does not need this).'); render(); };
$('bCalibSet').onclick = () => {
  const cm = parseFloat($('calibCm').value), [a, b] = S.calibPts, px = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  if (!(cm > 0) || px < 5) { hint('Tap two points farther apart and enter a distance above 0.'); return; }
  V().k = cm / px; S.mode = 'view'; S.calibPts = []; hint('Calibrated. Volumes show once both ME views are calibrated.'); render();
};
$('bCalibCancel').onclick = () => { S.mode = 'view'; S.calibPts = []; hint(''); render(); };
$('bMotion').onclick = () => { S.showMotion = !S.showMotion; render(); };
$('bNewCase').onclick = () => { store.set('case', store.get('case', 1) + 1); S.estimate = ''; S.revealed = false; renderLog(); renderResults(); hint('New case started.'); };
$('bClearLog').onclick = () => {
  const b = $('bClearLog');
  if (b.dataset.armed) { store.set('log', []); delete b.dataset.armed; b.textContent = 'Clear log'; renderLog(); hint('Log cleared.'); }
  else { b.dataset.armed = '1'; b.textContent = 'Tap again to clear'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'Clear log'; }, 4000); }
};
window.addEventListener('resize', () => draw());
document.addEventListener('keydown', e => {
  if (V().stage !== 'ready' || e.target.tagName === 'INPUT') return;
  if (e.key === 'ArrowLeft') setFrame(V().cur - 1);
  if (e.key === 'ArrowRight') setFrame(V().cur + 1);
});

// Self-test hook: fill exact traces on demo clips (used by automated checks).
window.EFCALC = {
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
hint(`Load a ${VIEWS[S.view].label} clip (${VIEWS[S.view].angle}).`);
render(); renderLog();
