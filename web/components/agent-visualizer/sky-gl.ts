/**
 * The session sky's light, on the GPU: the nebula falling into the middle, the field of stars behind
 * it, and the sprites the scene places over them (suns, moons, gauges, sparks). The scene
 * (sky-scene.ts) decides what stands where; words are drawn over this on a canvas of their own.
 */

import { rgba } from './gl/painter'

export type Rgb = [number, number, number]

/** What a sprite looks like: the fragment shader's `kind` */
export const SPRITE = { sun: 0, moon: 1, spark: 2, trail: 3, gauge: 4, ripple: 5 } as const

export interface Sprite {
  kind: number
  x: number
  y: number
  /** Its radius, px: the sun's disc, the ring's line, the spark's reach */
  r: number
  color: Rgb
  alpha: number
  /** By kind: sun [energy, urgency, seed], moon [toward its star, angle], trail [angle], gauge [filled, 0..1],
   *  ripple [age, 0..1] */
  a?: number
  b?: number
  c?: number
}

export interface Backdrop {
  /** The middle of the sky, px */
  center: [number, number]
  /** The sky's radius, px */
  radius: number
  /** How close the camera is: 1 at rest */
  zoom: number
  time: number
  /** 0 to 1: how much waits on you. The middle glows from blue to amber with it */
  heat: number
  /** Each project's direction and color */
  sectors: { angle: number; color: Rgb }[]
  /** The orbits, as shares of the radius */
  orbits: [number, number, number, number]
  alpha: number
}

export interface SkyGl {
  draw(width: number, height: number, dpr: number, backdrop: Backdrop, sprites: readonly Sprite[]): void
  dispose(): void
}

/** The dark middle's radius, as a share of the sky's */
export const HOLE = 0.108
const MAX_SECTORS = 10
/** The nebula is soft: drawn at this share of the view's size and scaled up */
const NEBULA_SCALE = 0.5
/** Floats per sprite: x y r reach, r g b alpha, kind a b c */
const STRIDE = 12
/** How far past its radius each kind's light reaches */
const REACH = [6.5, 1.6, 1, 1.25, 1.35, 1.2]

const HEAD = `#version 300 es
precision highp float;
`

const NOISE = `
float hash(vec2 p) {
  uvec2 q = uvec2(ivec2(floor(p))) * uvec2(1597334673u, 3812015801u);
  uint n = (q.x ^ q.y) * 1597334673u;
  n ^= n >> 15; n *= 2246822519u; n ^= n >> 13;
  return float(n) * (1.0 / 4294967295.0);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
const mat2 TURN = mat2(0.8, 0.6, -0.6, 0.8);
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = TURN * p * 2.03 + 17.3; a *= 0.5; }
  return v;
}
`

const FULLSCREEN = `${HEAD}
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

const NEBULA = `${HEAD}${NOISE}
uniform vec2 uSize, uCenter;
uniform float uRadius, uTime, uHeat;
uniform int uCount;
uniform vec4 uSectors[${MAX_SECTORS}];
uniform vec2 uPixels;
out vec4 color;

