// mp4times.js: read the time of every video frame from an MP4 / MOV file's index (the "moov" box). No DOM.
// A <video> element does not say what the frame rate is, so the importer needs this to seek to each frame.
//
// mp4FrameTimes(blob) -> [{ t, d }] sorted by t (start and length of each frame, seconds on the <video>
// timeline), or null when the file is another format, fragmented, or unreadable.

const str = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
const u64 = (v, o) => v.getUint32(o) * 4294967296 + v.getUint32(o + 4);

// Header of the box at offset o: { type, head (header bytes), size (whole box) }.
function header(v, o, left) {
  let size = v.getUint32(o), head = 8;
  if (size === 1) { size = u64(v, o + 8); head = 16; } else if (size === 0) size = left;
  return { type: str(v, o + 4), head, size };
}

// Child boxes of a box body [from, to).
function boxes(v, from, to) {
  const out = [];
  for (let o = from; o + 8 <= to;) {
    const b = header(v, o, to - o);
    if (b.size < b.head || o + b.size > to) break;
    out.push({ type: b.type, from: o + b.head, to: o + b.size });
    o += b.size;
  }
  return out;
}
const child = (v, box, ...path) => path.reduce((b, type) => b && boxes(v, b.from, b.to).find(c => c.type === type), box);

// Only the index is read into memory, not the whole clip (on iPhone it usually sits at the end).
async function findMoov(blob) {
  for (let o = 0; o + 8 <= blob.size;) {
    const h = new DataView(await blob.slice(o, o + 16).arrayBuffer());
    if (h.byteLength < 16 && h.getUint32(0) === 1) return null;
    const b = header(h, 0, blob.size - o);
    if (b.size < b.head) return null;
    if (b.type === 'moov') return new DataView(await blob.slice(o + b.head, o + b.size).arrayBuffer());
    o += b.size;
  }
  return null;
}

// timescale of an mvhd / mdhd box
const timescale = (v, box) => v.getUint32(box.from + (v.getUint8(box.from) === 1 ? 20 : 12));

function trackTimes(v, trak, movieScale) {
  const hdlr = child(v, trak, 'mdia', 'hdlr'), mdhd = child(v, trak, 'mdia', 'mdhd');
  const stbl = child(v, trak, 'mdia', 'minf', 'stbl');
  const stts = stbl && child(v, stbl, 'stts');
  if (!hdlr || str(v, hdlr.from + 8) !== 'vide' || !mdhd || !stts) return null;
  const scale = timescale(v, mdhd);

  const s = [];                                   // samples in decode order: { pts, len }
  let dts = 0;
  for (let i = 0, n = v.getUint32(stts.from + 4), o = stts.from + 8; i < n; i++, o += 8) {
    const count = v.getUint32(o), len = v.getUint32(o + 4);
    if (s.length + count > 200000) return null;
    for (let j = 0; j < count; j++) { s.push({ pts: dts, len }); dts += len; }
  }
  const ctts = child(v, stbl, 'ctts');            // display order differs from decode order (B-frames)
  if (ctts) {
    let k = 0;
    for (let i = 0, n = v.getUint32(ctts.from + 4), o = ctts.from + 8; i < n; i++, o += 8) {
      const count = v.getUint32(o), off = v.getInt32(o + 4);
      for (let j = 0; j < count && k < s.length; j++) s[k++].pts += off;
    }
  }
  if (!s.length) return null;                     // fragmented file: the frames are listed elsewhere

  // Edit list: where the player's time 0 falls in the track, plus any blank lead-in.
  let origin = null, delay = 0;
  const elst = child(v, trak, 'edts', 'elst');
  if (elst) {
    const long = v.getUint8(elst.from) === 1;
    for (let i = 0, n = v.getUint32(elst.from + 4), o = elst.from + 8; i < n; i++, o += long ? 20 : 12) {
      const dur = long ? u64(v, o) : v.getUint32(o);
      const start = long ? Number(v.getBigInt64(o + 8)) : v.getInt32(o + 4);
      if (start < 0) { delay += dur / movieScale; continue; }
      origin = start; break;
    }
  }
  if (origin === null) origin = s.reduce((m, f) => Math.min(m, f.pts), Infinity);

  return s.map(f => ({ t: (f.pts - origin) / scale + delay, d: f.len / scale }))
    .filter(f => f.d > 0 && f.t + f.d / 2 > 0)    // frames the edit list cuts off are never shown
    .sort((a, b) => a.t - b.t);
}

export async function mp4FrameTimes(blob) {
  try {
    const v = await findMoov(blob);
    if (!v) return null;
    const top = boxes(v, 0, v.byteLength);
    const mvhd = top.find(b => b.type === 'mvhd');
    if (!mvhd) return null;
    for (const trak of top.filter(b => b.type === 'trak')) {
      const times = trackTimes(v, trak, timescale(v, mvhd));
      if (times && times.length > 1) return times;
    }
    return null;
  } catch { return null; }                        // damaged or unusual file: the caller falls back
}
