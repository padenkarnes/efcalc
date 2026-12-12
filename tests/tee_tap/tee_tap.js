// tee_tap.js: test the ME long-axis edge snap (ml/snap_long/snapLong.js, the one wired into the app) on real
// TEE clips that the user opens from their own device. The user picks the ED and ES frames, taps hinge,
// hinge, apex; the snap places its dots; the user drags wrong dots to where they belong. Each saved result
// records what the snap did (gate, confidence, dots found) and how much the user had to correct it (dots
// moved, distance moved, single-plane EF from the snap vs from the user's corrected outline).
// Nothing leaves the device: results live in localStorage until the user downloads them as a JSON file.
import { snapLongAxis } from '../../js/snapLong.js';
import { longAxisProfile, singlePlaneVolume, ejectionFraction } from '../../js/geometry.js';

const $ = id => document.getElementById(id);
const cv = $('cv'), ctx = cv.getContext('2d');
const KEY = 'efcalc.teeTap.results.v1';
const MOVED_FRAC = 0.02;          // a dot counts as "moved" if the user moved it > 2 % of the LV length

const S = {
  media: null, kind: null, name: '', W: 640, H: 480, dur: 0,
  phase: null,                    // 'ed' | 'es' | null (null = scrubbing the clip)
  mode: 'scrub',                  // 'scrub' | 'tap' | 'edit'
  f: { ed: null, es: null },      // per phase: { t, clip, W, H, gray, img, taps, snap, pts, ms }
  drag: -1,
  results: load(),
};

function load() { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } }
function store() {
  try { localStorage.setItem(KEY, JSON.stringify(S.results)); return true; }
  catch {                         // frames can overflow storage: keep them in memory only
    try { localStorage.setItem(KEY, JSON.stringify(S.results.map(r => ({ ...r, frames: undefined })))); } catch { }
    return false;
  }
}

const vol = pts => { const p = longAxisProfile(pts); return p ? singlePlaneVolume(p) : NaN; };
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const f1 = v => Number.isFinite(v) ? v.toFixed(1) : '–';

// ---------------- media ----------------
$('file').addEventListener('change', async e => {
  const file = e.target.files[0]; if (!file) return;
  e.target.value = '';
  const url = URL.createObjectURL(file);
  S.name = file.name; $('clipName').textContent = file.name;
  if (file.type.startsWith('image/')) {
    const im = new Image(); im.src = url; await im.decode();
    S.media = im; S.kind = 'image'; S.W = im.naturalWidth; S.H = im.naturalHeight; S.dur = 0;
  } else {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.preload = 'auto'; v.src = url;
    try { await new Promise((ok, bad) => { v.onloadeddata = ok; v.onerror = () => bad(new Error('This clip could not be decoded here.')); }); }
    catch (err) { status(err.message); return; }
    S.media = v; S.kind = 'video'; S.W = v.videoWidth; S.H = v.videoHeight; S.dur = v.duration || 0;
  }
  cv.width = S.W; cv.height = S.H;
  S.phase = null; S.mode = 'scrub'; $('scrub').value = 0;
  await seek(0);
  status(S.kind === 'video' ? 'Scrub to end-diastole, then press Use as ED.' : 'Still image: press Use as ED or Use as ES, then tap hinge, hinge, apex.');
  buttons();
});

function seek(t) {
  return new Promise(ok => {
    if (S.kind !== 'video') { draw(); ok(); return; }
    const v = S.media; t = Math.max(0, Math.min(S.dur - 0.001, t));
    if (Math.abs(v.currentTime - t) < 1e-4) { draw(); ok(); return; }
    v.onseeked = () => { draw(); ok(); }; v.currentTime = t;
  });
}
const curT = () => S.kind === 'video' ? S.media.currentTime : 0;
$('scrub').addEventListener('input', e => { S.phase = null; S.mode = 'scrub'; seek(S.dur * e.target.value / 1000); buttons(); tlabel(); });
const step = d => { S.phase = null; S.mode = 'scrub'; const t = curT() + d; $('scrub').value = S.dur ? Math.round(1000 * t / S.dur) : 0; seek(t).then(tlabel); buttons(); };
$('back').onclick = () => step(-1 / 30); $('fwd').onclick = () => step(1 / 30);
function tlabel() { $('tlabel').textContent = `${curT().toFixed(2)} s`; }

