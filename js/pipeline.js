import * as S from './shaders.js';
import { analyse, toLuma, estimateShift, levels } from './analyse.js';

const LOW = 320;   // long edge of the maps used for fog and light estimation
const THUMB = 160; // long edge of the CPU thumbnail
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
    for (const k of ['MERGE', 'DENOISE', 'DOWN', 'MAXF', 'BOX', 'DARK_H', 'DARK_V', 'ILLUM', 'COEFF', 'DEHAZE', 'FINAL', 'THUMB'])
      this.prog[k] = this.#program(S[k]);
    gl.bindVertexArray(gl.createVertexArray());
    this.src = this.#texture();
    this.pbo = gl.createBuffer();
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

  /** Set the working size. `long` is the longest edge in pixels. */
  resize(srcW, srcH, long) {
    const k = Math.min(1, long / Math.max(srcW, srcH), this.maxSize / Math.max(srcW, srcH));
    const even = (x) => Math.max(2, Math.round((x * k) / 2) * 2);
    const w = even(srcW), h = even(srcH);
    if (this.w === w && this.h === h) return;
    const gl = this.gl;
    for (const t of Object.values(this.t ?? {})) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    this.w = this.canvas.width = w;
    this.h = this.canvas.height = h;
    const fit = (edge) => [w, h].map((x) => Math.max(2, Math.round((x * edge) / Math.max(w, h))));
    const [lw, lh] = fit(LOW), [mw, mh] = fit(64), [tw, th] = fit(THUMB);
    this.t = {
      histA: this.#target(w, h), histB: this.#target(w, h),
      clean: this.#target(w, h), clear: this.#target(w, h),
      low: this.#target(lw, lh), amb: this.#target(lw, lh),
      x: this.#target(lw, lh), y: this.#target(lw, lh),
      fogAB: this.#target(lw, lh), litAB: this.#target(lw, lh),
      meter: this.#target(mw, mh, false), thumb: this.#target(tw, th, false),
    };
    this.px = new Uint8Array(tw * th * 4);
    this.restart();
  }

  /** Forget everything learned from earlier frames. */
  reset() {
    this.stats = this.lv = null;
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

  /** Upload a frame, measure it, and merge it into the running average. */
  ingest(source, { cap = 8, burst = false } = {}) {
    const gl = this.gl, z = this.zoom, { thumb } = this.t, { w: tw, h: th } = thumb, px = this.px;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.src);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    // Shrink on the GPU and read back only the thumbnail. Reading the video through
    // a 2D canvas instead makes the browser convert every full-size frame on the CPU.
    this.#draw('THUMB', thumb, { uSrc: this.src, uPx: [1 / tw, 1 / th], uZoom: z });
    gl.readPixels(0, 0, tw, th, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const luma = toLuma(px, tw, th);
    if (!this.stats) this.stats = analyse(px, tw, th);
    else if (this.frames % 4 === 0) { // smoothed anyway, so no need to spend time on every frame
      const now = analyse(px, tw, th);
      // Slow-moving estimates: stops the fog colour flickering between frames.
      const s = this.stats, k = 0.28;
      s.airlight = s.airlight.map((v, i) => lerp(v, now.airlight[i], k));
      for (const f of ['luma', 'haze', 'fog', 'night']) s[f] = lerp(s[f], now[f], k);
    }

    let cur = [0, 0], hist = [0, 0], reset = this.fresh, skip = false;
    const toUv = (d) => [d[0] / tw, d[1] / th];
    if (!this.fresh && burst) {
      const d = estimateShift(this.refLuma, luma, tw, th);
      if (d) cur = toUv(d); else skip = this.frames > 0 && this.#differs(this.refLuma, luma);
    } else if (!this.fresh) {
      const d = estimateShift(luma, this.prevLuma, tw, th);
      // Below a twentieth of a pixel, re-sampling costs more than it gains.
      if (d && Math.hypot(d[0] * this.w / tw, d[1] * this.h / th) > 0.05) hist = toUv(d);
    }
    if (this.fresh) this.refLuma = luma;
    this.prevLuma = luma;
    if (skip) return false;

    const { histA, histB } = this.t;
    this.#draw('MERGE', histB, {
      uSrc: this.src, uHist: histA, uPx: [1 / this.w, 1 / this.h],
      uCurShift: cur, uHistShift: hist, uZoom: z, uCap: cap, uReset: reset ? 1 : 0,
    });
    this.t.histA = histB;
    this.t.histB = histA;
    this.fresh = false;
    this.frames++;
    return true;
  }

  #differs(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
    return s / a.length > 0.04;
  }

  /**
   * Run the enhancement on the merged frame and draw it.
   * k: { fog, light, noise, detail, colour } each 0..1, local: 0..1 (night fog).
   * sync: measure this frame's own levels now, for stills.
   */
  render(k, { split = 0, sync = false } = {}) {
    const t = this.t, { airlight } = this.stats;
    const low = t.low, sx = [1 / low.w, 0], sy = [0, 1 / low.h], uPx = [1 / this.w, 1 / this.h];
    const omega = 0.95 * k.fog;
    const fog = { uA: airlight, uLocal: k.local, uOmega: omega, uT0: lerp(0.1, 0.25, k.local) };

    this.#draw('DENOISE', t.clean, { uTex: t.histA, uPx, uAmount: k.noise });

    if (omega >= 0.01) {
      this.#draw('DOWN', low, { uTex: t.clean, uPx: [sx[0], sy[1]] });
      this.#draw('MAXF', t.x, { uTex: low, uStep: sx });
      this.#draw('MAXF', t.y, { uTex: t.x, uStep: sy });
      this.#box(t.y, t.x, t.amb, 16);
      this.#draw('DARK_H', t.x, { uTex: low, uAmb: t.amb, uStep: sx, ...fog });
      this.#draw('DARK_V', t.y, { uTex: t.x, uGuide: low, uStep: sy, ...fog });
      this.#box(t.y, t.x, t.fogAB, 16);
      this.#draw('COEFF', t.y, { uTex: t.fogAB, uEps: 1e-3 });
      this.#box(t.y, t.x, t.fogAB, 16);
    }
    this.#draw('DEHAZE', t.clear, { uTex: t.clean, uAB: t.fogAB, uAmb: t.amb, ...fog });

    this.#draw('DOWN', low, { uTex: t.clear, uPx: [sx[0], sy[1]] });
    this.#draw('ILLUM', t.y, { uTex: low });
    this.#box(t.y, t.x, t.litAB, 10);
    this.#draw('COEFF', t.y, { uTex: t.litAB, uEps: 4e-3 });
    this.#box(t.y, t.x, t.litAB, 10);

    this.#draw('DOWN', t.meter, { uTex: low, uPx: [1 / t.meter.w, 1 / t.meter.h] });
    this.#meter(sync || !this.lv);

    // Stretch tones only as far as fog removal or brightening calls for it.
    const amount = Math.max(k.fog, k.light);
    const uLevels = [lerp(0, Math.min(this.lv[0], 0.3), amount * 0.9), lerp(1, Math.max(this.lv[1], 0.3), amount * 0.9)];
    this.#draw('FINAL', null, {
      uTex: t.clear, uAB: t.litAB, uSrc: this.src, uPx, uLevels,
      uBoost: k.light, uSharp: k.detail * 2.5, uSat: 1 + (k.colour - 0.5) * 1.2,
      uSplit: split, uZoom: this.zoom, uTime: (this.frames % 64) / 10,
    });
    const gl = this.gl;
    if (this.fence) gl.deleteSync(this.fence);
    this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
  }

  // Read tone levels back through a pixel buffer so the GPU never stalls.
  #meter(sync) {
    const gl = this.gl, { w, h, fb } = this.t.meter, size = w * h * 4;
    const take = (px) => {
      const lv = levels(px);
      this.lv = this.lv && !sync ? this.lv.map((v, i) => lerp(v, lv[i], 0.12)) : lv;
    };
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    const px = new Uint8Array(size);
    if (sync) {
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      take(px);
      return;
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
    // Frames are only submitted once the last one finished, so its result is ready.
    if (this.metered === size) {
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
      take(px);
    }
    gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    this.metered = size;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }

  /** True while the GPU is still working through the previous frame. */
  get busy() {
    return !!this.fence && this.gl.getSyncParameter(this.fence, this.gl.SYNC_STATUS) !== this.gl.SIGNALED;
  }
}
