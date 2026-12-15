// sample.js: "Save training sample" (Phase 2, milestone M1). Packs one view's straightened ED/ES frames
// and its trace dots into a zip, in the format of ml/LABEL_FORMAT.md. Nothing is uploaded: the zip goes
// to the share sheet (Save to Files) or a download, by the user's own tap.
import { pngGray, zipStore } from './zip.js';

export const APP_VERSION = 'efcalc-v27';          // keep equal to CACHE in sw.js (the coordinator bumps both)
export const SAMPLE_FORMAT = 'efcalc-sample/1';
export const NEIGHBOR_OFFSETS = [-2, -1, 1, 2];    // extra unlabelled frames around ED and ES (context for the model)

export function randomId(n = 10) {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789', b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return Array.from(b, x => abc[x % abc.length]).join('');
}

const r2 = x => Math.round(x * 100) / 100;
const samePts = (a, b) => a.length === b.length && a.every((p, i) => Math.abs(p.x - b[i].x) < 1e-6 && Math.abs(p.y - b[i].y) < 1e-6);

// view: S.v[id]; meta: per-phase { proposal, snap, drags, seconds } (see main.js). Returns { name, blob, sample }.
export async function buildSample({ viewId, view, caseId, source, meta }) {
  const img = view.img, n = img.frames.length, sampleId = randomId();
  const files = [], frames = [];
  const fps = view.raw?.stats?.fps;
  for (const phase of ['ed', 'es']) {
    const key = `${viewId}-${phase}`, fi = view[phase], pts = view.tr[phase], m = meta?.[phase] || {};
    files.push({ name: `${key}.png`, data: await pngGray(img.frames[fi], img.w, img.h) });
    const neighbors = [];
    for (const off of NEIGHBOR_OFFSETS) {
      const j = fi + off;
      if (j < 0 || j >= n) continue;
      const name = `${key}-${off < 0 ? "m" : "p"}${Math.abs(off)}.png`;
      files.push({ name, data: await pngGray(img.frames[j], img.w, img.h) });
      neighbors.push({ image: name, offset: off, frameIndex: j });
    }
    const prop = m.proposal || null;
    frames.push({
      key, image: `${key}.png`, width: img.w, height: img.h, view: viewId, phase, frameIndex: fi,
      clipFps: Number.isFinite(fps) ? r2(fps) : null,
      points: pts.map(p => [r2(p.x), r2(p.y)]),
      origin: !prop ? 'manual' : samePts(prop, pts) ? 'proposal-unedited' : 'proposal-edited',
      proposalPoints: prop ? prop.map(p => [r2(p.x), r2(p.y)]) : null,
      drags: m.drags || 0,
      secondsToTrace: r2(m.seconds || 0),
      snap: m.snap || null,
      autoProposed: !!m.auto,
      neighbors,
    });
  }
  const sample = {
    format: SAMPLE_FORMAT, sampleId, caseId, source, appVersion: APP_VERSION,
    createdUtc: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), frames,
  };
  files.unshift({ name: 'sample.json', data: new TextEncoder().encode(prettyJson(sample)) });
  const name = `efcalc-sample-${sampleId}.zip`;
  return { name, blob: new Blob([zipStore(files)], { type: 'application/zip' }), sample };
}

// Hand the zip to the user: the iOS share sheet ("Save to Files") if it can take files, else a download.
// Returns 'shared' | 'downloaded' | 'cancelled' | 'needs-tap' (Safari dropped the tap: call again from a tap).
export async function deliver({ name, blob }) {
  const file = typeof File === 'function' ? new File([blob], name, { type: blob.type || 'application/zip' }) : null;
  if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return 'shared'; }
    catch (err) {
      if (err.name === 'AbortError') return 'cancelled';
      if (err.name === 'NotAllowedError') return 'needs-tap';
      // anything else: fall back to a download
    }
  }
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return 'downloaded';
}

// Indented JSON, but each [x, y] pair kept on one line so the file stays readable.
function prettyJson(o) {
  return JSON.stringify(o, null, 1).replace(/\[\s+(-?[\d.e+-]+),\s+(-?[\d.e+-]+)\s+\]/g, '[$1, $2]');
}
