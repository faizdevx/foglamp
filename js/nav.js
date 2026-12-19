// Route following and link parsing. Pure functions, no DOM: tests/nav.test.mjs.

const RAD = Math.PI / 180;

/** Metres between two [lon, lat] points. */
export function distance(a, b) {
  const dy = (b[1] - a[1]) * RAD, dx = (b[0] - a[0]) * RAD;
  const h = Math.sin(dy / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dx / 2) ** 2;
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const TURN = { uturn: 180, 'sharp right': 135, right: 90, 'slight right': 45, straight: 0, 'slight left': -45, left: -90, 'sharp left': -135 };
const ORDINAL = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth'];

/** Words and arrow angle for one OSRM step. Null for steps that need no action. */
export function instruction({ maneuver: { type, modifier, exit }, name }) {
  const onto = name ? ` onto ${name}` : '';
  const angle = TURN[modifier] ?? 0;
  if (type === 'arrive') return { text: 'Arrive', road: '', angle: null };
  if (/^exit (roundabout|rotary)$/.test(type) || type === 'depart' || type === 'notification') return null;
  if ((type === 'roundabout' || type === 'rotary') && !exit)
    return { text: `Enter the roundabout${onto}`, road: name || 'Roundabout', angle };
  if (type === 'roundabout' || type === 'rotary')
    return { text: `At the roundabout, take the ${ORDINAL[exit] ?? 'marked'} exit${onto}`, road: `Exit ${exit}${name ? ', ' + name : ''}`, angle };
  if (modifier === 'uturn') return { text: `Make a U-turn${onto}`, road: name, angle };
  if (type === 'new name' || type === 'continue') {
    if (!angle) return null;
  }
  if (type === 'merge') return { text: `Merge${onto}`, road: name, angle };
  if (type === 'on ramp' || type === 'off ramp') return { text: `Take the ${angle < 0 ? 'left ' : angle > 0 ? 'right ' : ''}ramp${onto}`, road: name, angle };
  if (type === 'fork') return { text: `Keep ${angle < 0 ? 'left' : angle > 0 ? 'right' : 'straight'}${onto}`, road: name, angle };
  const way = { 45: 'Turn slightly right', '-45': 'Turn slightly left', 135: 'Turn sharp right', '-135': 'Turn sharp left', 90: 'Turn right', '-90': 'Turn left' }[angle] ?? 'Go straight';
  return { text: way + onto, road: name, angle };
}

/** Turn an OSRM route into something that can be followed. */
export function buildRoute(route) {
  const coords = route.geometry.coordinates, along = [0];
  for (let i = 1; i < coords.length; i++) along.push(along[i - 1] + distance(coords[i - 1], coords[i]));
  const total = along.at(-1), turns = [];
  const scale = route.distance ? total / route.distance : 1;
  let at = 0;
  for (const leg of route.legs) for (const step of leg.steps) {
    const t = instruction(step);
    if (t) turns.push({ ...t, at: at * scale });
    at += step.distance;
  }
  if (turns.length) turns.at(-1).at = total;
  return { coords, along, total, duration: route.duration, turns, seg: 0 };
}

/**
 * Where is `pos` on the route? Looks near the last known place first, so a road
 * that crosses itself doesn't confuse it, and searches everywhere only if lost.
 */
export function follow(route, pos) {
  const { coords, along } = route, kx = Math.cos(pos[1] * RAD) * 111320, ky = 110540;
  const search = (from, to) => {
    let best = { off: Infinity };
    for (let i = from; i < to; i++) {
      const ax = (coords[i][0] - pos[0]) * kx, ay = (coords[i][1] - pos[1]) * ky;
      const bx = (coords[i + 1][0] - pos[0]) * kx, by = (coords[i + 1][1] - pos[1]) * ky;
      const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
      const t = len ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len)) : 0;
      const off = Math.hypot(ax + t * dx, ay + t * dy);
      if (off < best.off) best = { off, seg: i, at: along[i] + t * (along[i + 1] - along[i]) };
    }
    return best;
  };
  const last = coords.length - 1;
  let end = route.seg + 1;
  while (end < last && along[end] - along[route.seg] < 600) end++;
  let hit = search(Math.max(0, route.seg - 3), end);
  if (hit.off > 60) hit = search(0, last);
  if (hit.off <= 60) route.seg = hit.seg;
  const left = Math.max(0, route.total - hit.at);
  const turn = route.turns.find((t) => t.at > hit.at + 8) ?? route.turns.at(-1);
  return {
    off: hit.off, left, turn,
    toTurn: Math.max(0, turn.at - hit.at),
    seconds: route.total ? (route.duration * left) / route.total : 0,
    arrived: left < 25,
  };
}

/** 35 -> "30 m", 1240 -> "1.2 km" */
export function formatDistance(m) {
  if (m < 10) return 'Now';
  if (m < 300) return `${Math.round(m / 10) * 10} m`;
  if (m < 975) return `${Math.round(m / 50) * 50} m`;
  return `${(m / 1000).toFixed(m < 9950 ? 1 : 0)} km`;
}

/** Song and playlist ids from a YouTube or YouTube Music link (or text holding one). */
export function parseMusic(text) {
  for (const raw of String(text ?? '').match(/(?:https?:\/\/)?[\w.-]*youtu[\w.-]*\/\S+/gi) ?? []) {
    let u;
    try { u = new URL(/^https?:/i.test(raw) ? raw : 'https://' + raw); } catch { continue; }
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    if (host !== 'youtube.com' && host !== 'youtu.be') continue;
    const id = (s, re) => (s && re.test(s) ? s : null);
    const path = u.pathname.split('/').filter(Boolean);
    const list = id(u.searchParams.get('list'), /^[\w-]{10,}$/)
      ?? (path[0] === 'browse' ? id(path[1]?.replace(/^VL/, ''), /^(PL|OLAK5uy_|RD)[\w-]+$/) : null);
    const video = id(u.searchParams.get('v'), /^[\w-]{11}$/)
      ?? id(host === 'youtu.be' ? path[0] : ['shorts', 'live', 'embed'].includes(path[0]) ? path[1] : null, /^[\w-]{11}$/);
    if (list || video) return { list, video };
  }
  return null;
}
