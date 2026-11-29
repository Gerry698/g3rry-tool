// A depth-of-field renderer for a photograph and its relative depth map (WebGL2).
// Each output pixel gathers taps from a disc around it. A tap contributes when its own blur circle is large enough to
// reach the pixel, with the energy of a disc of that size: blur spreads from each point as it would through a lens.
// Occlusion is kept in order with two groups. Taps clearly in front of the pixel form a foreground layer that is laid
// over it by coverage. Taps at the pixel's own depth or behind it are averaged, and a tap behind can blur onto the
// pixel no more than the pixel itself is blurred, so a sharp subject does not pick up the background behind it.
// Work is done in linear light and accumulated over many passes with different tap positions, so the picture refines
// while it is on screen. What cannot be recovered is whatever the subject hides: a single photograph does not record it.

const VERTEX = `#version 300 es
in vec2 aPos; out vec2 vUv; out vec2 vTarget;
void main() { vUv = vec2(aPos.x * .5 + .5, .5 - aPos.y * .5); vTarget = aPos * .5 + .5; gl_Position = vec4(aPos, 0., 1.); }`;

const BLUR = `#version 300 es
precision highp float;
uniform sampler2D uPhoto, uInv, uTile;
uniform vec2 uSize;
uniform float uGain, uFocus, uMaxR, uSeed, uBlades, uHighlight, uTurn;
in vec2 vUv; out vec4 color;
const int N = 48;
const float PI = 3.14159265;
float radius(float inv) { return min(uMaxR, uGain * abs(inv - uFocus)); }
vec3 light(vec2 uv) { vec3 c = pow(texture(uPhoto, uv).rgb, vec3(2.2)); float m = max(c.r, max(c.g, c.b)); return c * (1. + uHighlight * smoothstep(.7, 1., m)); }
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * .1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
// How far the aperture's edge lies along a direction, relative to its corner radius: 1 for a round opening.
float edge(float angle) {
  if (uBlades < 3.) return 1.;
  float sector = 2. * PI / uBlades, a = mod(angle + uTurn, sector) - sector * .5;
  return mix(cos(sector * .5) / cos(a), 1., .3);
}
void main() {
  float invP = texture(uInv, vUv).r, rp = radius(invP);
  vec3 cp = light(vUv);
  float R = min(uMaxR, texture(uTile, vUv).r * max(uSize.x, uSize.y));
  if (R < .6) { color = vec4(cp, 1.); return; }
  float jitter = hash(gl_FragCoord.xy + uSeed), spin = hash(gl_FragCoord.yx * 1.7 + uSeed * 3.1) * 2. * PI;
  float tapArea = PI * R * R / float(N), own = max(rp, .5), sep = 1.5 / max(uGain, 1e-3);
  vec3 back = cp / (PI * own * own); float backW = 1. / (PI * own * own);
  vec3 front = vec3(0.); float frontA = 0.;
  for (int i = 0; i < N; i++) {
    float d = sqrt((float(i) + jitter) / float(N)) * R, angle = float(i) * 2.39996323 + spin;
    vec2 uv = vUv + d * vec2(cos(angle), sin(angle)) / uSize;
    float invQ = texture(uInv, uv).r, rq = radius(invQ), shape = edge(angle + PI);
    vec3 cq = light(uv);
    float nearer = smoothstep(.5 * sep, sep, invQ - invP);
    float rb = max(min(rq, rp), .5), rf = max(rq, .5);
    float wb = (1. - nearer) * smoothstep(rb * shape + .5, rb * shape - .5, d) * tapArea / (PI * rb * rb);
    float wf = nearer * smoothstep(rf * shape + .5, rf * shape - .5, d) * tapArea / (PI * rf * rf);
    back += cq * wb; backW += wb;
    front += cq * wf; frontA += wf;
  }
  vec3 b = back / backW;
  color = vec4(frontA > 1e-5 ? mix(b, front / frontA, min(frontA, 1.)) : b, 1.);
}`;

