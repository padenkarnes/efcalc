// accuracy.js: scores how well the app's automatic steps did, as a by-product of Save beat.
// Pure calculations (no page, no storage) so /tests/ can check them. Numbers only: no images, clip names or case ids.
// Data shape (kept in localStorage by main.js):
//   { v: 1, beats: [beat...], auto: { me4c: { tried, refused, reasons: { code: n } }, ... } }
//   beat = { key, day, view, ed: phase, es: phase, ef: { kind, start, final } | null, frames: { ed, es } }
//   phase = { frame, how, gate, conf, tries: [{ how, gate, conf }], w, h, n, start: [[x,y]]|null, final: [[x,y]],
//             moved, meanPct, maxPct, drags }
//   frames.ed = { auto, used } (the app's own pick and the frame finally used), or null if no automatic pick existed
import * as G from './geometry.js';

export const VERSION = 1;
export const CAP_BEATS = 400;            // oldest beats are dropped past this (each is a few hundred bytes to ~2 KB)
const MOVE_EPS = 0.25;                   // px: a dot that moved less than this counts as not moved
const r1 = x => Math.round(x * 10) / 10, r2 = x => Math.round(x * 100) / 100;
const pair = p => [r1(p.x), r1(p.y)];

export const emptyData = () => ({ v: VERSION, beats: [], auto: {} });

// How far each dot moved from the starting outline to the final dots, as % of the image's longest side.
// Returns null when there is no starting outline, or the dot count changed (dots added/deleted: no one-to-one match).
export function moveStats(start, final, w, h) {
  if (!start || !final || !start.length || start.length !== final.length) return null;
  const L = Math.max(w, h) || 1, d = start.map((p, i) => Math.hypot(p.x - final[i].x, p.y - final[i].y));
  const moved = d.filter(x => x > MOVE_EPS).length;
  return { moved, meanPct: r2(d.reduce((a, b) => a + b, 0) / d.length / L * 100), maxPct: r2(Math.max(...d) / L * 100) };
}

// EF (ME) or FAC (TG SAX) from an ED outline and an ES outline, one view. Single-plane, uncalibrated: the
// scale cancels in a ratio. Null if either outline is missing or too small to measure.
export function efFromOutlines(kind, ed, es) {
  if (!ed || !es || ed.length < 3 || es.length < 3) return null;
  let v;
  if (kind === 'long') {
    const a = G.longAxisProfile(ed), b = G.longAxisProfile(es);
    if (!a || !b) return null;
    v = G.ejectionFraction(G.singlePlaneVolume(a, 1), G.singlePlaneVolume(b, 1));
  } else {
    const a = G.shortAxisProfile(ed), b = G.shortAxisProfile(es);
    if (!a || !b) return null;
    v = G.fractionalAreaChange(a.area, b.area);
  }
  return Number.isFinite(v) ? r2(v) : null;
}

// Score one traced phase. m = the phase's meta (start = what the user was shown, tries, drags); final = dots at save.
export function scorePhase({ frame, m, final, w, h }) {
  const s = m && m.start ? m.start : null, pts = s && s.pts && s.pts.length ? s.pts : null;
  const ms = pts ? moveStats(pts, final, w, h) : null;
  return {
    frame, how: s ? s.how : 'manual', gate: s ? s.gate || null : null, conf: s && Number.isFinite(s.conf) ? r2(s.conf) : null,
    tries: ((m && m.tries) || []).map(t => ({ how: t.how, gate: t.gate, conf: Number.isFinite(t.conf) ? r2(t.conf) : null })),
    w, h, n: final.length, start: pts ? pts.map(pair) : null, final: final.map(pair),
    moved: ms ? ms.moved : null, meanPct: ms ? ms.meanPct : null, maxPct: ms ? ms.maxPct : null, drags: (m && m.drags) || 0,
  };
}

// One saved view-beat. runId says which loaded clip it is (so two beats on one clip stay two beats); never stored.
export function scoreBeat({ runId, viewId, kind, v, day }) {
  const w = v.img.w, h = v.img.h, ph = {}, st = {};
  for (const p of ['ed', 'es']) {
    ph[p] = scorePhase({ frame: v[p], m: v.meta[p], final: v.tr[p], w, h });
    st[p] = v.meta[p] && v.meta[p].start && v.meta[p].start.pts ? v.meta[p].start.pts : null;
  }
  const fin = efFromOutlines(kind, v.tr.ed, v.tr.es);
  const sta = st.ed && st.es ? efFromOutlines(kind, st.ed, st.es) : null;
  const ap = v.autoPick || {};
  const fr = p => ap[p] === null || ap[p] === undefined ? null : { auto: ap[p], used: v[p] };
  return { key: `${runId}|${viewId}|${v.ed}|${v.es}`, day, view: viewId, ed: ph.ed, es: ph.es,
    ef: fin === null ? null : { kind: kind === 'long' ? 'EF' : 'FAC', start: sta, final: fin }, frames: { ed: fr('ed'), es: fr('es') } };
}

