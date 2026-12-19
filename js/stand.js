// Stand view: full-screen camera with a clock, music and the next turn.
import { buildRoute, follow, formatDistance, parseMusic } from './nav.js';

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

/* ---------- directions ---------- */

let route = null, goal = null, watch = null, here = null, lost = 0, lastRoute = 0, spoken = '';

const routeUrl = (a, b) => `https://router.project-osrm.org/route/v1/driving/${a.map((x) => x.toFixed(6))};${b.map((x) => x.toFixed(6))}?overview=full&geometries=geojson&steps=true`;

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(r.status);
  return r.json();
}

function locate() {
  return new Promise((resolve, reject) => {
    if (here && Date.now() - here.time < 10000) return resolve(here.pos);
    navigator.geolocation.getCurrentPosition((p) => {
      here = { pos: [p.coords.longitude, p.coords.latitude], time: Date.now() };
      resolve(here.pos);
    }, reject, { enableHighAccuracy: true, timeout: 20000, maximumAge: 5000 });
  });
}

const navError = (t) => { $('nav-error').textContent = t; };
const geoMessage = (e) => (e?.code === 1
  ? 'Location is blocked. Allow it for this site in your browser settings.'
  : e?.code ? 'Your location wasn’t found. Try again with a clear view of the sky.'
    : 'The map service didn’t answer. Check your connection and try again.');

async function searchPlace(e) {
  e.preventDefault();
  const q = $('nav-query').value.trim();
  if (!q) return;
  navError('');
  $('nav-results').replaceChildren();
  $('nav-search').disabled = true;
  try {
    const at = await locate();
    const { features } = await getJson(`https://photon.komoot.io/api/?limit=4&q=${encodeURIComponent(q)}&lat=${at[1].toFixed(2)}&lon=${at[0].toFixed(2)}`);
    if (!features.length) return navError('No place found. Try adding the town or area.');
    $('nav-results').replaceChildren(...features.map(({ geometry, properties: p }) => {
      const name = p.name ?? [p.housenumber, p.street].filter(Boolean).join(' ');
      const area = [...new Set([p.street, p.district, p.city, p.state].filter((x) => x && x !== name))].join(', ');
      const b = document.createElement('button'), s = document.createElement('small');
      b.type = 'button';
      b.className = 'choice';
      s.textContent = area;
      b.append(name || area, s);
      b.onclick = () => navigate({ pos: geometry.coordinates, name: name || area });
      return b;
    }));
  } catch (err) { navError(geoMessage(err)); } finally { $('nav-search').disabled = false; }
}

async function plan(from) {
  lastRoute = Date.now();
  const { routes } = await getJson(routeUrl(from, goal.pos));
  return buildRoute(routes[0]);
}

async function navigate(to) {
  goal = to;
  navError('Finding the route');
  try { route = await plan(await locate()); } catch (e) { goal = null; return navError(geoMessage(e)); }
  navError('');
  $('nav-dialog').close();
  body.toggleAttribute('data-nav', true);
  $('turn').hidden = false;
  lost = 0;
  spoken = '';
  showTurn(follow(route, here.pos));
  if ($('nav-voice').checked) say(`Starting directions to ${to.name}`);
  watch ??= navigator.geolocation.watchPosition(moved, () => { $('turn-eta').textContent = 'Waiting for GPS'; },
    { enableHighAccuracy: true, maximumAge: 1000 });
}

function endDirections() {
  if (watch != null) navigator.geolocation.clearWatch(watch);
  watch = route = goal = speed = null;
  body.removeAttribute('data-nav');
  $('turn').hidden = true;
  window.speechSynthesis?.cancel();
}

async function moved({ coords }) {
  here = { pos: [coords.longitude, coords.latitude], time: Date.now() };
  speed = coords.speed;
  if (!route) return;
  const p = follow(route, here.pos);
  lost = p.off > 60 + (coords.accuracy ?? 0) ? lost + 1 : 0;
  if (lost >= 3) {
    $('turn-eta').textContent = 'Finding a new route';
    if (Date.now() - lastRoute < 15000) return;
    const to = goal;
    try { const r = await plan(here.pos); if (goal === to) { route = r; lost = 0; spoken = ''; } } catch { /* try again on a later fix */ }
    return;
  }
  showTurn(p);
  announce(p);
}

