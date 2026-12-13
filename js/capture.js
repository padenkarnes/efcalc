// capture.js: pull grayscale frames from a <video> (imported clip or live camera).
// Nothing is uploaded or saved; frames live in memory only.

import { mp4FrameTimes } from './mp4times.js';

const toGray = (d, n) => {
  const g = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  return g;
};

// Mean absolute difference on a sparse grid; used to drop repeated monitor refreshes.
function frameDiff(a, b) {
  let s = 0, c = 0;
  for (let i = 0; i < a.length; i += 7) { s += Math.abs(a[i] - b[i]); c++; }
  return s / c;
}

const clipFiles = new WeakMap();      // video element -> the imported file it is showing

export async function loadClip(video, file) {
  clipFiles.set(video, file);
  video.srcObject = null;
  video.preload = 'auto';
  video.src = URL.createObjectURL(file);
  video.muted = true; video.playsInline = true;
  await new Promise((res, rej) => { video.onloadedmetadata = res; video.onerror = () => rej(new Error('This video could not be opened')); });
}

// The back camera used last time, so every Record live start uses the same lens. Without this an
// iPhone may hand back a different lens (e.g. ultra-wide 0.5x) on a later start, which looks zoomed out.
let pinnedId = null;
const SIZE = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } };

// The plain main back camera ("Back Camera" on iPhone), not ultra-wide/telephoto or the multi-lens
// virtual cameras (which can switch to 0.5x on their own). Labels are only readable after permission.
async function mainBackCameraId() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput' && d.label);
    const back = cams.filter(d => /back|rear|environment/i.test(d.label));
    const plain = back.filter(d => !/ultra|tele|dual|triple|front/i.test(d.label));
    return (plain.length === 1 ? plain[0] : null)?.deviceId || null;
  } catch { return null; }
}

const open = video => navigator.mediaDevices.getUserMedia({ audio: false, video });
const stopStream = s => s?.getTracks().forEach(t => t.stop());

// Size the <video> element to the stream's own shape, fitted (no distortion) inside a box no wider than
// the page and no taller than it is wide or ~62% of the screen, the same box the traced image uses.
// Re-run whenever the stream reports a new size (iPhone starts landscape, then rotates to portrait).
// Sizing the element exactly also forces Safari to re-lay out the picture instead of keeping a stale shape.
function fitVideo(video) {
  const vw = video.videoWidth, vh = video.videoHeight, box = video.parentElement;
  if (!vw || !vh || !box) return;
  const boxW = box.clientWidth;
  const maxH = Math.max(160, Math.min(boxW, window.innerHeight * 0.62));
  const s = Math.min(boxW / vw, maxH / vh);
  Object.assign(video.style, { width: Math.round(vw * s) + 'px', height: Math.round(vh * s) + 'px',
    aspectRatio: 'auto', maxHeight: 'none', margin: '0 auto' });
}

export async function startCamera(oldVideo) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera is not available in this browser');
  // Use a brand-new <video> element each time. Safari can keep the previous stream's shape on a reused
  // element and draw the new picture letterboxed twice (small, "zoomed out") inside the square box.
  stopCamera(oldVideo);
  const video = oldVideo.cloneNode(false);
  video.removeAttribute('src'); video.removeAttribute('style');
  oldVideo.replaceWith(video);

  let stream = null;
  if (pinnedId) {
    try { stream = await open({ deviceId: { exact: pinnedId }, ...SIZE }); } catch { pinnedId = null; }
  }
  if (!stream) {
    stream = await open({ facingMode: 'environment', ...SIZE });
    // First start: if the browser picked some other back lens, switch to the main one and keep it.
    const want = await mainBackCameraId();
    const got = stream.getVideoTracks()[0]?.getSettings?.().deviceId;
    if (want && got !== want) {
      stopStream(stream); stream = null;
      try { stream = await open({ deviceId: { exact: want }, ...SIZE }); } catch { /* fall back below */ }
      if (!stream) stream = await open({ facingMode: 'environment', ...SIZE });
    }
    pinnedId = stream.getVideoTracks()[0]?.getSettings?.().deviceId || want || null;
  }

  video.muted = true; video.playsInline = true;
  const ready = new Promise(r => { video.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 3000); });
  video.addEventListener('loadedmetadata', () => fitVideo(video));
  video.addEventListener('resize', () => fitVideo(video));
  video.srcObject = stream;
  await ready;
  await video.play();
  fitVideo(video);
  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const set = track.getSettings ? track.getSettings() : {};
  return { stream, video, info: describeCamera(caps, set) };
}

export function stopCamera(video) {
  stopStream(video.srcObject);
  video.srcObject = null;
}

// Keep the live view fitted when the phone rotates or the window changes size.
export function refitCamera(video) { if (video?.srcObject) fitVideo(video); }

