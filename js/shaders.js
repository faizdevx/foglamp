// GLSL for each stage. Order of use is in pipeline.js.

const HEAD = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 o;
float luma(vec3 c) { return dot(c, vec3(.299, .587, .114)); }
// Colour of the fog at p: one value for the whole frame by day, local at night.
// Half the local tint is kept; using all of it turns unlit sky purple.
vec3 ambient(sampler2D amb, vec2 p, vec3 A, float local) {
  vec3 c = max(texture(amb, p).rgb, .04);
  return mix(mix(A, vec3(luma(A)), local * .5), mix(c, vec3(luma(c)), .5), local);
}
`;

export const VERT = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2. - 1., 0., 1.);
}`;

// Aligned, motion-adaptive frame merge (idea: Hasinoff 2016, Liba 2019).
// Alpha holds how many frames each pixel has accumulated.
export const MERGE = HEAD + `
uniform sampler2D uSrc, uHist;
uniform vec2 uPx;       // 1 / size
uniform vec2 uCurShift; // where this frame's content sits relative to the output
uniform vec2 uHistShift;
uniform float uZoom, uCap, uReset;
vec3 src(vec2 p) { return texture(uSrc, (p - .5) / uZoom + .5).rgb; }
// 5-tap Catmull-Rom: keeps the history sharp while it is re-sampled every frame.
vec4 cubic(vec2 p) {
  vec2 s = p / uPx, c = floor(s - .5) + .5, f = s - c;
  vec2 w0 = f * (-.5 + f * (1. - .5 * f)), w1 = 1. + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (.5 + f * (2. - 1.5 * f)), w3 = f * f * (-.5 + .5 * f);
  vec2 w12 = w1 + w2, t0 = (c - 1.) * uPx, t3 = (c + 2.) * uPx, t12 = (c + w2 / w12) * uPx;
  vec4 r = texture(uHist, vec2(t12.x, t0.y)) * w12.x * w0.y
    + texture(uHist, vec2(t0.x, t12.y)) * w0.x * w12.y
    + texture(uHist, t12) * w12.x * w12.y
    + texture(uHist, vec2(t3.x, t12.y)) * w3.x * w12.y
    + texture(uHist, vec2(t12.x, t3.y)) * w12.x * w3.y;
  return r / (w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y);
}
void main() {
  vec2 cp = uv + uCurShift, hp = uv + uHistShift;
  vec3 cur = src(cp);
  bool curIn = all(equal(clamp(cp, 0., 1.), cp)), histIn = all(equal(clamp(hp, 0., 1.), hp));
  if (uReset > .5 || !histIn) { o = vec4(cur, 1.); return; }
  bool still = dot(uHistShift, uHistShift) == 0.;
  vec4 h = still ? texture(uHist, hp) : max(cubic(hp), 0.);
  float n = texture(uHist, hp).a;
  if (!curIn) { o = vec4(h.rgb, n); return; }
  vec3 mc = cur * 2., mh = h.rgb * 2.;
  for (int i = 0; i < 4; i++) { // each tap lands between pixels, so it averages four
    vec2 d = vec2[4](vec2(1.5,.5), vec2(-.5,1.5), vec2(-1.5,-.5), vec2(.5,-1.5))[i] * uPx;
    mc += src(cp + d) * 2.;
    mh += texture(uHist, hp + d).rgb * 2.;
  }
  vec3 e = abs(mc - mh) / 10.;
  float diff = max(e.r, max(e.g, e.b));
  // Sensor noise grows with signal, so the "did it really move" test does too.
  float tol = .012 + .042 * sqrt(luma(mh) / 10.);
  n = min(n * (1. - smoothstep(tol, tol * 2.5, diff)) + 1., uCap);
  o = vec4(mix(h.rgb, cur, 1. / n), n);
}`;

// Small copy of the camera frame for the CPU to measure.
export const THUMB = HEAD + `
uniform sampler2D uSrc;
uniform vec2 uPx;
uniform float uZoom;
void main() {
  vec3 s = vec3(0.);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++)
    s += texture(uSrc, (uv + (vec2(i, j) - 1.5) * .25 * uPx - .5) / uZoom + .5).rgb;
  o = vec4(s / 16., 1.);
}`;

export const DOWN = HEAD + `
uniform sampler2D uTex;
uniform vec2 uPx; // 1 / output size
uniform float uBaseZoom;
void main() {
  vec3 s = vec3(0.);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++)
    s += texture(uTex, (uv + (vec2(i, j) - 1.5) * .25 * uPx - .5) / uBaseZoom + .5).rgb;
  o = vec4(s / 16., 1.);
}`;

