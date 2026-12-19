import test from 'node:test';
import assert from 'node:assert/strict';
import { distance, launchUrl, mapUrl, parseMusic } from '../js/nav.js';

test('map links go to Google, with the place safely encoded', () => {
  const here = [77.2167, 28.6315], of = (u) => Object.fromEntries(new URL(u).searchParams);
  assert.deepEqual(of(mapUrl('Café & Bar #2', here)), { output: 'embed', saddr: '28.63150,77.21670', daddr: 'Café & Bar #2', dirflg: 'd' });
  assert.deepEqual(of(mapUrl('India Gate', null)), { output: 'embed', q: 'India Gate' });
  assert.deepEqual(of(mapUrl('', here)), { output: 'embed', q: '28.63150,77.21670', z: '15' });
  assert.equal(of(launchUrl('A & B')).destination, 'A & B');
  assert.ok(!launchUrl('').includes('destination'));
  for (const u of [mapUrl('x', here), launchUrl('x')]) assert.match(new URL(u).hostname, /^(maps|www)\.google\.com$/);
});

test('distances', () => {
  assert.ok(Math.abs(distance([77.2167, 28.6315], [77.2295, 28.6129]) - 2420) < 30);
});

test('music links: songs, playlists, albums, share text; nothing else', () => {
  const v = 'jNQXAC9IVRw', l = 'PLabcdefghij123';
  assert.deepEqual(parseMusic(`https://music.youtube.com/watch?v=${v}&list=${l}&si=x`), { video: v, list: l });
  assert.deepEqual(parseMusic(`https://music.youtube.com/playlist?list=${l}`), { video: null, list: l });
  assert.deepEqual(parseMusic(`https://music.youtube.com/browse/VL${l}`), { video: null, list: l });
  assert.deepEqual(parseMusic(`Listen to this https://youtu.be/${v}?si=abc`), { video: v, list: null });
  assert.deepEqual(parseMusic(`youtube.com/watch?v=${v}`), { video: v, list: null });
  for (const bad of ['', null, 'hello', 'https://evil.com/watch?v=' + v, `https://youtube.com.evil.com/watch?v=${v}`, 'https://youtube.com/'])
    assert.equal(parseMusic(bad), null);
});