// What this browser lets a web page control. Reported so we learn Safari's limits on the real phone.
function describeCamera(caps, set) {
  const has = k => (caps[k] !== undefined ? 'yes' : 'no');
  return `${set.width || '?'}×${set.height || '?'} at ${set.frameRate ? Math.round(set.frameRate) : '?'} fps · exposure control: ${has('exposureMode')} · focus control: ${has('focusMode')} · white balance control: ${has('whiteBalanceMode')}`;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Move the video to time t. Resolves false if the browser never finishes the seek, so import can't hang.
function seekTo(video, t) {
  return new Promise(resolve => {
    const done = ok => { clearTimeout(timer); video.removeEventListener('seeked', on); resolve(ok); };
    const on = () => { if (!video.seeking) done(true); };      // ignore a late event from an earlier seek
    const timer = setTimeout(() => done(false), 2000);
    video.addEventListener('seeked', on);
    video.currentTime = t;
  });
}

// An imported file is read by seeking to every frame in turn, never by playing it: playback drops frames
// on a slow phone or a hidden tab. Frame times come from the file's own index (mp4times.js). If that
// can't be read (e.g. WebM), step at 60 per second and drop the steps that land on the same frame again.
async function captureFile(video, frameAt, { maxSeconds, onProgress }) {
  // iPhone Safari may draw nothing from a video that has never played.
  await Promise.race([video.play().catch(() => {}), sleep(1000)]);
  video.pause();

  const index = clipFiles.has(video) ? await mp4FrameTimes(clipFiles.get(video)) : null;
  const length = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
  let wanted = [];                                             // { t: frame start, at: where to seek }
  if (index) {
    const inside = index.filter(f => f.t + f.d / 2 < length && f.t - index[0].t < maxSeconds - 1e-3);
    const rate = inside.length > 1 ? (inside.length - 1) / (inside[inside.length - 1].t - inside[0].t) : 0;
    const every = Math.max(1, Math.ceil(rate / 61));           // slow-motion files: keep at most 60 per second
    wanted = inside.filter((_, i) => i % every === 0).map(f => ({ t: f.t, at: f.t + f.d / 2 }));
  }
  const indexed = wanted.length > 1;
  if (!indexed) {
    const end = Math.min(length, maxSeconds);
    wanted = [];
    for (let i = 0; (i + 0.5) / 60 < end; i++) wanted.push({ t: i / 60, at: (i + 0.5) / 60 });
  }

  const frames = [], times = [];
  let raw = 0, missed = 0, unique = 0, stuck = 0;
  const deadline = performance.now() + 120000;
  for (let i = 0; i < wanted.length && stuck < 3 && performance.now() < deadline; i++) {
    if (!await seekTo(video, wanted[i].at) || video.readyState < 2) { missed++; stuck++; continue; }
    stuck = 0;
    const last = frames[frames.length - 1];
    let g = frameAt(), diff = last ? frameDiff(g, last) : Infinity;
    // Safari can report the seek done a moment before the new picture is ready: look once more.
    if (indexed && diff === 0 && !document.hidden) { await sleep(30); g = frameAt(); diff = frameDiff(g, last); }
    raw++;
    const fresh = diff > 0.05;                                  // the same decoded frame again gives 0
    if (fresh) unique++;
    if (indexed || fresh) { frames.push(g); times.push(wanted[i].t - wanted[0].t); }
    onProgress?.(i + 1, wanted.length);
  }

  const dur = times.length > 1 ? times[times.length - 1] : 0;
  // With an index the frame rate is the file's own, even if a seek or two failed.
  const fps = indexed ? (wanted.length - 1) / (wanted[wanted.length - 1].t - wanted[0].t)
    : dur > 0 ? (frames.length - 1) / dur : 0;
  return { frames, times, stats: { raw, missed, unique, seconds: dur, fps } };
}

// Frames for an imported clip (every frame of the file) or from the live camera (as they are presented).
export async function captureFrames(video, { maxSeconds = 6, maxW = 640, live = false, onProgress } = {}) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) throw new Error('Video has no picture yet');
  const s = Math.min(1, maxW / Math.max(vw, vh));
  const w = Math.round(vw * s), h = Math.round(vh * s);
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const frameAt = () => { ctx.drawImage(video, 0, 0, w, h); return toGray(ctx.getImageData(0, 0, w, h).data, w * h); };

  if (!live) return { ...await captureFile(video, frameAt, { maxSeconds, onProgress }), w, h };

  const frames = [], times = [];
  let raw = 0, t0 = null, missed = 0;

  const grab = t => {
    const g = frameAt();
    raw++;
    if (t0 === null) t0 = t;
    if (!frames.length || frameDiff(g, frames[frames.length - 1]) > 0.6) { frames.push(g); times.push(t - t0); }
    onProgress?.(t - t0, maxSeconds);
    return t - t0 >= maxSeconds;
  };

  // Live camera: time by the wall clock. Safari's mediaTime for a camera stream does not advance.
  if (video.paused) await video.play().catch(() => {});
  await new Promise(resolve => {
    let done = false, lastPresented = null;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const safety = setTimeout(finish, (maxSeconds + 3) * 1000);      // never hang
    const useRvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
    const step = (now, meta) => {
      if (done) return;
      if (meta && lastPresented !== null && meta.presentedFrames - lastPresented > 1) missed += meta.presentedFrames - lastPresented - 1;
      if (meta) lastPresented = meta.presentedFrames;
      if (video.readyState >= 2 && grab(performance.now() / 1000)) { clearTimeout(safety); return finish(); }
      useRvfc ? video.requestVideoFrameCallback(step) : requestAnimationFrame(() => step());
    };
    useRvfc ? video.requestVideoFrameCallback(step) : requestAnimationFrame(() => step());
  });
  if (!frames.length) throw new Error('No frames came from the camera. Try again, or film with the Camera app and use Import clip.');

  const dur = times.length > 1 ? times[times.length - 1] : 0;
  return { frames, times, w, h, stats: { raw, missed, unique: frames.length, seconds: dur, fps: dur > 0 ? (frames.length - 1) / dur : 0 } };
}
