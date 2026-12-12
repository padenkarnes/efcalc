// propose.js: propose the OTHER phase's outline (ES from the ED trace, or ED from the ES trace). No AI, no DOM.
// After the user finishes one phase, main.js has already run trackBeat (track.js), which snaps the traced border
// on every frame of the loop. This turns that into a ready, editable trace on the other phase's frame, or
// declines (ok: false) so the app falls back to "tap / trace it yourself".
//
// Methods (opts.method), compared on the synthetic benches in ml/propose/ (see README there):
//   'track'  : the outline trackBeat already snapped on the target frame (the default: as accurate as 'resnap'
//              and as today's tap-snap on that frame, and costs nothing extra)
//   'resnap' : run the view's snap again on the target frame, seeded from the tracked position
//              (TG: tracked loop centroid + size prior from the traced loop; ME: tracked outline's hinges + apex)
//   'direct' : no tracking: snap the target frame seeded from the TRACED frame's position. Fine in TG; poor in
//              ME (ES volume error 17% vs 5-7%), because the mitral annulus moves between ED and ES.
// 'auto' (default): 'track' when the target frame snapped during tracking; else TG 'direct', ME declines.
//
// Declines when: the snap on the target frame is red, the outline has too few points, or its size is implausible
// next to the traced loop (an ES proposal larger than the ED trace, an ED proposal smaller than the ES trace, or a
// change of more than ~90% of the area): a wrong-size outline is worse than none.
import { snapShortAxis } from './snap.js';
import { snapLongAxis } from './snapLong.js';

export function polyArea(pts) {
  let s = 0;
  for (let i = 0, n = pts.length; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; s += a.x * b.y - b.x * a.y; }
  return Math.abs(s) / 2;
}
function centroid(pts) {
  let A = 0, x = 0, y = 0;
  for (let i = 0, n = pts.length; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n], c = a.x * b.y - b.x * a.y; A += c; x += (a.x + b.x) * c; y += (a.y + b.y) * c; }
  if (Math.abs(A) < 1e-9) return { x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length };
  return { x: x / (3 * A), y: y / (3 * A) };
}
// ME: hinge A, hinge B (first and last dot) and the apex (the dot farthest from the annulus midpoint).
export function longLandmarks(pts) {
  const A = pts[0], B = pts[pts.length - 1], M = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 };
  const apex = pts.reduce((a, q) => Math.hypot(q.x - M.x, q.y - M.y) > Math.hypot(a.x - M.x, a.y - M.y) ? q : a);
  return { hingeA: A, hingeB: B, apex };
}
// The trackBeat seed for a finished trace (same as main.js used before this module existed).
export function traceSeed(kind, pts, frame, ref = null) {
  if (kind === 'long') return { frame, ...longLandmarks(pts) };
  return { frame, center: centroid(pts), ...(ref ? { ref } : {}) };
}

/**
 * proposeOther(frames, w, h, kind, o) -> { ok, points, gate, confidence, source, why }
 *   kind: 'long' | 'short'. o = { traced: points of the finished trace, tracedPhase: 'ed' | 'es', tracedFrame,
 *   target: frame index to propose on, track: trackBeat result (optional), ref: TG size prior { radius, phase }
 *   from the traced loop (optional), method: 'auto' | 'track' | 'resnap' | 'direct' }
 */
export function proposeOther(frames, w, h, kind, o) {
  const { traced, tracedPhase, target, track = null, ref = null } = o;
  const method = o.method || 'auto';
  const no = why => ({ ok: false, points: [], gate: 'red', confidence: 0, source: null, why });
  if (!traced || traced.length < 3 || !Number.isInteger(target) || target < 0 || target >= frames.length) return no('no trace or frame');
  const tracked = track && track.outlines && track.outlines[target] && track.gates[target] !== 'red' ? track.outlines[target] : null;
  // auto: the tracked outline; without one, TG snaps the frame from the traced centre (as good on the bench),
  // ME declines (the annulus moves ~20% of the length between ED and ES, so the traced hinges are wrong there).
  const m = method === 'auto' ? (tracked ? 'track' : kind === 'short' ? 'direct' : null) : method;
  if (!m || ((m === 'track' || m === 'resnap') && !tracked)) return no('the border could not be followed to that frame');
  let pts = null, gate = 'red', confidence = 0;
  const g = frames[target];
  if (m === 'track') { pts = tracked.map(p => ({ x: p.x, y: p.y })); gate = track.gates[target]; confidence = NaN; }
  else if (kind === 'short') {
    const c = m === 'resnap' ? centroid(tracked) : centroid(traced);
    const r = snapShortAxis(g, w, h, c, ref ? { ref } : {});
    pts = r.points; gate = r.gate; confidence = r.confidence;
  } else {
    const L = longLandmarks(m === 'resnap' ? tracked : traced);
    const r = snapLongAxis(g, w, h, L.hingeA, L.hingeB, L.apex);
    pts = r.points; gate = r.gate; confidence = r.confidence;
  }
  if (gate === 'red' || !pts || pts.length < 3) return no('the snap could not find the border on that frame');
  // Size sanity against the traced loop (ME: outline closed across the annulus, as track.js measures it).
  const a0 = polyArea(traced), a1 = polyArea(pts), ratio = a1 / (a0 || 1);
  const toEs = tracedPhase === 'ed';
  if (toEs ? (ratio > 1.03 || ratio < 0.1) : (ratio < 0.97 || ratio > 10)) return no(`implausible size (${(ratio * 100).toFixed(0)}% of the traced loop)`);
  return { ok: true, points: pts, gate, confidence, source: m, why: '' };
}