// Per-channel local maximum: ambient light that can differ across the frame
// (maximum reflectance prior, Zhang 2017). For street lamps in night fog.
export const MAXF = HEAD + `
uniform sampler2D uTex; uniform vec2 uStep;
void main() {
  vec3 m = vec3(0.);
  for (int i = -8; i <= 8; i++) m = max(m, texture(uTex, uv + float(i) * uStep).rgb);
  o = vec4(m, 1.);
}`;

export const BOX = HEAD + `
uniform sampler2D uTex; uniform vec2 uStep; uniform int uR;
void main() {
  // Sampling between pixels reads two at once. uR must be even.
  vec4 s = texture(uTex, uv);
  for (int i = 1; i < uR; i += 2) {
    vec2 d = (float(i) + .5) * uStep;
    s += 2. * (texture(uTex, uv + d) + texture(uTex, uv - d));
  }
  o = s / float(2 * uR + 1);
}`;

// Dark channel, first direction: min over RGB of I/A and over the row.
export const DARK_H = HEAD + `
uniform sampler2D uTex, uAmb; uniform vec2 uStep; uniform vec3 uA; uniform float uLocal;
void main() {
  float m = 1.;
  for (int i = -4; i <= 4; i++) {
    vec2 p = uv + float(i) * uStep;
    vec3 c = texture(uTex, p).rgb / ambient(uAmb, p, uA, uLocal);
    m = min(m, min(c.r, min(c.g, c.b)));
  }
  o = vec4(m);
}`;

// Second direction, then transmission t = 1 - omega * dark, packed with the
// guide for the guided filter. Values are centred on 0 to save half-float bits.
export const DARK_V = HEAD + `
uniform sampler2D uTex, uGuide; uniform vec2 uStep;
void main() {
  float m = 1.;
  for (int i = -4; i <= 4; i++) m = min(m, texture(uTex, uv + float(i) * uStep).r);
  float p = .5 - .95 * m, g = luma(texture(uGuide, uv).rgb) - .5;
  o = vec4(g, g * g, p, g * p);
}`;

// Illumination = max(R,G,B) (LIME, Guo 2017), self-guided.
export const ILLUM = HEAD + `
uniform sampler2D uTex;
void main() {
  vec3 c = clamp(texture(uTex, uv).rgb, 0., 1.);
  float q = max(c.r, max(c.g, c.b)) - .5;
  o = vec4(q, q * q, q, q * q);
}`;

// Guided filter linear coefficients (He & Sun 2015, algorithm 2).
export const COEFF = HEAD + `
uniform sampler2D uTex; uniform float uEps;
void main() {
  vec4 m = texture(uTex, uv);
  float a = (m.a - m.r * m.b) / (max(m.g - m.r * m.r, 0.) + uEps);
  o = vec4(a, m.b - a * m.r, m.b, 1.); // third value: plain smooth map, used as depth
}`;

// J = (I - A) / max(t, t0) + A  (He 2011, eq. 22), on the small map only.
export const DEHAZE = HEAD + `
uniform sampler2D uTex, uFogAB, uAmb; uniform vec3 uA; uniform float uLocal, uT0, uOmega;
void main() {
  vec3 c = texture(uTex, uv).rgb;
  if (uOmega < .01) { o = vec4(c, 1.); return; }
  vec2 ab = texture(uFogAB, uv).rg;
  float t = clamp(1. - uOmega * (.5 - ab.x * (luma(c) - .5) - ab.y), uT0, 1.);
  vec3 A = ambient(uAmb, uv, uA, uLocal);
  o = vec4(clamp((c - A) / t + A, 0., 1.), t);
}`;