// Gas on its way in, turning faster the nearer it is. Wound up for ever it would shear to threads:
// two copies take turns, each fading out before it is wound too far
float swirl(vec2 p, float r, float t) {
  float sum = 0.0;
  for (int i = 0; i < 2; i++) {
    float phase = fract(t / 26.0 + float(i) * 0.5);
    float turn = (phase - 0.5) * 26.0 * 0.16 / (0.12 + r * r * 1.6) + 1.9 * log(r + 0.05);
    float c = cos(turn), s = sin(turn);
    vec2 q = mat2(c, s, -s, c) * p;
    sum += fbm(q * 5.0 + float(i) * 9.7 + r * 1.5) * (1.0 - abs(phase * 2.0 - 1.0));
  }
  return sum;
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, uPixels.y - gl_FragCoord.y) / uPixels * uSize;
  vec2 p = (px - uCenter) / uRadius;
  float r = length(p);
  vec2 dir = p / max(r, 1e-4);

  // Clouds, folded into each other
  float t = uTime * 0.012;
  vec2 w = vec2(fbm(p * 1.5 + t), fbm(p * 1.5 + 5.2 - t));
  float cloud = fbm(p * 1.9 + w * 2.1 + t * 0.6);
  float veins = 1.0 - abs(2.0 * fbm(p * 3.1 - w * 1.4 + 31.0) - 1.0);

  // Each project lights its own part
  vec3 tint = vec3(0.10, 0.13, 0.34);
  float lit = 0.0;
  for (int i = 0; i < uCount; i++) {
    float near = pow(max(0.0, 0.5 + 0.5 * dot(dir, vec2(cos(uSectors[i].x), sin(uSectors[i].x)))), 7.0) * smoothstep(0.12, 0.75, r);
    tint = mix(tint, uSectors[i].yzw, near * 0.8);
    lit += near;
  }
  float body = smoothstep(0.34, 0.85, cloud);
  vec3 c = vec3(0.008, 0.009, 0.026);
  c += tint * body * (0.16 + 0.42 * lit) * smoothstep(2.3, 0.5, r);
  c += (tint * 0.6 + 0.25) * pow(veins, 7.0) * body * 0.22 * smoothstep(2.0, 0.4, r);

  // The gas around the middle
  vec3 cool = vec3(0.22, 0.55, 1.0), hot = vec3(1.0, 0.44, 0.09);
  vec3 gasColor = mix(cool, hot, uHeat);
  float gas = swirl(p, r, uTime);
  float arms = pow(smoothstep(0.30, 0.78, gas), 1.6);
  c += gasColor * arms * exp(-r * 3.6) * (1.3 + 0.9 * uHeat);
  float inner = exp(-pow((r - 0.135) / 0.05, 2.0));
  c += mix(gasColor, vec3(1.0, 0.96, 0.9), 0.55) * inner * (0.35 + 1.5 * arms);
  color = vec4(c + (hash(gl_FragCoord.xy) - 0.5) / 255.0, 1.0);
}`

const COMPOSITE = `${HEAD}${NOISE}
uniform sampler2D uNebula;
uniform vec2 uSize, uCenter, uPixels;
uniform float uRadius, uTime, uHeat, uZoom, uAlpha;
uniform vec4 uOrbits;
out vec4 color;

