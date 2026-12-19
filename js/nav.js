// Google Maps and YouTube links. Pure functions, no DOM: tests/nav.test.mjs.

const RAD = Math.PI / 180;

/** Metres between two [lon, lat] points. */
export function distance(a, b) {
  const dy = (b[1] - a[1]) * RAD, dx = (b[0] - a[0]) * RAD;
  const h = Math.sin(dy / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dx / 2) ** 2;
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const at = (p) => `${p[1].toFixed(5)},${p[0].toFixed(5)}`;

/**
 * Google's map for showing inside the page: places matching the search around `here`,
 * or with `route`, the way there. Going straight to a route fails for "petrol pump":
 * Google then shows the whole world, or picks one in another city.
 */
export function mapUrl(search, here, route = false) {
  const place = search.replace(/\b(near|around|close to) me\b|\bnearby\b/gi, '').trim();
  const q = new URLSearchParams({ output: 'embed' });
  if (route && place && here) { q.set('saddr', at(here)); q.set('daddr', place); q.set('dirflg', 'd'); } else if (place) {
    q.set('q', place);
    if (here) { q.set('ll', at(here)); q.set('z', '14'); }
  } else if (here) { q.set('q', at(here)); q.set('z', '15'); }
  return `https://maps.google.com/maps?${q}`;
}

/** Opens Google Maps itself: navigating to `place`, or asking where to go. */
export function launchUrl(place) {
  const q = new URLSearchParams({ api: '1', travelmode: 'driving' });
  if (place) { q.set('destination', place); q.set('dir_action', 'navigate'); }
  return `https://www.google.com/maps/dir/?${q}`;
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