// Everything that needs full resolution, in a single pass: denoise, remove fog,
// sharpen, brighten, colour, overlays. One pass matters on phones, where writing
// and re-reading full-size buffers costs more than the arithmetic does.
const finalPass = (taps) => HEAD + `
uniform sampler2D uTex, uFogAB, uLitAB, uAmb, uSrc;
uniform vec2 uPx, uLevels, uTilt;
uniform vec3 uA;
uniform float uBaseZoom, uNoise, uLocal, uOmega, uT0, uBoost, uSharp, uSat, uSplit, uZoom, uTime, uOverlay;
const int N = ${taps.length};
const vec2 TAPS[N] = vec2[N](${taps.map(([x, y]) => `vec2(${x.toFixed(2)},${y.toFixed(2)})`).join(',')});
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233)) + uTime) * 43758.5453); }
vec4 base(vec2 p) { return texture(uTex, (p - .5) / uBaseZoom + .5); }
void main() {
  vec2 p = uv;
  // 3D view: near things shift more than far ones. Fog thickness is the depth.
  if (uTilt != vec2(0.)) {
    p = (p - .5) * (1. - 1.2 * length(uTilt)) + .5;
    p += uTilt * (texture(uFogAB, p).b + .5 - .6);
  }
  if (uv.x < uSplit) { o = vec4(texture(uSrc, (p - .5) / uZoom + .5).rgb, 1.); return; }

  // Edge-preserving denoise; colour noise is filtered harder than detail. Backs off
  // where many frames were already merged (their count is in alpha).
  vec4 c0 = base(p);
  float y0 = luma(c0.rgb), w = 1.;
  float s = uNoise * (.02 + .12 * sqrt(y0)) / sqrt(max(c0.a, 1.));
  float ky = 1. / (2. * s * s + 1e-6), kc = ky / 9.;
  float ys = y0, yw = 1., cw = 1., blur = y0;
  vec3 cs = c0.rgb - y0;
  vec2 grad = vec2(0.);
  for (int i = 0; i < N; i++) {
    vec3 q = base(p + TAPS[i] * uPx).rgb;
    float y = luma(q), g = exp(-dot(TAPS[i], TAPS[i]) / 5.), e = (y - y0) * (y - y0);
    float a = g * exp(-e * ky), b = g * exp(-e * kc);
    ys += a * y; yw += a; cs += b * (q - y); cw += b;
    blur += g * y; w += g;
    grad += TAPS[i] * y * g;
  }
  float yd = ys / yw;
  vec3 c = yd + cs / cw;

  // J = (I - A) / max(t, t0) + A  (He 2011, eq. 22)
  vec3 fog = texture(uFogAB, p).rgb;
  float t = 1.;
  if (uOmega >= .01) {
    t = clamp(1. - uOmega * (.5 - fog.x * (yd - .5) - fog.y), uT0, 1.);
    vec3 A = ambient(uAmb, p, uA, uLocal);
    c = clamp((c - A) / t + A, 0., 1.);
  }

  vec2 ab = texture(uLitAB, p).rg;
  float q = max(c.r, max(c.g, c.b));
  float L = clamp(ab.x * (q - .5) + ab.y + .5, 0., 1.);

  // Local contrast, with a soft threshold so leftover noise is not sharpened.
  // Less of it where fog was thick and the signal is already amplified.
  float d = (yd - blur / w) / t, th = .006 + .012 * uBoost;
  c += sign(d) * min(max(abs(d) - th, 0.), .12) * uSharp * mix(.5, 1., t);

  float range = uLevels.y - uLevels.x;
  c = clamp((c - uLevels.x) / range, 0., 1.);
  L = clamp((L - uLevels.x) / range, 0., 1.);

  // Zero-DCE light-enhancement curve, 8 iterations. The per-pixel strength comes
  // from the illumination map in closed form rather than from a neural network.
  float a = clamp(pow(L + .015, -.1 * uBoost) - 1., 0., 1.);
  for (int i = 0; i < 8; i++) c += a * c * (1. - c);

  float y = luma(c);
  // Where fog or darkness let almost no light through, colour is mostly amplified noise: mute it.
  c = mix(vec3(y), c, uSat * smoothstep(.05, .7, t) * smoothstep(-.02, .06, q));

  if (uOverlay == 1.) { // outlines of what the fog or the dark was hiding
    float edge = length(grad) / w / (t * sqrt(L + .05));
    c = mix(c, vec3(1., .82, .3), .85 * smoothstep(.05, .13, edge));
  } else if (uOverlay == 2.) { // distance, judged by fog thickness: warm near, blue far
    float z = 1. - smoothstep(.15, .95, fog.z + .5);
    vec3 tint = z < .5 ? mix(vec3(1., .72, .2), vec3(.35, .85, .6), z * 2.) : mix(vec3(.35, .85, .6), vec3(.25, .45, 1.), z * 2. - 1.);
    float band = abs(fract(z * 10.) - .5) / max(fwidth(z * 10.), 1e-4);
    c = mix(c, tint * (.25 + y), .5) + .18 * (1. - smoothstep(.5, 1.5, band));
  }
  c += (hash(gl_FragCoord.xy) - .5) / 255.;
  o = vec4(clamp(c, 0., 1.), 1.);
}`;

const ring = [];
for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++)
  if ((i || j) && Math.abs(i) + Math.abs(j) <= 2) ring.push([i, j]);
export const FINAL = finalPass(ring);
// Four reads placed between pixels, so each one averages four.
export const FINAL_LITE = finalPass([[1.5, 0.5], [-0.5, 1.5], [-1.5, -0.5], [0.5, -1.5]]);