// Add a beat; the same key (same clip, view, ED and ES frames) replaces the earlier score instead of adding another.
export function addBeat(data, beat, cap = CAP_BEATS) {
  const d = { ...data, beats: data.beats.filter(b => b.key !== beat.key) };
  d.beats.push(beat);
  if (d.beats.length > cap) d.beats = d.beats.slice(d.beats.length - cap);
  return d;
}

// Count an automatic ED/ES attempt. reason = a short code (see reasonCode) or '' when it picked frames.
export function addAutoTry(data, viewId, reason) {
  const a = { ...(data.auto || {}) }, e = { tried: 0, refused: 0, reasons: {}, ...(a[viewId] || {}) };
  e.tried++; e.reasons = { ...e.reasons };
  if (reason) { e.refused++; e.reasons[reason] = (e.reasons[reason] || 0) + 1; }
  a[viewId] = e;
  return { ...data, auto: a };
}
// Turn autoEdEs's plain-words reason into a short fixed code, so the export holds no free text.
export function reasonCode(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return 'error';
  if (/heartbeat|repeat/.test(t)) return 'no-repeat';
  if (/faint|broken|couldn't follow/.test(t)) return 'faint-border';
  if (/too short/.test(t)) return 'too-short';
  if (/nothing in the picture|no ultrasound region/.test(t)) return 'no-motion';
  if (/barely changes|uneven/.test(t)) return 'unclear-swing';
  return 'other';
}

const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const VIEW_NAMES = { me4c: 'ME 4C', me2c: 'ME 2C', tg: 'TG SAX' };

// Plain-words summary, one line per view that has data, plus an auto ED/ES line. Returns { lines, empty }.
export function summarize(data) {
  const lines = [];
  for (const id of Object.keys(VIEW_NAMES)) {
    const bs = data.beats.filter(b => b.view === id);
    if (!bs.length) continue;
    const phases = bs.flatMap(b => [b.ed, b.es]);
    const means = phases.map(p => p.meanPct).filter(Number.isFinite);
    const efd = bs.filter(b => b.ef && b.ef.start !== null && b.ef.start !== undefined).map(b => Math.abs(b.ef.final - b.ef.start));
    const tries = phases.flatMap(p => p.tries || []);
    const red = tries.filter(t => t.gate === 'red').length;
    const parts = [`${bs.length} beat${bs.length > 1 ? 's' : ''}`];
    parts.push(means.length ? `average dot moved ${r1(mean(means))}%` : 'no starting outline to compare');
    if (efd.length) parts.push(`${bs[0].ef.kind === 'FAC' ? 'FAC' : 'EF'} changed by ${r1(mean(efd))} point${r1(mean(efd)) === 1 ? '' : 's'}`);
    if (tries.length) parts.push(`snap rejected ${red} of ${tries.length}`);
    lines.push(`${VIEW_NAMES[id]}: ${parts.join(', ')}`);
  }
  const a = Object.values(data.auto || {}), tried = a.reduce((s, x) => s + (x.tried || 0), 0), refused = a.reduce((s, x) => s + (x.refused || 0), 0);
  const off = p => data.beats.map(b => b.frames && b.frames[p]).filter(Boolean).map(f => Math.abs(f.used - f.auto));
  const eo = off('ed'), so = off('es');
  if (tried || eo.length || so.length) {
    const bits = [];
    if (tried) bits.push(`refused ${refused} of ${tried} clip${tried > 1 ? 's' : ''}`);
    if (eo.length) bits.push(`ED pick ${r1(mean(eo))} frame${r1(mean(eo)) === 1 ? '' : 's'} off the frame you used (${eo.length} beat${eo.length > 1 ? 's' : ''})`);
    if (so.length) bits.push(`ES pick ${r1(mean(so))} frame${r1(mean(so)) === 1 ? '' : 's'} off (${so.length} beat${so.length > 1 ? 's' : ''})`);
    lines.push(`Auto ED/ES: ${bits.join(', ')}`);
  }
  return { lines, empty: !lines.length };
}

// The export: the data as it is kept, minus the internal key. Numbers and fixed codes only.
export function buildExport(data, appVersion) {
  return { format: 'efcalc-accuracy/1', appVersion, beats: data.beats.map(({ key, ...b }) => b), auto: data.auto || {} };
}

// Read stored data defensively (anything odd gives an empty record rather than a crash).
export function cleanData(x) {
  return x && x.v === VERSION && Array.isArray(x.beats) ? { v: VERSION, beats: x.beats, auto: x.auto && typeof x.auto === 'object' ? x.auto : {} } : emptyData();
}