// ---------------- phases ----------------
function capture(phase) {
  if (!S.media) return;
  const c = document.createElement('canvas'); c.width = S.W; c.height = S.H;
  const x = c.getContext('2d'); x.drawImage(S.media, 0, 0, S.W, S.H);
  const img = x.getImageData(0, 0, S.W, S.H), gray = new Float32Array(S.W * S.H);
  for (let i = 0; i < gray.length; i++) gray[i] = 0.299 * img.data[4 * i] + 0.587 * img.data[4 * i + 1] + 0.114 * img.data[4 * i + 2];
  S.f[phase] = { t: curT(), clip: S.name, W: S.W, H: S.H, gray, img, png: () => c.toDataURL('image/png'), taps: [], snap: null, pts: null };
  S.phase = phase; S.mode = 'tap'; draw(); buttons();
  status(`${phase.toUpperCase()}: tap the first mitral hinge.`);
}
$('setED').onclick = () => capture('ed');
$('setES').onclick = () => capture('es');
$('showED').onclick = () => show('ed');
$('showES').onclick = () => show('es');
function show(phase) { const F = S.f[phase]; if (!F) return; S.phase = phase; S.mode = F.snap ? 'edit' : 'tap'; draw(); buttons(); report(); }
$('retap').onclick = () => { const F = S.f[S.phase]; if (!F) return; F.taps = []; F.snap = null; F.pts = null; S.mode = 'tap'; draw(); buttons(); status(`${S.phase.toUpperCase()}: tap the first mitral hinge.`); };
$('reset').onclick = () => { const F = S.f[S.phase]; if (!F || !F.snap) return; F.pts = F.snap.points.map(p => ({ ...p })); draw(); report(); };

function runSnap(F) {
  const t0 = performance.now();
  F.snap = snapLongAxis(F.gray, F.W, F.H, ...F.taps);
  F.ms = performance.now() - t0;
  F.pts = F.snap.points.map(p => ({ ...p }));
}

// ---------------- pointer ----------------
function toCanvas(e) { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left) * S.W / r.width, y: (e.clientY - r.top) * S.H / r.height }; }
cv.addEventListener('pointerdown', e => {
  const F = S.phase && S.f[S.phase]; if (!F) return;
  const p = toCanvas(e);
  if (S.mode === 'tap') {
    F.taps.push(p);
    if (F.taps.length === 3) { runSnap(F); S.mode = 'edit'; report(); }
    else status(`${S.phase.toUpperCase()}: tap the ${F.taps.length === 1 ? 'second mitral hinge' : 'apex (endocardial)'}.`);
    draw(); buttons(); return;
  }
  if (S.mode === 'edit') {
    const r = cv.getBoundingClientRect(), hit = 24 * S.W / r.width;
    let best = -1, bd = hit;
    F.pts.forEach((q, k) => { const d = dist(p, q); if (d < bd) { bd = d; best = k; } });
    if (best >= 0) { S.drag = best; cv.setPointerCapture(e.pointerId); e.preventDefault(); }
  }
});
cv.addEventListener('pointermove', e => {
  if (S.drag < 0) return;
  const F = S.f[S.phase]; F.pts[S.drag] = toCanvas(e); draw(); e.preventDefault();
});
const endDrag = () => { if (S.drag >= 0) { S.drag = -1; report(); } };
cv.addEventListener('pointerup', endDrag); cv.addEventListener('pointercancel', endDrag);

