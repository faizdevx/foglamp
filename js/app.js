import { Pipeline } from './pipeline.js?v=5';
import * as stand from './stand.js?v=5';

const $ = (id) => document.getElementById(id);
const all = (sel) => document.querySelectorAll(sel);
const body = document.body, canvas = $('canvas'), video = $('video'), stage = $('stage'), view = $('view');
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

const PRESETS = {
  fog: { fog: 1, light: 0.3, noise: 0.45, detail: 0.4, colour: 0.6, local: 0 },
  night: { fog: 0, light: 0.8, noise: 0.7, detail: 0.3, colour: 0.6, local: 0 },
  nightfog: { fog: 0.85, light: 0.7, noise: 0.65, detail: 0.35, colour: 0.55, local: 0.6 },
};
const SAMPLES = { auto: 'fog', fog: 'fog', night: 'night', nightfog: 'night-fog' };
const KNOBS = ['fog', 'light', 'noise', 'detail', 'colour'];
const QUALITY = [1280, 960, 720, 540, 400]; // live long edge in pixels
const BUDGET = 30; // ms per live frame, to keep up with a 30 fps camera
const DEBUG = new URLSearchParams(location.search).has('debug');

let pipe, mode = 'auto', overrides = {}, split = 0.5, compare = true, touched = false;
let still = null; // the open photo or sample, as a canvas
let stream = null, track = null, caps = {}, facing = 'environment', zoom = 1;
let quality = 1, ceiling = 0, floor = QUALITY.length - 1; // index into QUALITY, and its limits
let samples = [], before = 0, cost = 0, judged = 0;
let waiting = null, started = 0, lastTime = -1, delay = 0, shown = [];
let burst = null, recorder = null, wakeLock = null;
let overlay = 0, merging = false, lost = 0;
let leave3d = null, tilt = [0, 0], tiltTo = [0, 0]; // how far the still picture leans, -1..1
let size = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }, extras = {};
let request = 0; // bumped whenever the picture source changes; stale work checks it

/* ---------- settings ---------- */

function settings() {
  let k = PRESETS[mode];
  if (mode === 'auto') {
    const { fog, night } = pipe.stats;
    k = {
      fog, light: Math.max(0.3 * fog, 0.8 * night),
      noise: 0.4 + 0.3 * night, detail: 0.35, colour: 0.55 + 0.05 * fog, local: 0.6 * night,
    };
  }
  return { ...k, ...overrides };
}

function syncSliders(k) {
  if ($('adjust-panel').hidden) return;
  for (const n of KNOBS) if (!(n in overrides)) $('k-' + n).value = Math.round(k[n] * 100);
}

