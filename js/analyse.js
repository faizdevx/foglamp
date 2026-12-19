// CPU-side measurements on a ~160px thumbnail of each frame.
// Pure functions, no DOM: covered by tests/analyse.test.mjs.

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export function toLuma(rgba, w, h) {
  const out = new Float32Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += 4)
    out[i] = (0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]) / 255;
  return out;
}

/** Dark channel (He et al. eq. 5): min over RGB, then min over a local patch. */
export function darkChannel(rgba, w, h, r = 2) {
  const m = new Float32Array(w * h);
  for (let i = 0, j = 0; i < m.length; i++, j += 4)
    m[i] = Math.min(rgba[j], rgba[j + 1], rgba[j + 2]) / 255;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = 1;
      for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) v = Math.min(v, m[y * w + k]);
      tmp[y * w + x] = v;
    }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = 1;
      for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) v = Math.min(v, tmp[k * w + x]);
      out[y * w + x] = v;
    }
  return out;
}

/**
 * Scene statistics. `airlight` follows He et al. sec. 4.3 (top 0.1% of the dark
 * channel), but averages those pixels instead of taking the single brightest,
 * which keeps it steadier from one video frame to the next.
 */
export function analyse(rgba, w, h) {
  const dark = darkChannel(rgba, w, h);
  const n = w * h;
  const hist = new Uint32Array(256);
  let darkSum = 0;
  for (let i = 0; i < n; i++) {
    hist[Math.round(dark[i] * 255)]++;
    darkSum += dark[i];
  }
  const want = Math.max(4, Math.round(n * 0.001));
  let cut = 255;
  for (let c = 0; cut > 0; cut--) {
    c += hist[cut];
    if (c >= want) break;
  }
  const A = [0, 0, 0];
  let count = 0, luma = 0;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    luma += 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    if (Math.round(dark[i] * 255) >= cut) {
      A[0] += rgba[j]; A[1] += rgba[j + 1]; A[2] += rgba[j + 2];
      count++;
    }
  }
  const airlight = A.map((v) => clamp(v / count / 255, 0.05, 1));
  luma /= n * 255;
  const haze = darkSum / n / Math.max(...airlight);
  return {
    airlight,
    luma,
    haze,
    // 0..1 scores used by Auto mode.
    fog: smoothstep(0.28, 0.6, haze) * smoothstep(0.1, 0.3, luma),
    night: 1 - smoothstep(0.12, 0.36, luma),
  };
}

function half(src, w, h) {
  const W = w >> 1, H = h >> 1, out = new Float32Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = 2 * y * w + 2 * x;
      out[y * W + x] = (src[i] + src[i + 1] + src[i + w] + src[i + w + 1]) / 4;
    }
  return { d: out, w: W, h: H };
}

/** Mean-removed SAD between ref(x) and mov(x + d) for an integer shift. */
function cost(ref, mov, dx, dy) {
  const { w, h } = ref;
  const x0 = Math.max(0, -dx), x1 = Math.min(w, w - dx);
  const y0 = Math.max(0, -dy), y1 = Math.min(h, h - dy);
  const n = (x1 - x0) * (y1 - y0);
  let mean = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) mean += mov.d[(y + dy) * w + x + dx] - ref.d[y * w + x];
  mean /= n;
  let s = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) s += Math.abs(mov.d[(y + dy) * w + x + dx] - ref.d[y * w + x] - mean);
  return s / n;
}

/** Global Lucas-Kanade refinement. Also solves for a brightness offset. */
function refine(ref, mov, dx, dy, iterations) {
  const { w, h } = ref;
  for (let it = 0; it < iterations; it++) {
    const ix = Math.floor(dx), iy = Math.floor(dy), fx = dx - ix, fy = dy - iy;
    const x0 = Math.max(1, 1 - ix), x1 = Math.min(w - 1, w - 2 - ix);
    const y0 = Math.max(1, 1 - iy), y1 = Math.min(h - 1, h - 2 - iy);
    let n = 0, sx = 0, sy = 0, se = 0, sxx = 0, syy = 0, sxy = 0, sxe = 0, sye = 0;
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const i = y * w + x, j = (y + iy) * w + x + ix;
        const m = (mov.d[j] * (1 - fx) + mov.d[j + 1] * fx) * (1 - fy)
          + (mov.d[j + w] * (1 - fx) + mov.d[j + w + 1] * fx) * fy;
        const gx = (ref.d[i + 1] - ref.d[i - 1]) / 2, gy = (ref.d[i + w] - ref.d[i - w]) / 2;
        const e = ref.d[i] - m;
        n++; sx += gx; sy += gy; se += e;
        sxx += gx * gx; syy += gy * gy; sxy += gx * gy; sxe += gx * e; sye += gy * e;
      }
    if (n < 64) return null;
    sxx -= (sx * sx) / n; syy -= (sy * sy) / n; sxy -= (sx * sy) / n;
    sxe -= (sx * se) / n; sye -= (sy * se) / n;
    const det = sxx * syy - sxy * sxy;
    if (det < 1e-7 * n) return null; // not enough texture to lock on to
    const ux = (syy * sxe - sxy * sye) / det, uy = (sxx * sye - sxy * sxe) / det;
    if (Math.abs(ux) > 2 || Math.abs(uy) > 2) return null;
    dx += ux; dy += uy;
    if (Math.hypot(ux, uy) < 0.01) break;
  }
  return [dx, dy];
}

/**
 * Hand-shake between two luma thumbnails: the shift d with ref(x) ~ mov(x + d),
 * in thumbnail pixels (y down). Coarse search, then sub-pixel refinement.
 * Returns null when the frames cannot be matched.
 */
export function estimateShift(refLuma, movLuma, w, h) {
  const r0 = { d: refLuma, w, h }, m0 = { d: movLuma, w, h };
  const r1 = half(refLuma, w, h), m1 = half(movLuma, w, h);
  const r2 = half(r1.d, r1.w, r1.h), m2 = half(m1.d, m1.w, m1.h);
  let best = [0, 0], bestCost = cost(r2, m2, 0, 0) * 0.98; // small bias to "no motion"
  for (let dy = -4; dy <= 4; dy++)
    for (let dx = -4; dx <= 4; dx++) {
      const c = cost(r2, m2, dx, dy);
      if (c < bestCost) { bestCost = c; best = [dx, dy]; }
    }
  const a = refine(r1, m1, best[0] * 2, best[1] * 2, 6);
  return a && refine(r0, m0, a[0] * 2, a[1] * 2, 6);
}

/** Black and white points (1st / 99th percentile) from an RGBA8 readback. */
export function levels(rgba) {
  const lo = new Uint32Array(256), hi = new Uint32Array(256);
  const n = rgba.length / 4;
  for (let j = 0; j < rgba.length; j += 4) {
    lo[Math.min(rgba[j], rgba[j + 1], rgba[j + 2])]++;
    hi[Math.max(rgba[j], rgba[j + 1], rgba[j + 2])]++;
  }
  let a = 0, b = 255;
  for (let c = 0; a < 255; a++) if ((c += lo[a]) > n * 0.01) break;
  for (let c = 0; b > 0; b--) if ((c += hi[b]) > n * 0.01) break;
  return [a / 255, b / 255];
}