// ---------------- drawing ----------------
function draw() {
  const F = S.phase && S.f[S.phase];
  if (F) ctx.putImageData(F.img, 0, 0);
  else if (S.media) ctx.drawImage(S.media, 0, 0, S.W, S.H);
  else { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cv.width, cv.height); return; }
  if (!F) return;
  const r = Math.max(3, S.W / 160), lw = Math.max(1.5, S.W / 400);
  ctx.lineWidth = lw;
  if (F.snap) {
    ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.setLineDash([4, 4]); ctx.beginPath();
    F.snap.initial.forEach((p, k) => k ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.stroke(); ctx.setLineDash([]);
    ctx.strokeStyle = '#ffd400'; ctx.beginPath(); F.pts.forEach((p, k) => k ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.closePath(); ctx.stroke();
    const L = lvLength(F);
    F.pts.forEach((p, k) => {
      const moved = dist(p, F.snap.points[k]) > MOVED_FRAC * L;
      ctx.fillStyle = moved ? '#29d3ff' : F.snap.found[k] ? '#4cd964' : '#ff9500';
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 7); ctx.fill();
    });
  }
  ctx.fillStyle = '#ff3b30';
  F.taps.forEach(p => { ctx.beginPath(); ctx.arc(p.x, p.y, r * 0.8, 0, 7); ctx.fill(); });
}
function lvLength(F) {
  const [A, B, P] = F.taps; if (!P) return NaN;
  return dist({ x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 }, P);
}

// ---------------- reporting ----------------
function status(html) { $('status').innerHTML = html; }
function phaseStats(F) {
  if (!F || !F.snap) return null;
  const L = lvLength(F), mv = F.pts.map((p, k) => dist(p, F.snap.points[k]) / L);
  const raw = F.snap.debug && F.snap.debug.rawOffsets;
  return {
    gate: F.snap.gate, confidence: F.snap.confidence, why: F.snap.debug && F.snap.debug.why || '',
    found: F.snap.found.filter(Boolean).length, nDots: F.snap.found.length,
    raysWithEdge: raw ? raw.filter(Number.isFinite).length : null, nRays: raw ? raw.length : null,
    moved: mv.filter(v => v > MOVED_FRAC).length, meanMovePct: 100 * mv.reduce((s, v) => s + v, 0) / mv.length,
    maxMovePct: 100 * Math.max(...mv), volChangePct: 100 * (vol(F.pts) / vol(F.snap.points) - 1), ms: F.ms,
  };
}
function report() {
  const F = S.phase && S.f[S.phase], s = phaseStats(F);
  if (!s) return;
  let t = `<b>${S.phase.toUpperCase()}</b>: snap gate <b class="gate-${s.gate}">${s.gate}</b> (confidence ${s.confidence.toFixed(2)}${s.why ? ', ' + s.why : ''}), `
    + `dots found ${s.found}/${s.nDots}, wall edge seen on ${s.raysWithEdge ?? '–'}/${s.nRays ?? '–'} rays. `
    + `You moved ${s.moved} dot${s.moved === 1 ? "" : "s"} (mean ${f1(s.meanMovePct)} %, max ${f1(s.maxMovePct)} % of LV length).`
    + `<br><span class="small">Green = snap found an edge, orange = snap guessed, blue = you moved it. Dashed = the starting outline from your taps.</span>`;
  const e = S.f.ed, z = S.f.es;
  if (e && e.snap && z && z.snap) {
    const efSnap = ejectionFraction(vol(e.snap.points), vol(z.snap.points)), efYou = ejectionFraction(vol(e.pts), vol(z.pts));
    t += `<br>Single-plane EF: snap ${f1(efSnap)} %, yours ${f1(efYou)} % (difference ${f1(efSnap - efYou)} points).`;
  } else t += `<br>${e && e.snap ? 'Now scrub to end-systole and press Use as ES.' : 'Now scrub to end-diastole and press Use as ED.'}`;
  status(t); buttons();
}
function buttons() {
  const F = S.phase && S.f[S.phase];
  $('setED').disabled = $('setES').disabled = !S.media;
  $('showED').disabled = !S.f.ed; $('showES').disabled = !S.f.es;
  $('showED').classList.toggle('on', S.phase === 'ed'); $('showES').classList.toggle('on', S.phase === 'es');
  $('retap').disabled = !F; $('reset').disabled = !(F && F.snap);
  $('save').disabled = !(S.f.ed && S.f.ed.snap && S.f.es && S.f.es.snap);
}