vec3 field(vec2 p, float cell, float density, float size) {
  vec2 g = p / cell, id = floor(g);
  float pick = hash(id + 0.5);
  if (pick > density) return vec3(0.0);
  vec2 at = 0.2 + 0.6 * vec2(hash(id + 31.5), hash(id + 77.5));
  float d = length(g - id - at) * cell;
  float k = hash(id + 113.5);
  float twinkle = 0.72 + 0.28 * sin(uTime * (0.4 + k * 1.6) + k * 40.0);
  vec3 tone = mix(vec3(0.62, 0.78, 1.0), vec3(1.0, 0.86, 0.7), hash(id + 211.5));
  return tone * twinkle * (0.25 + 0.75 * k * k) * smoothstep(size * (0.6 + k), 0.0, d);
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, uPixels.y - gl_FragCoord.y) / uPixels * uSize;
  vec2 rel = px - uCenter;
  float d = length(rel), r = d / uRadius;
  vec3 c = texture(uNebula, vec2(gl_FragCoord.xy / uPixels)).rgb;

  // The middle bends the light of what is behind it. Farther layers move less as the camera flies
  vec2 bent = rel * (1.0 - 0.020 / (r * r + 0.02));
  float far = 1.0 + (uZoom - 1.0) * 0.05, mid = 1.0 + (uZoom - 1.0) * 0.12;
  vec2 drift = vec2(uTime * 0.35, uTime * 0.12);
  float clear = smoothstep(0.10, 0.2, r);
  c += field(bent / far + drift * 0.4 + 4000.0, 15.0, 0.30, 0.75) * 0.5 * clear;
  c += field(bent / mid + drift + 9000.0, 44.0, 0.36, 1.15) * 0.95 * clear;

  // The orbits: true circles, a light running round each
  float a = atan(rel.y, rel.x);
  for (int i = 0; i < 4; i++) {
    float line = smoothstep(1.3, 0.0, abs(d - uOrbits[i] * uRadius));
    float run = fract((a / 6.2831853) - uTime * (0.030 - float(i) * 0.005) + float(i) * 0.37);
    vec3 tone = i == 0 ? mix(vec3(0.40, 0.8, 1.0), vec3(1.0, 0.66, 0.2), uHeat) : vec3(0.40, 0.8, 1.0);
    c += tone * line * (0.09 + 0.55 * pow(run, 9.0));
  }

  // The middle itself: dark, ringed by light that went round it. The side turning toward you is the
  // brighter, and a fainter ring lies outside the first
  float hole = ${HOLE} * uRadius;
  c *= smoothstep(hole * 0.97, hole * 1.10, d);
  float side = 0.5 + 0.5 * cos(a - 2.5 - 0.25 * sin(uTime * 0.21));
  float ring = exp(-pow((d - hole * 1.02) / max(1.1, hole * 0.022), 2.0));
  float outer = exp(-pow((d - hole * 1.17) / max(0.8, hole * 0.012), 2.0));
  float glow = exp(-abs(d - hole * 1.02) / (hole * 0.16)) * smoothstep(hole * 0.80, hole * 1.02, d);
  vec3 rim = mix(vec3(0.50, 0.80, 1.0), vec3(1.0, 0.62, 0.22), uHeat);
  float pulse = 1.0 + 0.22 * uHeat * sin(uTime * 2.2);
  c += (mix(rim, vec3(1.0), 0.72) * ring * (0.35 + 2.1 * side * side) + rim * outer * (0.10 + 0.5 * side)
    + rim * glow * (0.10 + 0.75 * side * side)) * pulse;

  vec2 v = px / uSize - 0.5;
  c *= 1.0 - dot(v, v) * 0.75;
  c = 1.0 - exp(-c * 1.35);
  color = vec4(c * uAlpha + (hash(gl_FragCoord.xy + 3.0) - 0.5) / 255.0, 1.0);
}`

const SPRITE_VERTEX = `${HEAD}
layout(location = 0) in vec4 aPlace;
layout(location = 1) in vec4 aColor;
layout(location = 2) in vec4 aKind;
uniform vec2 uSize;
out vec2 vAt;
flat out vec4 vPlace, vColor, vKind;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  vAt = corner * aPlace.w;
  vPlace = aPlace; vColor = aColor; vKind = aKind;
  vec2 at = (aPlace.xy + vAt) / uSize * 2.0 - 1.0;
  gl_Position = vec4(at.x, -at.y, 0.0, 1.0);
}`

// Everything is premultiplied: light alone has no alpha, and adds to what is behind it
const SPRITE_FRAGMENT = `${HEAD}${NOISE}
in vec2 vAt;
flat in vec4 vPlace, vColor, vKind;
uniform float uTime;
out vec4 color;
const float TAU = 6.2831853;

vec4 sun(vec2 p, float r, vec3 tone, float energy, float urgency, float seed) {
  float d = length(p);
  float edge = 1.0 - smoothstep(-1.2, 1.2, (d - 1.0) * r);
  float t = uTime * (0.10 + 0.25 * energy + 0.2 * urgency) + seed * 50.0;
  // The surface: boiling cells on a turning ball
  vec3 n = vec3(p, sqrt(max(0.0, 1.0 - d * d)));
  vec2 q = n.xy / (0.55 + 0.75 * n.z) * 2.4 + vec2(t * 0.55, seed * 90.0);
  float boil = fbm(q + 1.7 * vec2(fbm(q * 1.4 + t), fbm(q * 1.4 - t + 8.0)));
  // From afar an even glow; its cells show as you come near
  float cells = mix(0.62, smoothstep(0.22, 0.70, boil), mix(0.45, 1.0, smoothstep(10.0, 70.0, r)));
  float veins = pow(1.0 - abs(2.0 * fbm(q * 1.9 + boil * 2.0) - 1.0), 9.0);
  float alive = clamp(0.30 + energy + urgency, 0.0, 1.0);
  vec3 ember = tone * tone * tone * 0.75 + tone * 0.10, white = mix(tone, vec3(1.0), 0.80);
  vec3 surface = mix(ember, tone * 1.25, smoothstep(0.0, 0.75, cells));
  surface = mix(surface, white * 1.1, pow(cells, 3.2) * (0.25 + 0.55 * alive));
  surface += tone * veins * 0.8 * alive;
  surface += white * pow(n.z, 4.0) * 0.16 * alive;
  surface += (tone * 1.3 + 0.1) * pow(1.0 - n.z, 2.2) * (0.35 + 0.65 * alive);

  // The corona: streamers that lengthen as it works
  vec2 dir = p / max(d, 1e-3);
  float rays = fbm(dir * 2.6 + vec2(seed * 40.0, t * 0.8));
  float fine = noise(dir * 9.0 + vec2(t * 1.4, seed * 70.0));
  float out1 = max(0.0, d - 1.0);
  float reach = 0.30 + 0.55 * alive * rays + 0.22 * urgency;
  float corona = exp(-out1 / reach) * (0.55 + 0.75 * rays + 0.22 * fine);
  float halo = exp(-out1 * 1.15) * 0.20 * (0.4 + alive);
  vec3 light = tone * (corona * (0.35 + 0.75 * alive) + halo) + white * exp(-out1 * 7.0) * 0.6 * alive;
  // A glint, as a lens catches a bright one
  float glint = exp(-abs(p.y) * 15.0) * exp(-abs(p.x) * 0.95) + exp(-abs(p.x) * 15.0) * exp(-abs(p.y) * 1.5);
  light += white * glint * 0.42 * alive;
  light *= 1.0 - smoothstep(4.2, 6.4, d);
  return vec4(mix(light, surface, edge), edge);
}