let statusText = '';
function status(text, error = false) {
  if (text === statusText) return;
  statusText = text;
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

// A short message that live updates don't overwrite.
let toastEnd = 0;
function toast(text) {
  status(text);
  toastEnd = performance.now() + 1800;
  setTimeout(() => { if (statusText === text) status(''); }, 1800);
}

function describe() {
  if (performance.now() < toastEnd) return;
  if (recorder) {
    const s = Math.floor((performance.now() - recorder.started) / 1000);
    return status(`Recording ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
  }
  if (mode !== 'auto' || stand.active) return status('');
  const { fog, night } = pipe.stats;
  status(night > 0.5 ? 'Dark scene, brightening' : fog > 0.6 ? 'Thick fog, clearing' : fog > 0.2 ? 'Light haze, clearing' : '');
}

/* ---------- drawing ---------- */

function draw(opts = {}) {
  const k = settings();
  pipe.render(k, { split: compare ? split : 0, overlay, tilt: still ? tilt.map((x) => x * 0.022) : undefined, ...opts });
  syncSliders(k);
}

function layout() {
  if (!pipe.w) return;
  // Stand view fills the screen; everywhere else the whole picture is shown.
  const k = Math[stand.active ? 'max' : 'min'](view.clientWidth / pipe.w, view.clientHeight / pipe.h);
  stage.style.width = Math.round(pipe.w * k) + 'px';
  stage.style.height = Math.round(pipe.h * k) + 'px';
}

function setSize(w, h, long) {
  const before = pipe.w / pipe.h;
  pipe.resize(w, h, long);
  if (!(Math.abs(before - pipe.w / pipe.h) < 1e-3)) layout();
}

function drawStill(long = QUALITY[0], opts = {}) {
  setSize(still.width, still.height, long);
  pipe.reset();
  pipe.zoom = 1;
  pipe.ingest(still);
  draw({ maps: 'now', ...opts });
}

// Redraw an open picture, at most once per screen refresh. 'keep' reuses the fog and
// light maps, which is all that moving the line or leaning the picture needs.
let dirty = null;
function refresh(maps = 'now') {
  if (!still) return;
  if (!dirty) requestAnimationFrame(() => {
    const maps = dirty;
    dirty = null;
    if (still && pipe.stats && !lost) draw({ maps });
  });
  if (dirty !== 'now') dirty = maps;
}

// The near parts of an open picture move more than the far ones as it leans.
let leaning = false;
function lean(x, y) {
  tiltTo = [clamp(x, -1, 1), clamp(y, -1, 1)];
  if (leaning) return;
  leaning = true;
  const step = () => {
    tilt = tilt.map((v, i) => (Math.abs(tiltTo[i] - v) < 0.01 ? tiltTo[i] : v + (tiltTo[i] - v) * 0.16));
    refresh('keep');
    leaning = !!still && (tilt[0] !== tiltTo[0] || tilt[1] !== tiltTo[1]);
    if (leaning) requestAnimationFrame(step); else if (!still) tilt = [0, 0];
  };
  requestAnimationFrame(step);
}

// Only for still pictures: the live camera must not pay for decoration.
async function enter3d() {
  if (leave3d || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  try {
    const { mount } = await import('./vendor/tilt.js?v=5');
    if (still && !leave3d) leave3d = mount(view, stage, (x, y) => lean(y, -x));
  } catch { /* decoration only */ }
}

function exit3d() {
  leave3d?.();
  leave3d = null;
  tilt = [0, 0];
}

/* ---------- live loop ---------- */

function nextFrame(id) {
  const go = (now, meta) => {
    if (id !== request) return;
    nextFrame(id);
    waiting = { id, captured: meta?.captureTime };
    pump();
  };
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(go);
  else requestAnimationFrame(go);
}

// Draw the newest frame the moment the GPU is free. Never queue frames up, and
// never throw one away just because it arrived while the last was finishing.
let polling = 0;
function pump() {
  clearTimeout(polling);
  if (lost) return;
  if (started && !pipe.busy) {
    const ms = performance.now() - started;
    started = 0;
    adapt(ms);
  }
  if (!started && waiting) {
    const { id, captured } = waiting;
    waiting = null;
    if (id !== request) return;
    const t = performance.now();
    if (frame()) {
      started = t;
      if (captured) delay += 0.1 * (performance.now() - captured - delay);
    }
  }
  if (started) polling = setTimeout(pump, 2);
}

// Keep live frames inside the budget by changing resolution. Judged on the median
// of a few frames, after a short warm-up, so one hiccup can't blur the picture.
function adapt(ms) {
  cost = cost ? cost + 0.2 * (ms - cost) : ms; // for the debug readout only
  if (DEBUG) showDebug();
  if (burst || recorder) { samples = []; return; }
  if (performance.now() - judged > 90000) { // phones slow down as they warm up, so think again
    judged = performance.now();
    floor = QUALITY.length - 1;
  }
  samples.push(ms);
  const warm = 4, need = warm + (ms > BUDGET * 4 ? 1 : 9);
  if (samples.length < need) return;
  const mid = samples.slice(warm).sort((x, y) => x - y)[(samples.length - warm) >> 1];

  if (before && mid > before * 0.88) {
    quality--; // shrinking didn't help: pixels aren't what is slow here
    floor = quality;
    before = 0;
  } else if (mid > BUDGET && quality < floor) {
    before = mid;
    quality++;
    ceiling = quality; // don't bounce back up
    if (quality > 1 && size.width.ideal > 1280) { // a struggling phone: ask for smaller frames too
      size = { ...size, width: { ideal: 1280 }, height: { ideal: 720 } };
      constrain({}).catch(() => {});
    }
  } else {
    before = 0;
    if (samples.length < 45) return;
    if (quality > ceiling && mid < BUDGET * 0.5) quality--;
  }
  samples = [];
}

function showDebug() {
  const now = performance.now();
  shown = [...shown.filter((t) => now - t < 1000), now];
  status(`${shown.length} fps, ${cost.toFixed(0)} ms work, ${pipe.w}x${pipe.h}` + (delay ? `, ${delay.toFixed(0)} ms from camera` : ''));
}

/** Process the current video frame. Returns false if there was nothing new. */
function frame() {
  if (video.readyState < 2 || !video.videoWidth || video.currentTime === lastTime) return false;
  lastTime = video.currentTime;
  progress.at = performance.now();
  retries = 0;
  const srcW = video.videoWidth, srcH = video.videoHeight;

  if (burst) {
    if (!recorder) setSize(srcW, srcH, 1920);
    if (burst.count === 0) pipe.restart();
    if (pipe.ingest(video, { cap: burst.want, burst: true })) burst.count++;
    $('shutter').style.setProperty('--p', (100 * burst.count) / burst.want);
    const done = burst.count >= burst.want || performance.now() - burst.started > burst.limit;
    draw(done ? { maps: 'now', split: 0, overlay: 0 } : {});
    if (done) {
      const b = burst;
      burst = null;
      canvas.toBlob((blob) => b.resolve({ blob, count: b.count }), 'image/jpeg', 0.95);
    }
    return true;
  }

  if (!recorder) setSize(srcW, srcH, QUALITY[quality]);
  // Averaging hides grain but makes movement trail, so average less in good light.
  // Clearing fog and brightening both amplify grain, so frames are averaged then.
  // On a clear day there is nothing to average away: skip that work altogether.
  const k = pipe.stats && settings();
  merging = !!k && Math.max(k.light, k.fog) > (merging ? 0.35 : 0.45);
  pipe.ingest(video, { merge: merging, cap: pipe.stats ? 3 + 5 * pipe.stats.night : 3 });
  draw();
  if (!DEBUG) describe();
  return true;
}

/* ---------- camera ---------- */

const CAMERA_ERRORS = {
  NotAllowedError: 'Camera access is blocked. Allow the camera for this site in your browser settings, then press Start camera.',
  NotFoundError: 'No camera found on this device. You can still open a photo.',
  NotReadableError: 'Another app is using the camera. Close it, then press Start camera.',
};

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia)
    return status('This browser can’t use the camera here. Open the page over https in Chrome or Safari.', true);
  const id = ++request;
  stopTracks();
  status('Starting camera');
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: facing }, ...size },
    });
    if (id !== request) return s.getTracks().forEach((t) => t.stop());
    stream = s;
    [track] = s.getVideoTracks();
    video.srcObject = s;
    await video.play();
    if (id !== request) return;
  } catch (e) {
    if (id !== request) return;
    stopTracks();
    if (stand.active && e.name !== 'NotAllowedError') { // nobody is at hand to press a button
      status('Reconnecting camera');
      return setTimeout(() => { if (id === request && stand.active) startCamera(); }, Math.min(1000 * ++retries, 5000));
    }
    stand.exit();
    showSample();
    return status(CAMERA_ERRORS[e.name] ?? `The camera didn’t start (${e.name}). Reload the page and try again.`, true);
  }
  caps = track.getCapabilities?.() ?? {};
  track.addEventListener('ended', () => {
    if (id !== request) return;
    if (stand.active) startCamera(); else leaveCamera('The camera was disconnected. Press Start camera to reconnect.');
  });
  still = null;
  exit3d();
  extras = {};
  lastTime = -1;
  zoom = pipe.zoom = 1;
  waiting = null;
  started = before = delay = cost = 0;
  samples = [];
  pipe.reset();
  progress.at = performance.now();
  body.dataset.view = 'camera';
  setCompare(false);
  status('');
  $('torch').hidden = !caps.torch;
  $('torch').setAttribute('aria-pressed', 'false');
  tuneExposure();
  layout();
  nextFrame(id);
  keepAwake();
}

// The system drops the lock whenever it likes (other app opened, battery saver),
// so ask again each time the page is back in view.
async function keepAwake() {
  if (!track || document.hidden || (wakeLock && !wakeLock.released)) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (track) wakeLock = lock; else lock.release();
  } catch {
    if (stand.active && !keepAwake.told) {
      keepAwake.told = true;
      status('This phone may turn the screen off. Turn off battery saver to keep it on.');
      setTimeout(() => status(''), 6000);
    }
  }
}

// Runs while the camera is on: recovers from a stream that silently stopped.
// Judged by frames arriving: the video's own clock keeps running on a dead stream.
let progress = { at: 0 }, retries = 0;
setInterval(() => {
  if (lost && !document.hidden && performance.now() - lost > 5000) return location.reload(); // Stand view reopens by itself
  if (!track || lost || document.hidden) { progress.at = performance.now(); if (document.hidden && lost) lost = performance.now(); return; }
  keepAwake();
  if (track.readyState === 'ended' || performance.now() - progress.at > 4000) {
    progress.at = performance.now();
    burst?.reject(new Error('camera stopped'));
    burst = null;
    recorder?.stop();
    startCamera();
  }
}, 1000);

function stopTracks() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = track = null;
  caps = {};
  video.srcObject = null;
  $('torch').hidden = true;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function leaveCamera(message) {
  request++;
  burst?.reject(new Error('camera stopped'));
  burst = null;
  recorder?.stop();
  stopTracks();
  if (message) {
    showSample();
    status(message, true);
  }
}

// Each call replaces every earlier constraint, so always send the full set.
function constrain(more) {
  Object.assign(extras, more);
  return track.applyConstraints({ ...size, advanced: Object.entries(extras).map(([k, v]) => ({ [k]: v })) });
}

// Ask the sensor itself for more light in night modes, where the phone allows it.
function tuneExposure() {
  const c = caps.exposureCompensation;
  if (!track || !c || !(c.max > 0)) return;
  const want = mode === 'night' || mode === 'nightfog' ? Math.min(c.max, 1) : 0;
  constrain({ exposureCompensation: want }).catch(() => {});
}

function setZoom(z) {
  if (!track || burst) return;
  zoom = clamp(z, 1, 8);
  const lens = caps.zoom ? clamp(zoom, caps.zoom.min, caps.zoom.max) : 1;
  if (caps.zoom) constrain({ zoom: lens }).catch(() => {});
  const digital = Math.max(1, zoom / lens);
  if (digital !== pipe.zoom) { pipe.zoom = digital; pipe.restart(); }
}

/* ---------- photos and video ---------- */

const stamp = () => new Date().toLocaleString('sv').replace(/[: ]/g, '-');

async function takePhoto() {
  if (burst || !track || !pipe.stats) return;
  // More frames in the dark: each one averaged in cuts the grain further.
  const want = settings().light > 0.45 ? 24 : 8;
  $('shutter').setAttribute('aria-busy', 'true');
  status(want > 8 ? 'Hold still' : '');
  try {
    const { blob, count } = await new Promise((resolve, reject) => {
      burst = { want, count: 0, started: performance.now(), limit: want > 8 ? 4000 : 1500, resolve, reject };
    });
    pipe.restart();
    if (!blob) throw new Error('empty capture');
    review(blob, 'jpg', count > 1 ? `Combined from ${count} frames.` : '');
  } catch {
    if (track) status('The photo wasn’t captured. Try again.');
  } finally {
    $('shutter').removeAttribute('aria-busy');
    $('shutter').style.setProperty('--p', 0);
  }
}

function setRecording(on) {
  $('record').setAttribute('aria-pressed', on);
  $('record').setAttribute('aria-label', on ? 'Stop recording' : 'Record video');
}

function toggleRecording() {
  if (recorder) return recorder.stop();
  if (burst) return;
  const type = ['video/mp4;codecs=avc1.640028', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm']
    .find((t) => window.MediaRecorder?.isTypeSupported(t));
  if (!type || !canvas.captureStream) return status('This browser can’t record video.');
  const chunks = [], out = canvas.captureStream(30);
  const r = new MediaRecorder(out, { mimeType: type, videoBitsPerSecond: 10e6 });
  r.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  r.onstop = () => {
    recorder = null;
    out.getTracks().forEach((t) => t.stop());
    setRecording(false);
    if (chunks.length)
      review(new Blob(chunks, { type: type.split(';')[0] }), type.includes('mp4') ? 'mp4' : 'webm', 'Videos have no sound.');
  };
  r.started = performance.now();
  r.start(1000);
  recorder = r;
  setRecording(true);
}

let reviewUrl, reviewFile;
async function review(blob, ext, note) {
  URL.revokeObjectURL(reviewUrl);
  reviewUrl = URL.createObjectURL(blob);
  reviewFile = new File([blob], `foglamp-${stamp()}.${ext}`, { type: blob.type });
  const el = document.createElement(ext === 'jpg' ? 'img' : 'video');
  if (ext === 'jpg') el.alt = 'Captured photo';
  else { el.controls = true; el.playsInline = true; }
  el.src = reviewUrl;
  if (ext === 'jpg') await el.decode().catch(() => {}); // so the buttons don't jump as it loads
  $('review-media').replaceChildren(el);
  $('review-note').textContent = note;
  $('review-note').hidden = !note;
  $('download').href = reviewUrl;
  $('download').download = reviewFile.name;
  $('share').hidden = !navigator.canShare?.({ files: [reviewFile] });
  $('review').querySelector('[data-close]').textContent = still ? 'Back to photo' : 'Back to camera';
  if (!$('review').open) $('review').showModal();
}

async function decode(blob) {
  const img = new Image(), url = URL.createObjectURL(blob);
  try {
    img.src = url;
    await img.decode();
    const k = Math.min(1, 4096 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally { URL.revokeObjectURL(url); }
}

async function openPhoto(file) {
  if (!file) return;
  let img;
  try { img = await decode(file); } catch { return status('That file couldn’t be opened. Choose a JPEG or PNG photo.', true); }
  leaveCamera();
  still = img;
  body.dataset.view = 'photo';
  status('');
  split = 0.5;
  drawStill();
  setCompare(true);
  layout();
  enter3d();
}

async function savePhoto() {
  drawStill(4096, { split: 0, overlay: 0, tilt: [0, 0] }); // full resolution for the file, then back to preview size
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
  drawStill();
  if (blob) review(blob, 'jpg', '');
  else status('The photo couldn’t be saved. Try a smaller one.');
}

const sampleCache = {};
async function showSample() {
  body.dataset.view = 'sample';
  const name = SAMPLES[mode], id = ++request;
  try {
    sampleCache[name] ??= await decode(await (await fetch(`samples/${name}.jpg`)).blob());
  } catch { return; }
  if (id !== request) return;
  still = sampleCache[name];
  drawStill();
  setCompare(true);
  layout();
  enter3d();
}

/* ---------- interface ---------- */

function setCompare(on) {
  compare = on;
  body.toggleAttribute('data-compare', on);
  $('compare').setAttribute('aria-pressed', on);
  setSplit(split);
}

function setSplit(x) {
  split = clamp(x, 0, 1);
  $('split').style.left = split * 100 + '%';
  $('split').setAttribute('aria-valuenow', Math.round(split * 100));
  $('tag-before').hidden = split < 0.22;
  $('tag-after').hidden = split > 0.78;
  refresh('keep');
}

function bindPointers() {
  // One finger moves the comparison line, two fingers zoom.
  const points = new Map();
  let pinch = null;
  const spread = () => { const [a, b] = [...points.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  const slide = (e) => { const r = stage.getBoundingClientRect(); setSplit((e.clientX - r.left) / r.width); };
  stage.onpointerdown = (e) => {
    touched = true;
    stage.setPointerCapture(e.pointerId);
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.size === 2) pinch = { d: spread(), zoom };
    else if (compare) slide(e);
  };
  stage.onpointermove = (e) => {
    if (!points.has(e.pointerId)) return;
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.size === 2 && pinch) setZoom((pinch.zoom * spread()) / pinch.d);
    else if (points.size === 1 && compare && !pinch) slide(e);
  };
  stage.onpointerup = stage.onpointercancel = (e) => {
    points.delete(e.pointerId);
    if (!points.size) pinch = null;
  };
  view.addEventListener('wheel', (e) => {
    if (!track) return;
    e.preventDefault();
    setZoom(zoom * Math.exp(-e.deltaY / 400));
  }, { passive: false });
  $('split').onkeydown = (e) => {
    const d = { ArrowLeft: -0.05, ArrowDown: -0.05, ArrowRight: 0.05, ArrowUp: 0.05 }[e.key];
    if (!d) return;
    e.preventDefault();
    touched = true;
    setSplit(split + d);
  };
}

function bind() {
  $('start-camera').onclick = $('to-camera').onclick = startCamera;
  $('shutter').onclick = takePhoto;
  $('record').onclick = toggleRecording;
  $('save-photo').onclick = savePhoto;
  $('compare').onclick = () => setCompare(!compare);
  $('info').onclick = () => $('about').showModal();
  $('flip').onclick = () => {
    if (burst || recorder) return;
    facing = facing === 'environment' ? 'user' : 'environment';
    turnOver(startCamera);
  };
  for (const b of all('[data-overlay]')) b.onclick = () => {
    overlay = (overlay + 1) % 3;
    for (const x of all('[data-overlay]')) x.setAttribute('aria-pressed', overlay > 0);
    toast(['Overlay off', 'Outlines', 'Depth, judged by how thick the fog is'][overlay]);
    refresh('keep');
  };
  $('torch').onclick = async () => {
    const on = $('torch').getAttribute('aria-pressed') !== 'true';
    try {
      await constrain({ torch: on });
      $('torch').setAttribute('aria-pressed', on);
    } catch { status('The phone light didn’t respond.'); }
  };
  $('share').onclick = () => navigator.share({ files: [reviewFile] }).catch(() => {});
  for (const b of all('[data-adjust]')) b.onclick = () => {
    const open = $('adjust-panel').hidden;
    $('adjust-panel').hidden = !open;
    for (const x of all('[data-adjust]')) x.setAttribute('aria-expanded', open);
    if (pipe.stats) syncSliders(settings());
  };
  for (const b of all('[data-open]')) b.onclick = () => $('file').click();
  for (const b of all('[data-close]')) b.onclick = () => b.closest('dialog').close();
  $('review').onclose = () => $('review-media').replaceChildren();
  $('file').onchange = (e) => { openPhoto(e.target.files[0]); e.target.value = ''; };

  $('modes').onchange = (e) => {
    mode = e.target.value;
    overrides = {};
    touched = true;
    tuneExposure();
    status('');
    if (body.dataset.view === 'sample') showSample(); else refresh();
  };
  for (const n of KNOBS) $('k-' + n).oninput = (e) => { overrides[n] = e.target.value / 100; refresh(); };
  $('reset').onclick = () => { overrides = {}; refresh(); };

  for (const b of all('[data-enter-stand]')) b.onclick = stand.enter;
  stage.addEventListener('click', () => { if (stand.active) stand.tap(); });
  bindPointers();
  view.ondragover = (e) => e.preventDefault();
  view.ondrop = (e) => { e.preventDefault(); openPhoto(e.dataTransfer.files[0]); };
  new ResizeObserver(layout).observe(view);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !track) return;
    progress.at = performance.now();
    if (track.readyState === 'ended') return startCamera();
    video.play().catch(() => {});
    pipe.reset();
    keepAwake();
  });
  // Happens on phones when another app needs the graphics memory. Build it all again.
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault(); // without this the browser never gives it back
    lost = performance.now();
    burst?.reject(new Error('graphics lost'));
    burst = null;
    status('Restarting the picture');
  });
  canvas.addEventListener('webglcontextrestored', () => {
    const { zoom } = pipe;
    try { pipe = new Pipeline(canvas); } catch { return; } // lost again: the timer above reloads the page
    pipe.zoom = zoom;
    lost = started = before = 0;
    waiting = null;
    samples = [];
    progress.at = performance.now();
    status('');
    if (still) drawStill();
  });
}

// Switching camera turns the picture over like a card.
async function turnOver(change) {
  const side = (deg) => ({ transform: `perspective(900px) rotateY(${deg}deg)` });
  const quick = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 170;
  const out = stage.animate([side(0), side(90)], { duration: quick, easing: 'ease-in', fill: 'forwards' });
  await out.finished;
  try { await change(); } finally {
    out.cancel();
    stage.animate([side(-90), side(0)], { duration: quick * 1.4, easing: 'ease-out' });
  }
}

// On first load the line sweeps across once and clears the fog.
async function sweep() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const id = request;
  const ok = () => id === request && !touched;
  setSplit(1);
  const t0 = performance.now() + 350;
  for (let t = 0; t < 1;) {
    const now = await new Promise(requestAnimationFrame);
    if (!ok()) break;
    t = clamp((now - t0) / 1100, 0, 1);
    setSplit(0.5 + 0.5 * (1 - t) ** 3);
    if (!leave3d || !leaning) tilt = [Math.sin(t * Math.PI) * 0.9, 0]; // a small sideways move shows the depth
  }
  if (!touched) setSplit(0.5);
}

/* ---------- start ---------- */

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
try {
  pipe = new Pipeline(canvas);
} catch (e) {
  console.error(e);
  $('start').hidden = true;
  status('This browser is missing the graphics features Foglamp needs (WebGL 2). Try an up-to-date Chrome, Edge or Safari.', true);
}
if (pipe) {
  const shared = stand.init({
    status,
    onEnter() { if (recorder) recorder.stop(); if (!track) startCamera(); else { setCompare(false); status(''); } layout(); },
    onExit() { if (track) layout(); else { stopTracks(); status(''); showSample(); } },
  });
  bind();
  await showSample();
  if (shared) status(shared);
  if (!stand.resume()) sweep();
}