// ---------------- save / export ----------------
const round = p => ({ x: +p.x.toFixed(1), y: +p.y.toFixed(1) });
function phaseRecord(F) {
  return { clip: F.clip, t: +F.t.toFixed(3), W: F.W, H: F.H, taps: F.taps.map(round), snapPoints: F.snap.points.map(round),
    found: F.snap.found, finalPoints: F.pts.map(round), stats: phaseStats(F) };
}
$('save').onclick = () => {
  const e = S.f.ed, z = S.f.es;
  const rec = {
    n: S.results.length + 1, saved: new Date().toISOString(), view: $('view').value, quality: $('quality').value, note: $('note').value,
    ed: phaseRecord(e), es: phaseRecord(z),
    efSnap: ejectionFraction(vol(e.snap.points), vol(z.snap.points)), efFinal: ejectionFraction(vol(e.pts), vol(z.pts)),
  };
  if ($('withFrames').checked) rec.frames = { ed: e.png(), es: z.png() };
  S.results.push(rec);
  const ok = store();
  S.f = { ed: null, es: null }; S.phase = null; S.mode = 'scrub'; $('note').value = ''; $('quality').value = '';
  draw(); buttons(); table();
  status(`Saved result #${rec.n}.` + (ok ? '' : ' <b>Frames are too big to keep after this page closes: download before closing.</b>') + ' Open the next clip, or scrub to another beat.');
};
$('download').onclick = () => {
  if (!S.results.length) { status('Nothing saved yet.'); return; }
  const blob = new Blob([JSON.stringify({ kind: 'efcalc-tee-snap-test', version: 1, snap: 'ml/snap_long/snapLong.js', results: S.results }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = `tee_snap_test_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
  document.body.appendChild(a); a.click(); a.remove();
};
$('clear').onclick = () => {
  if (!S.results.length || !confirm(`Delete all ${S.results.length} saved results on this device? Download them first if you need them.`)) return;
  S.results = []; store(); table();
};
function table() {
  const tb = $('tbl').querySelector('tbody'); tb.innerHTML = '';
  for (const r of S.results) {
    const g = s => `<span class="gate-${s.gate}">${s.gate}</span> ${s.found}/${s.nDots}`;
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${r.n}</td><td>${(r.ed.clip || '').slice(0, 22)}</td><td>${r.view}</td><td>${g(r.ed.stats)}</td><td>${g(r.es.stats)}</td>`
      + `<td>${r.ed.stats.moved + r.es.stats.moved}/${r.ed.stats.nDots + r.es.stats.nDots}</td><td>${f1((r.ed.stats.meanMovePct + r.es.stats.meanMovePct) / 2)} %</td>`
      + `<td>${f1(r.efSnap)}</td><td>${f1(r.efFinal)}</td><td>${f1(r.efSnap - r.efFinal)}</td>`;
    tb.appendChild(tr);
  }
  $('count').textContent = S.results.length ? `${S.results.length} saved result(s) on this device.` : '';
}

// test hook (used by the developer check only): load a canvas as if it were an opened still image
window.__teeTapLoadCanvas = (c, name = 'test') => {
  S.media = c; S.kind = 'image'; S.name = name; S.W = c.width; S.H = c.height; S.dur = 0;
  cv.width = S.W; cv.height = S.H; $('clipName').textContent = name; S.phase = null; S.mode = 'scrub'; draw(); buttons();
};
window.__teeTap = S;
table(); buttons(); draw();
