import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRoute, distance, follow, formatDistance, instruction, parseMusic } from '../js/nav.js';

// 1 km east, then 1 km north, starting in Delhi.
const lon = (m) => 77.2 + m / (111320 * Math.cos(28.6 * Math.PI / 180));
const lat = (m) => 28.6 + m / 111195;
const osrm = () => ({
  distance: 2000, duration: 200,
  geometry: { coordinates: [[lon(0), lat(0)], [lon(500), lat(0)], [lon(1000), lat(0)], [lon(1000), lat(1000)]] },
  legs: [{ steps: [
    { distance: 400, name: 'First Road', maneuver: { type: 'depart' } },
    { distance: 600, name: 'Second Road', maneuver: { type: 'new name', modifier: 'straight' } },
    { distance: 1000, name: 'Ring Road', maneuver: { type: 'turn', modifier: 'left' } },
    { distance: 0, name: '', maneuver: { type: 'arrive' } },
  ] }],
});

test('route keeps only the steps a driver must act on', () => {
  const r = buildRoute(osrm());
  assert.deepEqual(r.turns.map((t) => t.text), ['Turn left onto Ring Road', 'Arrive']);
  assert.ok(Math.abs(r.total - 2000) < 10);
  assert.ok(Math.abs(r.turns[0].at - 1000) < 10);
});

test('follow counts down to the turn, then moves to the next one', () => {
  const r = buildRoute(osrm());
  let p = follow(r, [lon(200), lat(5)]);
  assert.ok(Math.abs(p.toTurn - 800) < 10 && p.off < 8);
  assert.equal(p.turn.road, 'Ring Road');
  assert.ok(Math.abs(p.seconds - 180) < 3);
  p = follow(r, [lon(1000), lat(300)]);
  assert.equal(p.turn.text, 'Arrive');
  assert.ok(Math.abs(p.left - 700) < 10 && !p.arrived);
  assert.ok(follow(r, [lon(1000), lat(990)]).arrived);
});

test('follow reports being off the route, and recovers after a GPS gap', () => {
  const r = buildRoute(osrm());
  assert.ok(follow(r, [lon(300), lat(400)]).off > 300);
  assert.ok(follow(r, [lon(1000), lat(900)]).off < 5);
});

test('roundabouts name the exit; leaving one is not announced', () => {
  const r = instruction({ name: 'Ashoka Road', maneuver: { type: 'rotary', modifier: 'left', exit: 2 } });
  assert.equal(r.text, 'At the roundabout, take the second exit onto Ashoka Road');
  assert.equal(r.road, 'Exit 2, Ashoka Road');
  assert.equal(instruction({ name: '', maneuver: { type: 'roundabout', modifier: 'slight left' } }).road, 'Roundabout');
  assert.equal(instruction({ name: 'x', maneuver: { type: 'exit rotary', modifier: 'left' } }), null);
  assert.equal(instruction({ name: '', maneuver: { type: 'continue', modifier: 'uturn' } }).text, 'Make a U-turn');
});

test('distances', () => {
  assert.ok(Math.abs(distance([77.2167, 28.6315], [77.2295, 28.6129]) - 2420) < 30);
  assert.deepEqual([4, 34, 320, 980, 1240, 12400].map(formatDistance), ['Now', '30 m', '300 m', '1.0 km', '1.2 km', '12 km']);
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
