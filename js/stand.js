// Stand view: full-screen camera with a clock, music and Google Maps.
import { distance, launchUrl, mapUrl, parseMusic } from './nav.js';

const $ = (id) => document.getElementById(id);
const body = document.body;
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('foglamp-' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('foglamp-' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

export let active = false;
let hooks, barTimer;

/* ---------- entering and leaving ---------- */

function goFullscreen() {
  if (document.fullscreenElement) return;
  // iPhones can't do this from a web page; there, the home-screen app has no browser bars.
  document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
}

export function enter() {
  if (!store.get('stand-seen', false)) return $('stand-intro').showModal();
  goFullscreen();
  if (active) return;
  active = true;
  body.toggleAttribute('data-stand', true);
  $('dash').hidden = false;
  tick();
  hooks.onEnter();
  showBar();
}

export function exit() {
  if (!active) return;
  active = false;
  clearTimeout(barTimer);
  body.removeAttribute('data-stand');
  body.removeAttribute('data-bar');
  $('dash').hidden = true;
  player?.pauseVideo?.();
  closeMap();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  hooks.onExit();
}

function showBar() {
  body.toggleAttribute('data-bar', true);
  clearTimeout(barTimer);
  barTimer = setTimeout(() => {
    if (document.querySelector('dialog[open]')) return showBar();
    body.removeAttribute('data-bar');
  }, 6000);
}

/** A tap on the picture shows or hides the controls. */
export function tap() {
  goFullscreen(); // the phone may have dropped it while another app was open
  if (body.hasAttribute('data-bar')) { clearTimeout(barTimer); body.removeAttribute('data-bar'); } else showBar();
}

/* ---------- clock ---------- */

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
let battery = null, speed = null;

function tick() {
  if (!active) return;
  const now = new Date();
  $('time').textContent = clock.format(now);
  const extra = [];
  if (speed != null) extra.push(`${Math.round(speed * 3.6)} km/h`);
  if (battery) extra.push(`${Math.round(battery.level * 100)}%`);
  $('time-extra').textContent = extra.join(', ');
  setTimeout(tick, 1000 - now.getMilliseconds());
}
navigator.getBattery?.().then((b) => { battery = b; }).catch(() => {});

/* ---------- music ---------- */

let player = null, ready = false, queued = null, errors = 0, starting = false;

const loadApi = () => (loadApi.done ??= new Promise((resolve, reject) => {
  window.onYouTubeIframeAPIReady = resolve;
  const s = document.createElement('script');
  s.src = 'https://www.youtube.com/iframe_api';
  s.onerror = () => { loadApi.done = null; s.remove(); reject(new Error('offline')); };
  document.head.append(s);
}));

const musicNote = (t) => { $('music-note').textContent = t; };
const sameMusic = (a, b) => a.list === b.list && (a.list || a.video === b.video);

function remember(m) {
  const all = store.get('music', []);
  const title = m.title ?? all.find((x) => sameMusic(x, m))?.title;
  store.set('music', [{ ...m, title }, ...all.filter((x) => !sameMusic(x, m))].slice(0, 6));
}

async function playMusic(m) {
  remember(m);
  errors = 0;
  musicNote('Loading music');
  body.toggleAttribute('data-music', true);
  try { await loadApi(); } catch {
    if (!player) body.removeAttribute('data-music');
    return hooks.status('YouTube couldn’t load. Check your connection and try again.');
  }
  queued = m;
  if (player) { if (ready) start(); return; }
  player = new YT.Player('yt', {
    width: 200, height: 200,
    playerVars: { playsinline: 1, rel: 0, origin: location.origin },
    events: { onReady: () => { ready = true; start(); }, onStateChange: changed, onError: failed },
  });
}

function start() {
  const { list, video } = queued;
  if (!list) player.loadVideoById(video);
  else player.loadPlaylist({ list, listType: 'playlist', index: 0 });
}

function setPlayButton(on) {
  $('music-play').setAttribute('aria-label', on ? 'Pause' : 'Play');
  $('music-play').querySelector('use').setAttribute('href', on ? '#i-pause' : '#i-play');
}

function changed({ data }) {
  const S = YT.PlayerState, playing = data === S.PLAYING;
  // Loading, or an ad before the song: YouTube reports both as "not started".
  starting = data === S.BUFFERING || (data === S.UNSTARTED && starting);
  setPlayButton(playing || starting);
  const { title, author } = player.getVideoData?.() ?? {};
  if (starting) musicNote('Starting. If YouTube shows an ad, skip it in the player.');
  else if (title) musicNote(author ? `${title}, ${author.replace(/ - Topic$/, '')}` : title);
  if (playing) {
    errors = 0;
    if (title && !store.get('music', [])[0]?.title) remember({ ...store.get('music', [])[0], title });
  }
}

function failed() {
  // Some songs may not be played outside YouTube. Move on, but don't loop forever.
  const more = (player.getPlaylist?.() ?? []).length > 1;
  if (more && ++errors < 8) { musicNote('Song not available here, skipping'); player.nextVideo(); } else musicNote('YouTube doesn’t allow this one here. Choose other music.');
}

function listMusic() {
  $('music-recent').replaceChildren(...store.get('music', []).map((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'choice';
    b.textContent = m.title ? (m.list ? `Playlist with ${m.title}` : m.title) : m.list ? 'Playlist' : 'Song';
    b.onclick = () => { $('music-dialog').close(); playMusic(m); };
    return b;
  }));
  $('music-recent').hidden = !$('music-recent').children.length;
}

export function openMusic(link = '') {
  $('music-link').value = link;
  $('music-error').textContent = '';
  listMusic();
  $('music-dialog').showModal();
}

function submitMusic(e) {
  e.preventDefault();
  const m = parseMusic($('music-link').value);
  if (!m) { $('music-error').textContent = 'That isn’t a YouTube link to a song, album or playlist. Use Share, then Copy link in YouTube Music.'; return; }
  $('music-dialog').close();
  playMusic(m);
}

/* ---------- Google Maps ---------- */

let place = '', here = null, drawnAt = null, watch = null, mapRun = 0;

const onAndroid = /Android/.test(navigator.userAgent);
const mapNote = (t) => { $('map-note').textContent = t; };

function locate() {
  return new Promise((resolve, reject) => {
    if (here && Date.now() - here.time < 10000) return resolve();
    if (!navigator.geolocation) return reject(new Error('no location'));
    navigator.geolocation.getCurrentPosition((p) => { placed(p); resolve(); }, reject, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  });
}

function placed({ coords }) {
  here = { pos: [coords.longitude, coords.latitude], time: Date.now() };
  speed = coords.speed;
}

// Loads behind the map already showing, and replaces it only when ready.
async function drawMap() {
  const run = ++mapRun, url = mapUrl(place, here?.pos);
  drawnAt = { pos: here?.pos, time: Date.now() };
  try { await fetch('https://maps.google.com/generate_204', { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(10000) }); } catch {
    if (run === mapRun && !$('map-box').children.length) mapNote('Google Maps didn’t load. Check your connection and try again.');
    return;
  }
  if (run !== mapRun) return;
  const f = document.createElement('iframe');
  f.title = 'Google Maps';
  f.src = url;
  f.onload = () => { while (f.previousSibling) f.previousSibling.remove(); f.className = 'on'; };
  $('map-box').append(f);
}

const mapSize = (x) => { if (x) body.dataset.map = x; else delete body.dataset.map; };

export function openMap() {
  clearTimeout(barTimer);
  body.removeAttribute('data-bar');
  const first = !body.dataset.map;
  mapSize('big');
  if (first) searchMap();
}

async function searchMap(e) {
  e?.preventDefault();
  place = $('map-query').value.trim();
  $('map-query').blur(); // puts the phone's keyboard away
  $('map-start').href = launchUrl(place);
  mapNote('');
  const run = ++mapRun;
  try { await locate(); } catch (err) {
    if (run === mapRun) mapNote(err.code === 1 ? 'Location is blocked, so there is no route here. Allow it for this site in your browser settings.' : 'Your location wasn’t found, so there is no route here yet.');
  }
  if (run !== mapRun || !body.dataset.map) return;
  drawMap();
  watch ??= navigator.geolocation?.watchPosition((p) => {
    placed(p);
    // The map can't follow by itself. Redraw it from the new place, but not while it is being used.
    if (body.dataset.map !== 'small' || Date.now() - drawnAt.time < 45000) return;
    if (!drawnAt.pos || distance(drawnAt.pos, here.pos) > 150) drawMap();
  }, () => {}, { enableHighAccuracy: true, maximumAge: 1000 });
}

function shrinkMap() {
  mapSize('small');
  drawMap(); // Google fits the route to the new size
}

function closeMap() {
  if (watch != null) navigator.geolocation.clearWatch(watch);
  watch = speed = null;
  mapRun++;
  mapSize('');
  $('map-box').replaceChildren();
}

/* ---------- wiring ---------- */

export function init(h) {
  hooks = h;
  $('stand-ok').onclick = () => { store.set('stand-seen', true); $('stand-intro').close(); enter(); };
  $('stand-exit').onclick = exit;
  $('stand-music').onclick = $('music-change').onclick = () => openMusic();
  $('stand-map').onclick = $('map-grow').onclick = openMap;
  $('music-form').onsubmit = submitMusic;
  $('music-prev').onclick = () => player?.previousVideo?.();
  $('music-next').onclick = () => player?.nextVideo?.();
  $('music-play').onclick = () => {
    if (!ready) return;
    if (starting || player.getPlayerState() === YT.PlayerState.PLAYING) { starting = false; player.pauseVideo(); setPlayButton(false); } else {
      starting = player.getPlayerState() === YT.PlayerState.UNSTARTED; // paused during an ad
      player.playVideo();
      setPlayButton(true);
    }
  };
  $('music-stop').onclick = () => { player?.stopVideo?.(); body.removeAttribute('data-music'); $('music-dialog').close(); };
  $('music-paste').hidden = !navigator.clipboard?.readText;
  $('music-paste').onclick = async () => {
    try { $('music-link').value = await navigator.clipboard.readText(); } catch { $('music-error').textContent = 'Pasting was blocked. Press and hold in the box to paste.'; }
  };
  $('map-form').onsubmit = searchMap;
  $('map-shrink').onclick = shrinkMap;
  $('map-close').onclick = closeMap;
  // On Android, Google Maps itself can float over the camera, so make room for it.
  $('map-start').onclick = () => setTimeout(() => (onAndroid ? closeMap() : shrinkMap()));
  $('map-start').href = launchUrl('');
  $('map-tip').hidden = !onAndroid;
  addEventListener('keydown', (e) => { if (active && e.key === 'Tab') showBar(); });

  // Opened from another app's Share menu (installed on Android): a song, or a place.
  const q = new URLSearchParams(location.search);
  const shared = ['title', 'text', 'url'].map((k) => q.get(k)).filter(Boolean).join('\n');
  if (shared) {
    history.replaceState(null, '', location.pathname);
    const m = parseMusic(shared);
    if (m) { remember(m); return 'Music added. Open Stand view to play it.'; }
    const place = shared.replace(/https?:\/\/\S+/g, '').split('\n').map((x) => x.trim()).filter(Boolean)[0];
    if (place) { $('map-query').value = place; return 'Destination added. Open Stand view, then Google Maps.'; }
  }
  return '';
}
