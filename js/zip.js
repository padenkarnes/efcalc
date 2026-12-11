// zip.js: tiny file writers with no dependencies. 8-bit grayscale PNG and a store-only (uncompressed) zip.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes, crc = 0) {
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

function concat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const u32be = (a, o, v) => { a[o] = v >>> 24; a[o + 1] = v >>> 16; a[o + 2] = v >>> 8; a[o + 3] = v; };

// zlib stream. Uses the browser's deflate (CompressionStream: Safari 16.4+) if present, otherwise
// valid uncompressed "stored" blocks, so the PNG always opens.
async function zlib(raw) {
  if (typeof CompressionStream === 'function') {
    try {
      const s = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
      return new Uint8Array(await new Response(s).arrayBuffer());
    } catch { /* fall through to stored blocks */ }
  }
  const blocks = [Uint8Array.of(0x78, 0x01)];
  for (let i = 0; i < raw.length || i === 0; i += 65535) {
    const len = Math.min(65535, raw.length - i), h = new Uint8Array(5);
    h[0] = i + len >= raw.length ? 1 : 0; h[1] = len & 255; h[2] = len >> 8; h[3] = ~len & 255; h[4] = (~len >> 8) & 255;
    blocks.push(h, raw.subarray(i, i + len));
    if (len === 0) break;
  }
  let a = 1, b = 0;
  for (let i = 0; i < raw.length; i++) { a = (a + raw[i]) % 65521; b = (b + a) % 65521; }
  const ad = new Uint8Array(4); u32be(ad, 0, ((b << 16) | a) >>> 0); blocks.push(ad);
  return concat(blocks);
}

function chunk(type, data) {
  const c = new Uint8Array(12 + data.length);
  u32be(c, 0, data.length);
  for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
  c.set(data, 8);
  u32be(c, 8 + data.length, crc32(c.subarray(4, 8 + data.length)));
  return c;
}

// gray: Uint8Array of w*h values (row-major). Returns the PNG file bytes (8-bit grayscale, no filter).
export async function pngGray(gray, w, h) {
  const raw = new Uint8Array((w + 1) * h);
  for (let y = 0; y < h; y++) raw.set(gray.subarray(y * w, y * w + w), y * (w + 1) + 1);   // filter byte 0 = None
  const ihdr = new Uint8Array(13);
  u32be(ihdr, 0, w); u32be(ihdr, 4, h); ihdr[8] = 8; ihdr[9] = 0;                       // 8-bit, color type 0 = gray
  return concat([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr),
    chunk('IDAT', await zlib(raw)), chunk('IEND', new Uint8Array(0))]);
}

// files: [{ name (ASCII), data: Uint8Array }]. Returns the zip bytes (method 0 = stored, no compression).
export function zipStore(files, date = new Date()) {
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const local = [], central = []; let offset = 0;
  for (const f of files) {
    const name = new TextEncoder().encode(f.name), crc = crc32(f.data), size = f.data.length;
    const lh = new Uint8Array(30 + name.length), lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0, true); lv.setUint16(8, 0, true);
    lv.setUint16(10, dosTime, true); lv.setUint16(12, dosDate, true); lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true); lv.setUint32(22, size, true); lv.setUint16(26, name.length, true); lv.setUint16(28, 0, true);
    lh.set(name, 30);
    const ch = new Uint8Array(46 + name.length), cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true); cv.setUint16(12, dosTime, true); cv.setUint16(14, dosDate, true); cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true); cv.setUint32(24, size, true); cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);   // extra/comment/disk/attrs stay 0
    ch.set(name, 46);
    local.push(lh, f.data); central.push(ch);
    offset += lh.length + size;
  }
  const cd = concat(central), end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, cd.length, true); ev.setUint32(16, offset, true);
  return concat([...local, cd, end]);
}
