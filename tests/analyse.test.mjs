import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse, darkChannel, estimateShift, levels } from '../js/analyse.js';

const W = 160, H = 90;
let seed = 1;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
// Smooth, textured scene that can be sampled at any sub-pixel position.
const waves = Array.from({ length: 24 }, () => [rnd() * 0.5 - 0.25, rnd() * 0.5 - 0.25, rnd() * 6.28]);
const scene = (x, y) => 0.5 + waves.reduce((s, [a, b, p]) => s + Math.sin(a * x + b * y + p), 0) / 24;
const shot = (dx, dy, noise = 0, gain = 0) => {
  const o = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
    o[y * W + x] = scene(x - dx, y - dy) + gain + (rnd() - 0.5) * noise;
  return o;
};
const rgba = (f) => {
  const o = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { const c = f(i % W, (i / W) | 0); o.set([c[0] * 255, c[1] * 255, c[2] * 255, 255], i * 4); }
  return o;
};

test('estimateShift recovers sub-pixel and large hand shake, even with noise', () => {
  for (const [dx, dy] of [[0, 0], [0.3, -0.2], [2.4, 1.7], [-9.5, 6.25], [14, -11]]) {
    const d = estimateShift(shot(0, 0, 0.1), shot(dx, dy, 0.1), W, H);
    assert.ok(d, `no match for ${dx},${dy}`);
    assert.ok(Math.hypot(d[0] - dx, d[1] - dy) < 0.1, `${d} vs ${dx},${dy}`);
  }
});

test('estimateShift ignores exposure changes between frames', () => {
  const d = estimateShift(shot(0, 0), shot(3, 2, 0, 0.1), W, H);
  assert.ok(Math.hypot(d[0] - 3, d[1] - 2) < 0.1);
});

test('estimateShift refuses a blank wall rather than guessing', () => {
  const flat = new Float32Array(W * H).fill(0.4);
  assert.equal(estimateShift(flat, flat, W, H), null);
});

test('dark channel is a local minimum over colour and space', () => {
  const d = darkChannel(rgba((x, y) => (x === 50 && y === 40 ? [0, 1, 1] : [1, 1, 1])), W, H, 2);
  assert.equal(d[40 * W + 50], 0);
  assert.equal(d[42 * W + 52], 0);
  assert.equal(d[43 * W + 50], 1);
});

test('airlight is read from synthetic fog, and scenes are told apart', () => {
  const A = [0.8, 0.84, 0.9];
  const clear = (x, y) => ((x >> 2) + (y >> 2)) % 3 ? [0.1, 0.4, 0.15] : [0.7, 0.5, 0.05];
  const fog = (x, y) => { const t = Math.max(0.05, y / H); return clear(x, y).map((v, i) => v * t + A[i] * (1 - t)); };
  const f = analyse(rgba(fog), W, H);
  f.airlight.forEach((v, i) => assert.ok(Math.abs(v - A[i]) < 0.06));
  assert.ok(f.fog > 0.5 && f.night < 0.1);
  const c = analyse(rgba(clear), W, H);
  assert.ok(c.fog < 0.1);
  const n = analyse(rgba((x, y) => clear(x, y).map((v) => v * 0.1)), W, H);
  assert.ok(n.night > 0.9 && n.fog < 0.1);
});

test('levels finds black and white points', () => {
  const [a, b] = levels(rgba((x) => { const v = 0.2 + (0.6 * x) / W; return [v, v, v]; }));
  assert.ok(Math.abs(a - 0.2) < 0.02 && Math.abs(b - 0.8) < 0.02);
});