void main() {
  vec2 p = vAt / vPlace.z;
  float r = vPlace.z, d = length(p), px = length(vAt);
  vec3 tone = vColor.rgb;
  vec4 c = vec4(0.0);
  int kind = int(vKind.x + 0.5);
  if (kind == 0) c = sun(p, r, tone, vKind.y, vKind.z, vKind.w);
  else if (kind == 1) {
    // Lit by the star it circles
    float edge = 1.0 - smoothstep(-0.9, 0.9, px - r);
    vec3 n = vec3(p, sqrt(max(0.0, 1.0 - d * d)));
    float lit = max(0.0, dot(n, normalize(vec3(cos(vKind.y), sin(vKind.y), 0.45))));
    c = vec4(tone * (0.10 + 1.25 * lit) * edge + tone * 0.35 * exp(-max(0.0, d - 1.0) * 5.0) * (1.0 - edge), edge);
  } else if (kind == 2) {
    float g = max(0.0, 1.0 - d);
    c = vec4(tone * g * g * g + vec3(1.0) * pow(g, 9.0) * 0.8, 0.0);
  } else if (kind == 3) {
    // What a moon leaves behind it on its way round
    float line = smoothstep(1.4, 0.0, abs(px - r));
    float behind = fract((vKind.y - atan(vAt.y, vAt.x)) / TAU);
    c = vec4(tone * line * (0.09 + 0.75 * pow(1.0 - behind, 5.0)), 0.0);
  } else if (kind == 4) {
    float line = smoothstep(1.5, 0.5, abs(px - r));
    float glow = exp(-abs(px - r) * 0.42) * 0.30;
    float at = fract(atan(vAt.x, -vAt.y) / TAU);
    float on = step(at, vKind.y) * step(0.001, vKind.y);
    float ticks = smoothstep(0.10, 0.16, abs(fract(at * 40.0) - 0.5) + 0.06);
    float head = exp(-abs(at - vKind.y) * TAU * r * 0.16) * on;
    c = vec4(tone * (line * (0.13 + 0.8 * on) * ticks + glow * on + head * line) + vec3(1.0) * head * line * 0.6, 0.0);
  } else {
    float line = exp(-pow((px - r * vKind.y) / (1.2 + 3.0 * vKind.y), 2.0));
    c = vec4(tone * line * pow(1.0 - vKind.y, 1.6), 0.0);
  }
  color = c * vColor.a;
}`

export function rgb(color: string): Rgb {
  const [r, g, b] = rgba(color)
  return [r, g, b]
}

/** The sky's light on this canvas; undefined where WebGL 2 isn't available */
export function createSkyGl(canvas: HTMLCanvasElement): SkyGl | undefined {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, powerPreference: 'low-power' })
  if (!gl) return undefined

  const program = (vertex: string, fragment: string) => {
    const built = gl.createProgram()
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      gl.attachShader(built, shader)
      gl.deleteShader(shader)
    }
    gl.linkProgram(built)
    if (!gl.getProgramParameter(built, gl.LINK_STATUS)) {
      // The canvas falls back to plain discs; a lost context is no fault of the shaders
      if (!gl.isContextLost()) {
        const logs = gl.getAttachedShaders(built)?.map(s => gl.getShaderInfoLog(s)).join('\n')
        console.error('Session sky: shaders failed to build', gl.getProgramInfoLog(built), logs)
      }
      return undefined
    }
    const found = new Map<string, WebGLUniformLocation | null>()
    return {
      use: () => gl.useProgram(built),
      at: (name: string) => {
        if (!found.has(name)) found.set(name, gl.getUniformLocation(built, name))
        return found.get(name)!
      },
    }
  }
  const nebula = program(FULLSCREEN, NEBULA)
  const composite = program(FULLSCREEN, COMPOSITE)
  const sprite = program(SPRITE_VERTEX, SPRITE_FRAGMENT)
  if (!nebula || !composite || !sprite) return undefined

  const plain = gl.createVertexArray()
  const instanced = gl.createVertexArray()
  const buffer = gl.createBuffer()
  gl.bindVertexArray(instanced)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  for (let i = 0; i < 3; i++) {
    gl.enableVertexAttribArray(i)
    gl.vertexAttribPointer(i, 4, gl.FLOAT, false, STRIDE * 4, i * 16)
    gl.vertexAttribDivisor(i, 1)
  }
  let data = new Float32Array(STRIDE * 512)

  const texture = gl.createTexture()
  const target = gl.createFramebuffer()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  for (const [key, value] of [
    [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
    [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
  ]) gl.texParameteri(gl.TEXTURE_2D, key, value)
  gl.bindFramebuffer(gl.FRAMEBUFFER, target)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
  let nebulaW = 0, nebulaH = 0

  return {
    draw(width, height, dpr, back, sprites) {
      if (gl.isContextLost() || width < 1 || height < 1) return
      const W = Math.round(width * dpr), H = Math.round(height * dpr)
      if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H }
      const w = Math.max(1, Math.round(width * NEBULA_SCALE)), h = Math.max(1, Math.round(height * NEBULA_SCALE))
      if (w !== nebulaW || h !== nebulaH) {
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        nebulaW = w; nebulaH = h
      }
      gl.disable(gl.BLEND)
      gl.bindVertexArray(plain)

      gl.bindFramebuffer(gl.FRAMEBUFFER, target)
      gl.viewport(0, 0, w, h)
      nebula.use()
      const place = (p: typeof nebula, pw: number, ph: number) => {
        gl.uniform2f(p.at('uSize'), width, height)
        gl.uniform2f(p.at('uPixels'), pw, ph)
        gl.uniform2f(p.at('uCenter'), ...back.center)
        gl.uniform1f(p.at('uRadius'), back.radius)
        gl.uniform1f(p.at('uTime'), back.time)
        gl.uniform1f(p.at('uHeat'), back.heat)
      }
      place(nebula, w, h)
      const sectors = back.sectors.slice(0, MAX_SECTORS)
      gl.uniform1i(nebula.at('uCount'), sectors.length)
      if (sectors.length > 0) gl.uniform4fv(nebula.at('uSectors[0]'), sectors.flatMap(s => [s.angle, ...s.color]))
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, W, H)
      composite.use()
      place(composite, W, H)
      gl.uniform1f(composite.at('uZoom'), back.zoom)
      gl.uniform1f(composite.at('uAlpha'), back.alpha)
      gl.uniform4f(composite.at('uOrbits'), ...back.orbits)
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      if (sprites.length === 0) return
      if (data.length < sprites.length * STRIDE) data = new Float32Array(sprites.length * STRIDE * 2)
      let i = 0
      for (const s of sprites) {
        data.set([s.x, s.y, s.r, s.r * REACH[s.kind] + 3, ...s.color, s.alpha, s.kind, s.a ?? 0, s.b ?? 0, s.c ?? 0], i)
        i += STRIDE
      }
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.bindVertexArray(instanced)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, i), gl.DYNAMIC_DRAW)
      sprite.use()
      gl.uniform2f(sprite.at('uSize'), width, height)
      gl.uniform1f(sprite.at('uTime'), back.time)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sprites.length)
    },
    dispose() { gl.getExtension('WEBGL_lose_context')?.loseContext() },
  }
}
