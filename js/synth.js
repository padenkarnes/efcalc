// synth.js: synthetic "echo" clips with a known answer, for testing the app without patient data.
// LV modelled as a half prolate ellipsoid: semi-axes a (4C width), b (2C width), length L.
// Exact volume = (2/3)*pi*a*b*L, so the true EF is known.

export const DEMO = {
  ed: { a: 70, b: 64, L: 200 },
  es: { a: 48, b: 44, L: 180 },
  tg: { ed: { rx: 72, ry: 66 }, es: { rx: 46, ry: 42 } },
};
const vol = p => (2 / 3) * Math.PI * p.a * p.b * p.L;
export const DEMO_TRUTH = {
  ef: (1 - vol(DEMO.es) / vol(DEMO.ed)) * 100,
  fac: (1 - (DEMO.tg.es.rx * DEMO.tg.es.ry) / (DEMO.tg.ed.rx * DEMO.tg.ed.ry)) * 100,
};

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// Contraction phase 0 (end-diastole) .. 1 (end-systole); 60 frames per beat, systole ~40%.
function phase(f) {
  const t = (f % 60) / 60;
  return t < 0.4 ? (1 - Math.cos(Math.PI * t / 0.4)) / 2 : (1 + Math.cos(Math.PI * (t - 0.4) / 0.6)) / 2;
}

// view: 'me4c' | 'me2c' | 'tg'. Returns frames like captureFrames(), already "straightened".
export function makeDemo(view, { w = 360, h = 360, beats = 2 } = {}) {
  const rand = rng(view.length * 977 + 13);
  const tex = new Float32Array(w * h).map(() => rand());
  const frames = [], times = [], n = beats * 60;
  const apexX = w / 2, base = 70;              // transducer at top: mitral base near top, apex down
  for (let f = 0; f < n; f++) {
    const p = phase(f), g = new Uint8Array(w * h), r2 = rng(f * 31 + 7);
    const lerp = (a, b) => a + (b - a) * p;
    let rx, ry, cy;
    if (view === 'tg') {
      rx = lerp(DEMO.tg.ed.rx, DEMO.tg.es.rx); ry = lerp(DEMO.tg.ed.ry, DEMO.tg.es.ry); cy = h / 2;
    } else {
      const k = view === 'me4c' ? 'a' : 'b';
      rx = lerp(DEMO.ed[k], DEMO.es[k]); ry = lerp(DEMO.ed.L, DEMO.es.L); cy = base;
    }
    const wall = 20;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      // ultrasound fan: apex at top centre, +-40 degrees
      const ang = Math.atan2(x - w / 2, y + 20), rr = Math.hypot(x - w / 2, y + 20);
      if (Math.abs(ang) > 0.7 || rr > h + 10) { g[i] = 0; continue; }
      const dx = (x - apexX) / rx, dy = (y - cy) / ry;
      const inLA = view !== 'tg' && y < cy;     // above the base: atrium (dark) region
      const d = view === 'tg' ? Math.hypot(dx, dy) : (y >= cy ? Math.hypot(dx, dy) : 9);
      const dOut = view === 'tg' ? Math.hypot((x - apexX) / (rx + wall), (y - cy) / (ry + wall))
        : (y >= cy ? Math.hypot((x - apexX) / (rx + wall), (y - cy) / (ry + wall)) : 9);
      let v;
      if (d < 1) v = 18 + 22 * tex[i];                         // blood pool
      else if (dOut < 1) v = 120 + 110 * tex[i];               // myocardium
      else if (inLA && Math.abs(x - apexX) < rx + wall) v = 22 + 25 * tex[i];
      else v = 45 + 55 * tex[i];                               // surrounding tissue
      g[i] = Math.max(0, Math.min(255, v + (r2() - 0.5) * 30));
    }
    frames.push(g); times.push(f / 60);
  }
  return { frames, times, w, h, stats: { raw: n, unique: n, seconds: (n - 1) / 60, fps: 60 }, demo: true };
}

// Exact traces for a demo frame (used by the self-test). Long-axis: hinge -> apex -> hinge.
export function demoTrace(view, which, nPts = 24) {
  const w = 360, h = 360, cx = w / 2;
  if (view === 'tg') {
    const e = DEMO.tg[which];
    return Array.from({ length: nPts }, (_, i) => {
      const t = (i / nPts) * 2 * Math.PI;
      return { x: cx + e.rx * Math.cos(t), y: h / 2 + e.ry * Math.sin(t) };
    });
  }
  const p = DEMO[which], rx = view === 'me4c' ? p.a : p.b;
  return Array.from({ length: nPts + 1 }, (_, i) => {
    const t = Math.PI * (i / nPts);                  // 0..pi: right hinge -> apex -> left hinge
    return { x: cx + rx * Math.cos(t), y: 70 + p.L * Math.sin(t) };
  });
}
