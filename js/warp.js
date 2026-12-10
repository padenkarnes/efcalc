// warp.js: perspective correction (homography) for a filmed monitor.
// Quad corner order everywhere: top-left, top-right, bottom-right, bottom-left.

function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-12) throw new Error('Corners are degenerate');
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

// 3x3 homography (row-major, 9 values) mapping src[i] -> dst[i].
export function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i], { x: u, y: v } = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  return [...solve(A, b), 1];
}

export function applyH(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return { x: (H[0] * x + H[1] * y + H[2]) / w, y: (H[3] * x + H[4] * y + H[5]) / w };
}

// Output size that keeps the quad's apparent aspect ratio, longest side = maxSide.
export function rectSize(q, maxSide = 480) {
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const w = (d(q[0], q[1]) + d(q[3], q[2])) / 2, h = (d(q[0], q[3]) + d(q[1], q[2])) / 2;
  const s = maxSide / Math.max(w, h);
  return { w: Math.max(16, Math.round(w * s)), h: Math.max(16, Math.round(h * s)) };
}

// Bilinear inverse warp of a grayscale frame. Hinv maps output pixel -> source pixel.
export function warpGray(src, sw, sh, Hinv, dw, dh) {
  const out = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const w = Hinv[6] * x + Hinv[7] * y + Hinv[8];
      const sx = (Hinv[0] * x + Hinv[1] * y + Hinv[2]) / w;
      const sy = (Hinv[3] * x + Hinv[4] * y + Hinv[5]) / w;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      if (x0 < 0 || y0 < 0 || x0 >= sw - 1 || y0 >= sh - 1) continue;
      const fx = sx - x0, fy = sy - y0, i = y0 * sw + x0;
      const top = src[i] + (src[i + 1] - src[i]) * fx;
      const bot = src[i + sw] + (src[i + sw + 1] - src[i + sw]) * fx;
      out[y * dw + x] = top + (bot - top) * fy;
    }
  }
  return out;
}

// Straighten every frame. Yields to the UI between frames so progress can render.
export async function warpAll(frames, sw, sh, quad, maxSide, onProgress) {
  const { w, h } = rectSize(quad, maxSide);
  const Hinv = homography([{ x: 0, y: 0 }, { x: w - 1, y: 0 }, { x: w - 1, y: h - 1 }, { x: 0, y: h - 1 }], quad);
  const out = [];
  for (let i = 0; i < frames.length; i++) {
    out.push(warpGray(frames[i], sw, sh, Hinv, w, h));
    if (i % 8 === 7) { onProgress?.(i + 1, frames.length); await new Promise(r => setTimeout(r)); }
  }
  return { frames: out, w, h };
}
