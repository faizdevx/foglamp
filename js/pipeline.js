import * as S from './shaders.js?v=5';
import { analyse, toLuma, estimateShift, levels } from './analyse.js?v=5';

const LOW = 320;   // long edge of the maps used for fog and light estimation
const THUMB = 160; // long edge of the thumbnail the CPU measures
const lerp = (a, b, t) => a + (b - a) * t;

export class Pipeline {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('no-webgl2');
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float'))
      throw new Error('no-float-targets');
    this.gl = gl;
    this.canvas = canvas;
    this.prog = {};
    for (const k of ['MERGE', 'THUMB', 'DOWN', 'MAXF', 'BOX', 'DARK_H', 'DARK_V', 'ILLUM', 'COEFF', 'DEHAZE', 'FINAL', 'FINAL_LITE'])
      this.prog[k] = this.#program(S[k]);
    gl.bindVertexArray(gl.createVertexArray());
    this.src = this.#texture();
    this.pending = {}; // pixel buffers waiting to be read, by name
    this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.zoom = 1;
    this.reset();
  }

  #program(frag) {
    const gl = this.gl, p = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, S.VERT], [gl.FRAGMENT_SHADER, frag]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, code);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost())
        throw new Error('shader: ' + gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost())
      throw new Error('link: ' + gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const { name, type } = gl.getActiveUniform(p, i);
      u[name] = { loc: gl.getUniformLocation(p, name), type };
    }
    return { p, u };
  }

  #texture() {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [['MIN_FILTER', 'LINEAR'], ['MAG_FILTER', 'LINEAR'], ['WRAP_S', 'CLAMP_TO_EDGE'], ['WRAP_T', 'CLAMP_TO_EDGE']])
      gl.texParameteri(gl.TEXTURE_2D, gl['TEXTURE_' + k], gl[v]);
    return t;
  }

  #target(w, h, half = true) {
    const gl = this.gl, tex = this.#texture();
    gl.texStorage2D(gl.TEXTURE_2D, 1, half ? gl.RGBA16F : gl.RGBA8, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb, w, h };
  }

  #free(...names) {
    for (const n of names) {
      const t = this.t?.[n];
      if (!t) continue;
      this.gl.deleteTexture(t.tex);
      this.gl.deleteFramebuffer(t.fb);
      delete this.t[n];
    }
  }

  /** Set the working size. `long` is the longest edge in pixels. */
  resize(srcW, srcH, long) {
    const k = Math.min(1, long / Math.max(srcW, srcH), this.maxSize / Math.max(srcW, srcH));
    const even = (x) => Math.max(2, Math.round((x * k) / 2) * 2);
    const w = even(srcW), h = even(srcH);
    if (this.w === w && this.h === h) return;
    this.w = this.canvas.width = w;
    this.h = this.canvas.height = h;
    this.#free('histA', 'histB');
    const fit = (edge) => [w, h].map((x) => Math.max(2, Math.round((x * edge) / Math.max(w, h))));
    const [lw, lh] = fit(LOW), [mw, mh] = fit(64), [tw, th] = fit(THUMB);
    // The small maps depend only on the picture's shape, so most resizes keep them.
    if (this.t?.low?.w !== lw || this.t.low.h !== lh) {
      this.#free(...Object.keys(this.t ?? {}));
      this.t = {};
      for (const n of ['low', 'amb', 'x', 'y', 'clear', 'fogAB', 'litAB']) this.t[n] = this.#target(lw, lh);
      this.t.meter = this.#target(mw, mh, false);
      this.t.thumb = this.#target(tw, th, false);
      this.px = new Uint8Array(tw * th * 4);
      this.mapped = false;
      this.#forget();
    }
    this.restart();
  }

  /** Forget everything learned from earlier frames. */
  reset() {
    this.stats = this.lv = null;
    this.mapped = false;
    this.#forget();
    this.restart();
  }

  /** Drop the merged frames but keep what is known about the scene. */
  restart() {
    this.prevLuma = this.refLuma = null;
    this.fresh = true;
    this.frames = 0;
    if (this.fence) { this.gl.deleteSync(this.fence); this.fence = null; }
  }

  #draw(name, dst, uniforms) {
    const gl = this.gl, { p, u } = this.prog[name];
    gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.fb : null);
    gl.viewport(0, 0, dst ? dst.w : this.w, dst ? dst.h : this.h);
    // Tells tiled (phone) GPUs not to load the old contents back in first.
    gl.invalidateFramebuffer(gl.FRAMEBUFFER, [dst ? gl.COLOR_ATTACHMENT0 : gl.COLOR]);
    let unit = 0;
    for (const [k, v] of Object.entries(uniforms)) {
      const x = u[k];
      if (!x) continue;
      if (x.type === gl.SAMPLER_2D) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, v.tex ?? v);
        gl.uniform1i(x.loc, unit++);
      } else if (x.type === gl.FLOAT) gl.uniform1f(x.loc, v);
      else if (x.type === gl.INT) gl.uniform1i(x.loc, v);
      else if (x.type === gl.FLOAT_VEC2) gl.uniform2fv(x.loc, v);
      else gl.uniform3fv(x.loc, v);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  #box(tex, tmp, dst, r) {
    this.#draw('BOX', tmp, { uTex: tex, uStep: [1 / dst.w, 0], uR: r });
    this.#draw('BOX', dst, { uTex: tmp, uStep: [0, 1 / dst.h], uR: r });
  }

  /* ---------- reading back ---------- */

  #readNow(target, out) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb);
    gl.readPixels(0, 0, target.w, target.h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  }

  // Start copying a target without waiting for the GPU; #collect picks it up on a
  // later frame. Frames are only submitted once the last finished, so it is ready.
  #readLater(name, target) {
    const gl = this.gl, b = (this.pending[name] ??= { buf: gl.createBuffer() });
    b.size = target.w * target.h * 4;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, b.buf);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, b.size, gl.STREAM_READ);
    gl.readPixels(0, 0, target.w, target.h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    b.full = true;
  }

  #collect(name) {
    const gl = this.gl, b = this.pending[name];
    if (!b?.full) return null;
    const out = new Uint8Array(b.size);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, b.buf);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    b.full = false;
    return out;
  }

  #forget() { for (const b of Object.values(this.pending ?? {})) b.full = false; }

  // Slow-moving estimates: stops the fog colour flickering between frames.
  #learn(px) {
    const now = analyse(px, this.t.thumb.w, this.t.thumb.h), s = this.stats, k = 0.28;
    if (!s) { this.stats = now; return; }
    s.airlight = s.airlight.map((v, i) => lerp(v, now.airlight[i], k));
    for (const f of ['luma', 'haze', 'fog', 'night']) s[f] = lerp(s[f], now[f], k);
  }

  #setLevels(px, jump) {
    const lv = levels(px);
    this.lv = this.lv && !jump ? this.lv.map((v, i) => lerp(v, lv[i], 0.3)) : lv;
  }

  /* ---------- one frame ---------- */

  /**
   * Upload a frame and measure it. With `merge`, also line it up with earlier
   * frames and average them: worth its cost in fog and dark, skipped otherwise.
   */
  ingest(source, { cap = 8, burst = false, merge = burst } = {}) {
    const gl = this.gl, zoom = this.zoom, { thumb } = this.t, { w: tw, h: th } = thumb;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.src);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    const shrink = () => this.#draw('THUMB', thumb, { uSrc: this.src, uPx: [1 / tw, 1 / th], uZoom: zoom });

    if (!merge) {
      if (!this.stats) { shrink(); this.#learn(this.#readNow(thumb, this.px)); }
      else if (this.frames % 4 === 0) { shrink(); this.#readLater('thumb', thumb); }
      else { const px = this.#collect('thumb'); if (px) this.#learn(px); }
      this.base = { uTex: this.src, uBaseZoom: zoom };
      this.prevLuma = null;
      this.fresh = true; // if merging starts later, start it clean
      this.frames++;
      return true;
    }

    shrink();
    const px = this.#readNow(thumb, this.px), luma = toLuma(px, tw, th);
    if (!this.stats || this.frames % 4 === 0) this.#learn(px);

    let cur = [0, 0], hist = [0, 0];
    const toUv = (d) => [d[0] / tw, d[1] / th];
    if (!this.fresh && burst) {
      const d = estimateShift(this.refLuma, luma, tw, th);
      if (d) cur = toUv(d); else if (this.#differs(this.refLuma, luma)) return false;
    } else if (!this.fresh) {
      const d = estimateShift(luma, this.prevLuma, tw, th);
      // Below a twentieth of a pixel, re-sampling costs more than it gains.
      if (d && Math.hypot(d[0] * this.w / tw, d[1] * this.h / th) > 0.05) hist = toUv(d);
    }
    if (this.fresh) this.refLuma = luma;
    this.prevLuma = luma;

    this.t.histA ??= this.#target(this.w, this.h);
    this.t.histB ??= this.#target(this.w, this.h);
    const { histA, histB } = this.t;
    this.#draw('MERGE', histB, {
      uSrc: this.src, uHist: histA, uPx: [1 / this.w, 1 / this.h],
      uCurShift: cur, uHistShift: hist, uZoom: zoom, uCap: cap, uReset: this.fresh ? 1 : 0,
    });
    this.t.histA = histB;
    this.t.histB = histA;
    this.base = { uTex: histB, uBaseZoom: 1 };
    this.fresh = false;
    this.frames++;
    return true;
  }

  #differs(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
    return s / a.length > 0.04;
  }

  // How thick the fog is everywhere, as guided-filter coefficients.
  #mapFog(fog, thickness) {
    const t = this.t, { low } = t, sx = [1 / low.w, 0], sy = [0, 1 / low.h];
    this.#draw('DOWN', low, { ...this.base, uPx: [sx[0], sy[1]] });
    if (fog.uLocal > 0) {
      this.#draw('MAXF', t.x, { uTex: low, uStep: sx });
      this.#draw('MAXF', t.y, { uTex: t.x, uStep: sy });
      this.#box(t.y, t.x, t.amb, 16);
    }
    if (!thickness) return;
    this.#draw('DARK_H', t.x, { uTex: low, uAmb: t.amb, uStep: sx, ...fog });
    this.#draw('DARK_V', t.y, { uTex: t.x, uGuide: low, uStep: sy });
    this.#box(t.y, t.x, t.fogAB, 16);
    this.#draw('COEFF', t.y, { uTex: t.fogAB, uEps: 1e-3 });
    this.#box(t.y, t.x, t.fogAB, 16);
  }

  // How bright each area is once the fog is gone, plus the overall tone range.
  #mapLight(fog) {
    const t = this.t;
    this.#draw('DEHAZE', t.clear, { uTex: t.low, uFogAB: t.fogAB, uAmb: t.amb, ...fog });
    this.#draw('ILLUM', t.y, { uTex: t.clear });
    this.#box(t.y, t.x, t.litAB, 10);
    this.#draw('COEFF', t.y, { uTex: t.litAB, uEps: 4e-3 });
    this.#box(t.y, t.x, t.litAB, 10);
    this.#draw('DOWN', t.meter, { uTex: t.clear, uBaseZoom: 1, uPx: [1 / t.meter.w, 1 / t.meter.h] });
  }

  /**
   * Draw the enhanced picture.
   * k: { fog, light, noise, detail, colour } each 0..1, local: 0..1 (night fog).
   * maps: 'now' works everything out for this frame (stills, photos);
   *       'live' spreads the map work over three frames;
   *       'keep' only redraws, for moving the slider or the 3D view.
   * overlay: 0 none, 1 outlines, 2 depth. tilt: parallax shift, in picture widths.
   */
  render(k, { split = 0, maps = 'live', overlay = 0, tilt = [0, 0] } = {}) {
    const t = this.t;
    const fog = { uA: this.stats.airlight, uLocal: k.local, uOmega: k.fog, uT0: lerp(0.1, 0.25, k.local) };
    if (!this.mapped) maps = 'now';
    const step = this.frames % 3;
    if (maps === 'now' || (maps === 'live' && step === 0)) this.#mapFog(fog, maps === 'now' || overlay === 2 || k.fog >= 0.01);
    if (maps === 'now' || (maps === 'live' && step === 1)) {
      const px = maps === 'live' && this.#collect('meter');
      if (px) this.#setLevels(px, false);
      this.#mapLight(fog);
      if (maps === 'now') this.#setLevels(this.#readNow(t.meter, new Uint8Array(t.meter.w * t.meter.h * 4)), true);
      else this.#readLater('meter', t.meter);
    }
    this.mapped = true;

    // Stretch tones only as far as fog removal or brightening calls for it.
    const amount = Math.max(k.fog, k.light);
    const uLevels = [lerp(0, Math.min(this.lv[0], 0.3), amount * 0.9), lerp(1, Math.max(this.lv[1], 0.3), amount * 0.9)];
    // In good light, live video gets a filter with fewer reads.
    this.#draw(maps === 'live' && k.light < 0.45 ? 'FINAL_LITE' : 'FINAL', null, {
      ...this.base, ...fog, uFogAB: t.fogAB, uLitAB: t.litAB, uAmb: t.amb, uSrc: this.src,
      uPx: [1 / this.w, 1 / this.h], uLevels, uNoise: k.noise,
      uBoost: k.light, uSharp: k.detail * 2.5, uSat: 1 + (k.colour - 0.5) * 1.2,
      uSplit: split, uZoom: this.zoom, uTime: (this.frames % 64) / 10, uOverlay: overlay, uTilt: tilt,
    });
    const gl = this.gl;
    if (this.fence) gl.deleteSync(this.fence);
    this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
  }

  /** True while the GPU is still working through the previous frame. */
  get busy() {
    return !!this.fence && this.gl.getSyncParameter(this.fence, this.gl.SYNC_STATUS) !== this.gl.SIGNALED;
  }
}