function showTurn(p) {
  const arrive = p.turn.angle == null;
  $('turn-icon').setAttribute('href', arrive ? '#i-flag' : '#i-arrow3d');
  $('turn-arrow').classList.toggle('flag', arrive);
  $('turn-arrow').style.setProperty('--angle', arrive ? '0deg' : `${p.turn.angle}deg`);
  $('turn-distance').textContent = p.arrived ? 'Arrived' : formatDistance(p.toTurn);
  $('turn-road').textContent = arrive ? goal.name : p.turn.road || p.turn.text;
  $('turn-eta').textContent = p.arrived ? '' : `${formatDistance(p.left)}, arrive ${clock.format(Date.now() + p.seconds * 1000)}`;
}

// Twice per turn: once with time to prepare, once at the turn. Earlier when faster.
function announce(p) {
  if (!$('nav-voice').checked) return;
  const v = speed ?? 8, near = Math.max(35, v * 4), far = Math.max(200, v * 18);
  const stage = p.arrived ? 'done' : p.toTurn < near ? 'near' : p.toTurn < far ? 'far' : '';
  const key = `${p.turn.at}${stage}`;
  if (!stage || spoken === key || spoken === `${p.turn.at}near` && stage === 'far') return;
  spoken = key;
  say(stage === 'done' ? 'You have arrived' : stage === 'near' ? p.turn.text : `In ${formatDistance(p.toTurn).replace(' m', ' metres').replace(' km', ' kilometres')}, ${p.turn.text}`);
}

function say(text) {
  if (!window.speechSynthesis) return;
  speechSynthesis.cancel();
  speechSynthesis.speak(new SpeechSynthesisUtterance(text));
}

export function openDirections(query = '') {
  if (query) $('nav-query').value = query;
  navError('');
  $('nav-results').replaceChildren();
  $('nav-end').hidden = !route;
  $('nav-dialog').showModal();
}

function openGoogleMaps() {
  const q = $('nav-query').value.trim() || goal?.name;
  if (!q) return navError('Type a destination first.');
  window.open(`https://www.google.com/maps/dir/?api=1&travelmode=driving&dir_action=navigate&destination=${encodeURIComponent(q)}`, '_blank', 'noopener');
}

/* ---------- wiring ---------- */

export function init(h) {
  hooks = h;
  $('stand-ok').onclick = () => { store.set('stand-seen', true); $('stand-intro').close(); enter(); };
  $('stand-exit').onclick = exit;
  $('stand-music').onclick = $('music-change').onclick = () => openMusic();
  $('stand-nav').onclick = $('turn').onclick = () => openDirections();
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
  $('nav-form').onsubmit = searchPlace;
  $('nav-google').onclick = openGoogleMaps;
  $('nav-end').onclick = () => { endDirections(); $('nav-dialog').close(); };
  $('nav-voice').checked = store.get('voice', true);
  $('nav-voice').onchange = (e) => store.set('voice', e.target.checked);
  addEventListener('keydown', (e) => { if (active && e.key === 'Tab') showBar(); });

  // Opened from another app's Share menu (installed on Android): a song, or a place.
  const q = new URLSearchParams(location.search);
  const shared = ['title', 'text', 'url'].map((k) => q.get(k)).filter(Boolean).join('\n');
  if (shared) {
    history.replaceState(null, '', location.pathname);
    const m = parseMusic(shared);
    if (m) { remember(m); return 'Music added. Open Stand view to play it.'; }
    const place = shared.replace(/https?:\/\/\S+/g, '').split('\n').map((x) => x.trim()).filter(Boolean)[0];
    if (place) { $('nav-query').value = place; return 'Destination added. Open Stand view, then Directions.'; }
  }
  return '';
}
