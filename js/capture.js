// capture.js: pull grayscale frames from a <video> (imported clip or live camera).
// Nothing is uploaded or saved; frames live in memory only.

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

export async function loadClip(video, file) {
  video.srcObject = null;
  video.src = URL.createObjectURL(file);
  video.muted = true; video.playsInline = true;
  await new Promise((res, rej) => { video.onloadedmetadata = res; video.onerror = () => rej(new Error('This video could not be opened')); });
}

export async function startCamera(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera is not available in this browser');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
  });
  video.removeAttribute('src');
  video.srcObject = stream; video.muted = true; video.playsInline = true;
  await video.play();
  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const set = track.getSettings ? track.getSettings() : {};
  return { stream, info: describeCamera(caps, set) };
}

export function stopCamera(video) {
  const s = video.srcObject;
  if (s) s.getTracks().forEach(t => t.stop());
  video.srcObject = null;
}

// What this browser lets a web page control. Reported so we learn Safari's limits on the real phone.
function describeCamera(caps, set) {
  const has = k => (caps[k] !== undefined ? 'yes' : 'no');
  return `${set.width || '?'}×${set.height || '?'} at ${set.frameRate ? Math.round(set.frameRate) : '?'} fps · exposure control: ${has('exposureMode')} · focus control: ${has('focusMode')} · white balance control: ${has('whiteBalanceMode')}`;
}

// Capture frames as they are presented. For files the clip plays at half speed so no frame is skipped.
export async function captureFrames(video, { maxSeconds = 6, maxW = 640, live = false, onProgress } = {}) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) throw new Error('Video has no picture yet');
  const s = Math.min(1, maxW / Math.max(vw, vh));
  const w = Math.round(vw * s), h = Math.round(vh * s);
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const frames = [], times = [];
  let raw = 0, t0 = null, missed = 0;

  const grab = t => {
    ctx.drawImage(video, 0, 0, w, h);
    const g = toGray(ctx.getImageData(0, 0, w, h).data, w * h);
    raw++;
    if (t0 === null) t0 = t;
    if (!frames.length || frameDiff(g, frames[frames.length - 1]) > 0.6) { frames.push(g); times.push(t - t0); }
    onProgress?.(t - t0, maxSeconds);
    return t - t0 >= maxSeconds;
  };

  if (!live) {
    video.pause();
    const seeked = new Promise(r => { video.onseeked = r; setTimeout(r, 800); });
    video.currentTime = 0;
    await seeked;
  }

  if (live) {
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
  } else if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (done) return; done = true; video.pause(); resolve(); };
      setTimeout(finish, (maxSeconds / 0.5 + 4) * 1000);              // never hang
      let lastPresented = null;
      const cb = (now, meta) => {
        if (done) return;
        if (lastPresented !== null && meta.presentedFrames - lastPresented > 1) missed += meta.presentedFrames - lastPresented - 1;
        lastPresented = meta.presentedFrames;
        if (grab(Number.isFinite(meta.mediaTime) ? meta.mediaTime : now / 1000)) return finish();
        video.requestVideoFrameCallback(cb);
      };
      video.onended = finish;
      video.requestVideoFrameCallback(cb);
      video.playbackRate = 0.5; video.play().catch(finish);
    });
  } else if (!live) {
    // Fallback: step through the file by seeking at 60 steps per second.
    const end = Math.min(video.duration || maxSeconds, maxSeconds);
    for (let t = 0; t <= end; t += 1 / 60) {
      video.currentTime = t;
      await new Promise(r => { video.onseeked = r; });
      if (grab(t)) break;
    }
  }

  const dur = times.length > 1 ? times[times.length - 1] : 0;
  return { frames, times, w, h, stats: { raw, missed, unique: frames.length, seconds: dur, fps: dur > 0 ? (frames.length - 1) / dur : 0 } };
}