const PRESENT = `#version 300 es
precision highp float;
uniform sampler2D uAccum, uPhoto;
uniform float uHighlight, uSplit, uOriginal;
in vec2 vUv; in vec2 vTarget; out vec4 color;
void main() {
  vec3 c = texture(uAccum, vTarget).rgb;
  // Undo the highlight lift: find m with m * (1 + h * smoothstep(.7, 1, m)) equal to the brightest channel.
  float m1 = max(c.r, max(c.g, c.b)), lo = 0., hi = min(m1, 1.);
  for (int i = 0; i < 8; i++) { float mid = .5 * (lo + hi); if (mid * (1. + uHighlight * smoothstep(.7, 1., mid)) > m1) hi = mid; else lo = mid; }
  if (m1 > 1e-5) c *= min(1., .5 * (lo + hi) / m1 * (1. + .0 * uHighlight));
  c = pow(clamp(c, 0., 1.), vec3(1. / 2.2));
  vec3 o = texture(uPhoto, vUv).rgb;
  float original = max(uOriginal, step(vUv.x, uSplit));
  color = vec4(mix(c, o, original), 1.);
  if (uSplit > 0. && abs(vUv.x - uSplit) < .0012) color = vec4(.95, .64, .23, 1.);
}`;

function program(gl, fragment) {
  const make = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const p = gl.createProgram();
  gl.attachShader(p, make(gl.VERTEX_SHADER, VERTEX)); gl.attachShader(p, make(gl.FRAGMENT_SHADER, fragment)); gl.bindAttribLocation(p, 0, 'aPos'); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const uniforms = {};
  for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) { const info = gl.getActiveUniform(p, i); uniforms[info.name] = gl.getUniformLocation(p, info.name); }
  return { p, uniforms };
}

export const PASSES = 32;

export class DepthOfField {
  constructor(canvas) {
    const gl = this.gl = canvas.getContext('webgl2', { antialias: false, alpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('webgl2');
    this.canvas = canvas;
    this.float = !!gl.getExtension('EXT_color_buffer_float');
    this.blur = program(gl, BLUR); this.present = program(gl, PRESENT);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.textures = { photo: gl.createTexture(), inv: gl.createTexture(), tile: gl.createTexture() };
    this.target = null; this.pass = 0; this.params = null; this.maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  }
  texture(unit, texture, filter) {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, texture);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, filter], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
  }
  setPhoto(bitmap) {
    const { gl } = this, limit = Math.min(4096, this.maxTexture), k = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
    let source = bitmap;
    if (k < 1) { source = Object.assign(document.createElement('canvas'), { width: Math.round(bitmap.width * k), height: Math.round(bitmap.height * k) }); const ctx = source.getContext('2d'); ctx.imageSmoothingQuality = 'high'; ctx.drawImage(bitmap, 0, 0, source.width, source.height); }
    this.photoSize = [source.width, source.height];
    this.texture(0, this.textures.photo, gl.LINEAR_MIPMAP_LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.pass = 0;
  }
  setDepth(inv, width, height) {
    const { gl } = this;
    this.texture(1, this.textures.inv, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, width, height, 0, gl.RED, gl.FLOAT, inv);
    this.pass = 0;
  }
  // tile: Float32Array of the largest blur radius that can reach each tile, as a fraction of the long side.
  setParams(params, tile, tileW, tileH) {
    const { gl } = this;
    this.params = params;
    this.texture(2, this.textures.tile, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, tileW, tileH, 0, gl.RED, gl.FLOAT, tile);
    this.pass = 0;
  }
  setView(view) { this.view = view; }

  ensureTarget(width, height) {
    const { gl } = this;
    if (this.target && this.target.width === width && this.target.height === height) return;
    if (this.target) { gl.deleteFramebuffer(this.target.fbo); gl.deleteTexture(this.target.texture); }
    const texture = gl.createTexture();
    this.texture(3, texture, gl.LINEAR);
    this.float ? gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null) : gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    this.target = { fbo, texture, width, height }; this.pass = 0;
  }
  // One more pass of taps into the running average. Returns true while there is more to do.
  step(width, height) {
    const { gl, blur, params } = this;
    if (!params || this.pass >= PASSES) return false;
    this.ensureTarget(width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target.fbo); gl.viewport(0, 0, width, height);
    gl.useProgram(blur.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.textures.photo);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.textures.inv);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.textures.tile);
    const u = blur.uniforms, long = Math.max(width, height);
    gl.uniform1i(u.uPhoto, 0); gl.uniform1i(u.uInv, 1); gl.uniform1i(u.uTile, 2);
    gl.uniform2f(u.uSize, width, height);
    gl.uniform1f(u.uGain, .5 * params.gain * long); gl.uniform1f(u.uFocus, params.focus); gl.uniform1f(u.uMaxR, params.maxRadius * long);
    gl.uniform1f(u.uSeed, this.pass * 17.13 + 1); gl.uniform1f(u.uBlades, params.blades); gl.uniform1f(u.uHighlight, params.highlight); gl.uniform1f(u.uTurn, .3);
    gl.enable(gl.BLEND); gl.blendColor(0, 0, 0, 1 / (this.pass + 1)); gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);
    this.pass++;
    return this.pass < PASSES;
  }
  // Puts the running average on the canvas (or into the bound framebuffer when `toFramebuffer` is given).
  show(width, height, view = this.view || {}) {
    const { gl, present, params } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, width, height);
    gl.useProgram(present.p);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.target.texture);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.textures.photo);
    const u = present.uniforms;
    gl.uniform1i(u.uAccum, 3); gl.uniform1i(u.uPhoto, 0);
    gl.uniform1f(u.uHighlight, params.highlight); gl.uniform1f(u.uSplit, view.split || 0); gl.uniform1f(u.uOriginal, view.original ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  // The finished picture at another size, as a canvas (top row first). Runs every pass, a few per frame.
  async render(width, height) {
    const { gl, canvas } = this, saved = { width: canvas.width, height: canvas.height };
    const drop = () => { if (this.target) { gl.deleteFramebuffer(this.target.fbo); gl.deleteTexture(this.target.texture); this.target = null; } this.pass = 0; };
    drop();
    canvas.width = width; canvas.height = height;
    // Yield to the page every few passes. A hidden tab gets no animation frames, so a timer stands in: an export
    // started before switching tabs still finishes.
    const breathe = () => new Promise(resolve => { const timer = setTimeout(resolve, 120); requestAnimationFrame(() => { clearTimeout(timer); resolve(); }); });
    while (this.step(width, height)) if (this.pass % 4 === 0) await breathe();
    this.show(width, height, {});
    const out = Object.assign(document.createElement('canvas'), { width, height });
    out.getContext('2d').drawImage(canvas, 0, 0);
    // The on-screen preview starts over at its own size on the next frame.
    drop();
    canvas.width = saved.width; canvas.height = saved.height;
    return out;
  }
}

// The largest blur radius that can reach each tile of the depth map (8 x 8 pixels), as a fraction of the long side:
// the tile's own largest radius, spread outward by that radius. It bounds the search disc per pixel, so sharp regions
// far from any blur cost nothing.
export function reachTiles(inv, width, height, gain, focus, maxRadius) {
  const T = 8, tw = Math.ceil(width / T), th = Math.ceil(height / T), own = new Float32Array(tw * th), long = Math.max(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const r = Math.min(maxRadius, .5 * gain * Math.abs(inv[y * width + x] - focus)), i = Math.floor(y / T) * tw + Math.floor(x / T);
    if (r > own[i]) own[i] = r;
  }
  const out = Float32Array.from(own);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    const r = own[y * tw + x];
    if (r * long < 1) continue;
    const reach = Math.ceil(r * long / T) + 1;
    for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= tw || yy >= th) continue;
      if (out[yy * tw + xx] < r) out[yy * tw + xx] = r;
    }
  }
  return { tile: out, width: tw, height: th, largest: own.reduce((m, v) => Math.max(m, v), 0) };
}
