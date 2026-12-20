/**
 * Instanced layers: kinds of shape drawn as one instance each, by shaders of their own, between the
 * painter's triangle runs in the frame's order (Painter.layer). An instance is a few numbers, where
 * the triangle stream had a path's every vertex; what moves with time (a pulse) moves in the shader.
 *
 * Each layer is told its instances during the frame and draws them as the painter reaches it. The
 * edge's antialiasing follows the painter's: a device pixel at the frame's own dpr (frameDpr), its
 * ramp at the pass's (dpr: a quarter of it in the bloom's small pass).
 */
import { rgba } from './painter'

/** What a layer draws with: the canvas's size in CSS pixels, the pass's dpr and the frame's */
export interface LayerView { resW: number; resH: number; dpr: number; frameDpr: number }

export interface Layer {
  /** Draws its instances; the painter sets its own state back after */
  draw(gl: WebGL2RenderingContext, view: LayerView): void
  /** Its GL objects are gone with the context: made again when next drawn */
  lost(): void
}

function program(gl: WebGL2RenderingContext, vs: string, fs: string, attribs: string[]): WebGLProgram {
  const p = gl.createProgram()!
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src); gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'layer shader')
    gl.attachShader(p, s)
  }
  attribs.forEach((name, i) => gl.bindAttribLocation(p, i, name))
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'layer link')
  return p
}

/** A program shared by every layer drawn with it, its uniforms' places and the values last set */
interface Shared { prog: WebGLProgram; loc: Map<string, WebGLUniformLocation | null>; val: Map<string, number[]> }
const shared = new Map<string, Shared>()

/**
 * What's bound, so a layer drawn after one of its kind (or the stream after the stream) sends nothing
 * again: each call is one more command the GPU process reads. null: not known, sent anyway
 */
const bound: { prog: WebGLProgram | null; vao: WebGLVertexArrayObject | null } = { prog: null, vao: null }
export function useProgram(gl: WebGL2RenderingContext, p: WebGLProgram) { if (bound.prog !== p) { gl.useProgram(p); bound.prog = p } }
export function bindVao(gl: WebGL2RenderingContext, v: WebGLVertexArrayObject | null) { if (bound.vao !== v) { gl.bindVertexArray(v); bound.vao = v } }
/** What's bound isn't known any more (bound outside these) */
export function unbind() { bound.prog = null; bound.vao = null }

/**
 * A layer's GL side: its program, a quad's four corners (attribute 0) and a buffer of instances
 * (attributes from 1, `sizes` floats each), sent up again only when they change
 */
class Instances {
  private sh: Shared | null = null
  private vao: WebGLVertexArrayObject | null = null
  private buf: WebGLBuffer | null = null
  private cap = 0
  data = new Float32Array(0)
  count = 0
  dirty = true

  constructor(private vs: string, private fs: string, private sizes: number[], private names: string[], private quad = true) {}

  /** Room for n instances; the data's start is kept */
  reserve(n: number) {
    const stride = this.sizes.reduce((a, b) => a + b, 0)
    if (this.data.length < n * stride) { const next = new Float32Array(Math.max(n * stride, this.data.length * 2)); next.set(this.data); this.data = next }
    return stride
  }

  use(gl: WebGL2RenderingContext): boolean {
    if (!this.sh) {
      const key = this.vs + this.fs
      let sh = shared.get(key)
      if (!sh) { sh = { prog: program(gl, this.vs, this.fs, ['corner', ...this.names]), loc: new Map(), val: new Map() }; shared.set(key, sh) }
      this.sh = sh
      this.vao = gl.createVertexArray()
      gl.bindVertexArray(this.vao)
      bound.vao = this.vao
      if (this.quad) {
        const quad = gl.createBuffer()
        gl.bindBuffer(gl.ARRAY_BUFFER, quad)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
      }
      this.buf = gl.createBuffer()
      this.cap = 0
      this.dirty = true
    }
    if (this.count === 0) return false
    useProgram(gl, this.sh.prog)
    bindVao(gl, this.vao)
    if (this.dirty) {
      const stride = this.sizes.reduce((a, b) => a + b, 0)
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf)
      if (this.cap < this.count * stride) {
        this.cap = this.data.length
        gl.bufferData(gl.ARRAY_BUFFER, this.cap * 4, gl.DYNAMIC_DRAW)
        let off = 0
        this.sizes.forEach((size, i) => {
          gl.enableVertexAttribArray(i + 1)
          gl.vertexAttribPointer(i + 1, size, gl.FLOAT, false, stride * 4, off * 4)
          gl.vertexAttribDivisor(i + 1, 1)
          off += size
        })
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data, 0, this.count * stride)
      this.dirty = false
    }
    return true
  }

  /** A float uniform (1 to 4 of them), sent only when it differs from what its program holds */
  uf(gl: WebGL2RenderingContext, name: string, ...v: number[]) {
    const sh = this.sh!
    const was = sh.val.get(name)
    if (was && was.length === v.length && was.every((x, i) => x === v[i])) return
    sh.val.set(name, v)
    let l = sh.loc.get(name)
    if (l === undefined) { l = gl.getUniformLocation(sh.prog, name); sh.loc.set(name, l) }
    if (v.length === 1) gl.uniform1f(l, v[0])
    else if (v.length === 2) gl.uniform2f(l, v[0], v[1])
    else if (v.length === 3) gl.uniform3f(l, v[0], v[1], v[2])
    else gl.uniform4f(l, v[0], v[1], v[2], v[3])
  }

  lost() { this.sh = null; this.vao = null; this.buf = null; shared.clear(); unbind() }
}

// ── The hex grid ──────────────────────────────────────────────────────────────────

const HEX_VS = `#version 300 es
uniform vec2 res;
uniform vec3 cam;      // pan x, y, zoom
uniform float frameDpr;
uniform float phase;   // the pulse's: the view's time, halved
in vec2 center;        // in the drawing's units
out float vAcross;     // from the line's middle, CSS pixels
flat out float vAlpha;
flat out float vHalf;
void main() {
  // Half a 0.5 line, zoomed; thinner than a device pixel, a pixel wide and dimmed (as stroke does)
  float hw = 0.25 * cam.z, least = 0.5 / frameDpr, dim = 1.0;
  if (hw < least) { dim = hw / least; hw = least; }
  vHalf = hw;
  // Its alpha, pulsing out from the middle, in fortieths as the 2D grid batched it
  vAlpha = floor(0.15 * (sin(phase + length(center) * 0.005) * 0.3 + 0.7) * 40.0 + 0.5) / 40.0 * dim;
  // A closed strip round the outline, 7 corners (the first again) of 2: out and in, mitred, with a
  // device pixel's fringe either side
  int k = (gl_VertexID >> 1) % 6;
  float side = (gl_VertexID & 1) == 0 ? 1.0 : -1.0;
  float a = -1.5707963267948966 + float(k) * 1.0471975511965976;
  vec2 dir = vec2(cos(a), sin(a));
  float off = hw + 1.0 / frameDpr;
  vAcross = side * off;
  vec2 p = center * cam.z + cam.xy + dir * (24.0 * cam.z + side * off * 1.1547005383792515);
  vec2 c = p / res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`

const HEX_FS = `#version 300 es
precision highp float;
uniform float dpr;
uniform vec3 color;
in float vAcross;
flat in float vAlpha;
flat in float vHalf;
out vec4 outColor;
void main() {
  float cover = clamp((vHalf - abs(vAcross)) * dpr + 0.5, 0.0, 1.0);
  outColor = vec4(color, 1.0) * cover * vAlpha;
}`

/**
 * The view's hex grid: a hexagon an instance, its pulse worked out in the shader. The hexagons are
 * found again only when the view pans, zooms or resizes
 */
export class HexGridLayer implements Layer {
  private gpu = new Instances(HEX_VS, HEX_FS, [2], ['center'], false)
  private cam = [0, 0, 1]
  private phase = 0
  private color: readonly [number, number, number] = [0, 0, 0]
  private key = ''

  /** This frame's grid: the 2D grid's hexagons (drawHexGrid's), at the view's pan and zoom */
  set(transform: { x: number; y: number; scale: number }, width: number, height: number, time: number, color: string) {
    this.cam = [transform.x, transform.y, transform.scale]
    this.phase = (time * 0.5) % (Math.PI * 2)
    const [r, g, b] = rgba(color)
    this.color = [r, g, b]
    const key = `${transform.x}|${transform.y}|${transform.scale}|${width}|${height}`
    if (key === this.key) return
    this.key = key
    const size = 60, hexHeight = size * Math.sqrt(3)
    const startX = Math.floor(-transform.x / transform.scale / (size * 1.5)) * (size * 1.5) - size * 3
    const startY = Math.floor(-transform.y / transform.scale / hexHeight) * hexHeight - hexHeight * 2
    const endX = startX + width / transform.scale + size * 6
    const endY = startY + height / transform.scale + hexHeight * 4
    const cols = Math.ceil((endX - startX) / (size * 1.5)) + 1, rows = Math.ceil((endY - startY) / hexHeight) + 1
    this.gpu.reserve(cols * rows)
    const d = this.gpu.data
    let n = 0
    for (let x = startX; x < endX; x += size * 1.5) {
      const offsetY = ((x - startX) / (size * 1.5)) % 2 === 0 ? 0 : hexHeight / 2
      for (let y = startY; y < endY; y += hexHeight) { d[2 * n] = x; d[2 * n + 1] = y + offsetY; n++ }
    }
    this.gpu.count = n
    this.gpu.dirty = true
  }

  draw(gl: WebGL2RenderingContext, view: LayerView) {
    if (!this.gpu.use(gl)) return
    this.gpu.uf(gl, 'res', view.resW, view.resH)
    this.gpu.uf(gl, 'cam', this.cam[0], this.cam[1], this.cam[2])
    this.gpu.uf(gl, 'frameDpr', view.frameDpr)
    this.gpu.uf(gl, 'dpr', view.dpr)
    this.gpu.uf(gl, 'phase', this.phase)
    this.gpu.uf(gl, 'color', this.color[0], this.color[1], this.color[2])
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 14, this.gpu.count)
  }

  lost() { this.gpu.lost() }
}

// ── Dots ──────────────────────────────────────────────────────────────────────────

const DOT_VS = `#version 300 es
uniform vec2 res;
uniform float frameDpr;
in vec2 corner;
in vec4 dot;           // x, y in CSS pixels; radius; alpha
out vec2 vLocal;
flat out float vRadius;
flat out float vAlpha;
void main() {
  // A dot smaller than a device pixel dims as its area does (as the painter's disc)
  float r = dot.z, a = dot.w, least = 0.5 / frameDpr;
  if (r < least) { a *= (r / least) * (r / least); r = least; }
  vRadius = r;
  vAlpha = a;
  vLocal = corner * (r + 1.0 / frameDpr);
  vec2 c = (dot.xy + vLocal) / res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`

const DOT_FS = `#version 300 es
precision highp float;
uniform float dpr;
uniform vec3 color;
in vec2 vLocal;
flat in float vRadius;
flat in float vAlpha;
out vec4 outColor;
void main() {
  float cover = clamp((vRadius - length(vLocal)) * dpr + 0.5, 0.0, 1.0);
  outColor = vec4(color, 1.0) * vAlpha * cover;
}`

/** Filled circles of one color, each its own size and alpha, in the canvas's pixels: the painter's discs */
export class DotsLayer implements Layer {
  private gpu = new Instances(DOT_VS, DOT_FS, [4], ['dot'])
  private color: readonly [number, number, number] = [0, 0, 0]

  /** This frame's dots: x, y, radius, alpha, four numbers each */
  set(dots: ArrayLike<number>, count: number, color: string) {
    const [r, g, b] = rgba(color)
    this.color = [r, g, b]
    this.gpu.reserve(count)
    const d = this.gpu.data
    for (let i = 0; i < count * 4; i++) d[i] = dots[i]
    this.gpu.count = count
    this.gpu.dirty = true
  }

  draw(gl: WebGL2RenderingContext, view: LayerView) {
    if (!this.gpu.use(gl)) return
    this.gpu.uf(gl, 'res', view.resW, view.resH)
    this.gpu.uf(gl, 'frameDpr', view.frameDpr)
    this.gpu.uf(gl, 'dpr', view.dpr)
    this.gpu.uf(gl, 'color', this.color[0], this.color[1], this.color[2])
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.gpu.count)
  }

  lost() { this.gpu.lost() }
}

// ── The backdrop ──────────────────────────────────────────────────────────────────

const BACKDROP_VS = `#version 300 es
void main() {
  // One triangle over the whole view
  vec2 p = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}`

const BACKDROP_FS = `#version 300 es
precision highp float;
uniform vec4 ellipse;  // center x, y and radii, CSS pixels
uniform float dpr;
uniform float resH;
out vec4 outColor;
void main() {
  // The view's backdrop, as its CSS draws it: an ellipse, 1 at its edge
  vec2 p = vec2(gl_FragCoord.x / dpr, resH - gl_FragCoord.y / dpr);
  float t = length((p - ellipse.xy) / ellipse.zw);
  vec3 c = t < 0.45 ? mix(vec3(0.0706, 0.0471, 0.0941), vec3(0.0275, 0.0275, 0.102), t / 0.45)
         : mix(vec3(0.0275, 0.0275, 0.102), vec3(0.0196, 0.0196, 0.0627), clamp((t - 0.45) / 0.35, 0.0, 1.0));
  outColor = vec4(c, 1.0);
}`

/** The view's backdrop: every pixel, by a shader of its own */
export class BackdropLayer implements Layer {
  private prog: WebGLProgram | null = null
  private vao: WebGLVertexArrayObject | null = null
  private loc: Record<string, WebGLUniformLocation | null> = {}
  private e = [0, 0, 1, 1]

  set(cx: number, cy: number, rx: number, ry: number) { this.e = [cx, cy, rx, ry] }

  draw(gl: WebGL2RenderingContext, view: LayerView) {
    if (!this.prog) {
      this.prog = program(gl, BACKDROP_VS, BACKDROP_FS, [])
      this.vao = gl.createVertexArray()
      for (const n of ['ellipse', 'dpr', 'resH']) this.loc[n] = gl.getUniformLocation(this.prog, n)
    }
    useProgram(gl, this.prog)
    bindVao(gl, this.vao)
    gl.uniform4f(this.loc.ellipse, this.e[0], this.e[1], this.e[2], this.e[3])
    gl.uniform1f(this.loc.dpr, view.dpr)
    gl.uniform1f(this.loc.resH, view.resH)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  lost() { this.prog = null; this.vao = null }
}

// ── Agents' bodies ────────────────────────────────────────────────────────────────

const AGENT_VS = `#version 300 es
uniform vec2 res;
uniform vec3 cam;      // pan x, y, zoom
uniform float frameDpr;
in vec2 corner;
in vec4 a0;            // x, y (the drawing's units), r, opacity
in vec4 a1;            // the state's color, the ring's alpha
in vec4 a2;            // the ring's width, its dash on and off (0: solid), the dash's offset
in vec4 a3;            // the scanline's middle y, half height, peak alpha; the outer ring's radius
out vec2 vLocal;       // from the center, the drawing's units
flat out vec4 v0; flat out vec4 v1; flat out vec4 v2; flat out vec4 v3;
void main() {
  v0 = a0; v1 = a1; v2 = a2; v3 = a3;
  // A square round the outer ring and its fringe (the hexagon's corners are r from the center)
  float reach = a3.w + 1.0 + 3.0 / (frameDpr * cam.z);
  vLocal = corner * reach;
  vec2 p = (a0.xy + vLocal) * cam.z + cam.xy;
  vec2 c = p / res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`

const AGENT_FS = `#version 300 es
precision highp float;
uniform vec3 cam;
uniform float dpr;
uniform float frameDpr;
uniform vec4 interior;   // the inside's color, premultiplied
uniform float outerAlpha;
in vec2 vLocal;
flat in vec4 v0; flat in vec4 v1; flat in vec4 v2; flat in vec4 v3;
out vec4 outColor;

// The distance from a hexagon of radius R (pointed at the top) round the center, mitred at its corners
float hexDist(vec2 q, float R) {
  q = abs(q);
  return max(q.x, dot(q, vec2(0.5, 0.8660254037844386))) - R * 0.8660254037844386;
}
// A stroke along it, its distance in CSS pixels, as the painter's strips cover: a line thinner than a
// device pixel drawn a pixel wide and dimmed
float strokeCover(float d, float widthCss) {
  float hw = widthCss * 0.5, least = 0.5 / frameDpr, dim = 1.0;
  if (hw < least) { dim = hw / least; hw = least; }
  return abs(d) > hw + 1.0 / frameDpr ? 0.0 : clamp((hw - abs(d)) * dpr + 0.5, 0.0, 1.0) * dim;
}
// A fill's edge, as the painter's fringe: whole inside, half at the edge, nothing half a pixel out
float fillCover(float d) { return d < 0.0 ? 1.0 : clamp(0.5 - d * dpr, 0.0, 1.0); }
vec4 over(vec4 top, vec4 under) { return top + under * (1.0 - top.a); }

void main() {
  float z = cam.z, r = v0.z;
  vec2 q = vLocal;
  vec3 color = v1.rgb;
  vec4 c = vec4(0.0);
  // The ambient outer ring: a line 1 wide, the state's color faint
  c = over(vec4(color, 1.0) * outerAlpha * strokeCover(hexDist(q, v3.w) * z, z), c);
  // The inside, and the scanline crossing it
  float dIn = hexDist(q, r) * z;
  float inside = fillCover(dIn);
  c = over(interior * inside, c);
  float t = (q.y - (v3.x - v3.y)) / (2.0 * v3.y);
  float band = t < 0.0 || t > 1.0 ? 0.0 : 1.0 - abs(2.0 * t - 1.0);
  c = over(vec4(color, 1.0) * v3.z * band * inside, c);
  // The state's ring, dashed along the outline from its top corner, clockwise
  float cover = strokeCover(dIn, v2.x * z);
  if (v2.y > 0.0 && cover > 0.0) {
    float a = atan(q.y, q.x) + 1.5707963267948966;
    if (a < 0.0) a += 6.283185307179586;
    float k = min(floor(a / 1.0471975511965976), 5.0);
    float a0 = k * 1.0471975511965976 - 1.5707963267948966, a1 = a0 + 1.0471975511965976;
    vec2 p0 = r * vec2(cos(a0), sin(a0)), p1 = r * vec2(cos(a1), sin(a1));
    float s = k * r + dot(q - p0, normalize(p1 - p0));
    float period = v2.y + v2.z;
    float phase = mod(s + v2.w, period);
    if (phase >= v2.y) cover = 0.0;
  }
  c = over(vec4(color, 1.0) * v1.a * cover, c);
  outColor = c * v0.w;
}`

/** The agents' hexagons, one instance each: outer ring, inside, scanline and state ring, in that order */
export class AgentBodyLayer implements Layer {
  private gpu = new Instances(AGENT_VS, AGENT_FS, [4, 4, 4, 4], ['a0', 'a1', 'a2', 'a3'])
  private cam = [0, 0, 1]
  private interior = [0, 0, 0, 0]
  private outerAlpha = 0

  /** This frame's agents, 16 numbers each (see AGENT_VS), at the view's pan and zoom */
  set(data: ArrayLike<number>, count: number, cam: readonly [number, number, number], interior: string, outerAlpha: number) {
    this.cam = [cam[0], cam[1], cam[2]]
    const [r, g, b, a] = rgba(interior)
    this.interior = [r * a, g * a, b * a, a]
    this.outerAlpha = outerAlpha
    this.gpu.reserve(count)
    const d = this.gpu.data
    for (let i = 0; i < count * 16; i++) d[i] = data[i]
    this.gpu.count = count
    this.gpu.dirty = true
  }

  draw(gl: WebGL2RenderingContext, view: LayerView) {
    if (!this.gpu.use(gl)) return
    this.gpu.uf(gl, 'res', view.resW, view.resH)
    this.gpu.uf(gl, 'cam', this.cam[0], this.cam[1], this.cam[2])
    this.gpu.uf(gl, 'frameDpr', view.frameDpr)
    this.gpu.uf(gl, 'dpr', view.dpr)
    this.gpu.uf(gl, 'interior', this.interior[0], this.interior[1], this.interior[2], this.interior[3])
    this.gpu.uf(gl, 'outerAlpha', this.outerAlpha)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.gpu.count)
  }

  lost() { this.gpu.lost() }
}

// ── Tool cards ────────────────────────────────────────────────────────────────────

const CARD_VS = `#version 300 es
uniform vec2 res;
uniform vec3 cam;
uniform float frameDpr;
in vec2 corner;
in vec4 a0;            // center x, y, half width, half height (the drawing's units)
in vec4 a1;            // the fill, premultiplied
in vec4 a2;            // the outline, premultiplied
in vec4 a3;            // corner radius, outline width, ring radius, opacity
in vec4 a4;            // the ring's start angle and sweep (0: none), its dash on and off (0: solid)
out vec2 vLocal;
flat out vec4 v0; flat out vec4 v1; flat out vec4 v2; flat out vec4 v3; flat out vec4 v4;
void main() {
  v0 = a0; v1 = a1; v2 = a2; v3 = a3; v4 = a4;
  float reach = max(max(a0.z, a0.w) + a3.y, a4.y > 0.0 ? a3.z + 1.0 : 0.0) + 1.0 + 3.0 / (frameDpr * cam.z);
  vLocal = corner * reach;
  vec2 p = (a0.xy + vLocal) * cam.z + cam.xy;
  vec2 c = p / res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`

const CARD_FS = `#version 300 es
precision highp float;
uniform vec3 cam;
uniform float dpr;
uniform float frameDpr;
uniform vec4 ringColor;   // premultiplied
in vec2 vLocal;
flat in vec4 v0; flat in vec4 v1; flat in vec4 v2; flat in vec4 v3; flat in vec4 v4;
out vec4 outColor;
vec4 over(vec4 top, vec4 under) { return top + under * (1.0 - top.a); }
void main() {
  float z = cam.z, px = 1.0 / frameDpr;
  // The rounded rectangle as the painter's: in CSS pixels, each corner six chords
  float r = v3.x * z;
  vec2 q = abs(vLocal * z) - (v0.zw * z - r);
  float d = max(q.x, q.y) - r;
  if (q.x > 0.0 && q.y > 0.0) {
    float m = max(max(dot(q, vec2(0.9914448613738104, 0.1305261922200516)), dot(q, vec2(0.9238795325112867, 0.3826834323650898))),
                  max(dot(q, vec2(0.7933533402912352, 0.6087614290087207)), dot(q, vec2(0.6087614290087207, 0.7933533402912352))));
    m = max(m, max(dot(q, vec2(0.3826834323650898, 0.9238795325112867)), dot(q, vec2(0.1305261922200516, 0.9914448613738104))));
    d = max(d, m - r * 0.9914448613738104);
  }
  vec4 c = v1 * (d < 0.0 ? 1.0 : d < px ? clamp(0.5 - d * dpr, 0.0, 1.0) : 0.0);
  float hw = v3.y * z * 0.5;
  c = over(v2 * (abs(d) > hw + px ? 0.0 : clamp((hw - abs(d)) * dpr + 0.5, 0.0, 1.0)), c);
  // The spinning ring: an arc from its start, clockwise, 1.5 wide
  if (v4.y > 0.0) {
    float rr = v3.z * z, rd = length(vLocal * z) - rr, rhw = 0.75 * z;
    float cover = abs(rd) > rhw + px ? 0.0 : clamp((rhw - abs(rd)) * dpr + 0.5, 0.0, 1.0);
    float a = mod(atan(vLocal.y, vLocal.x) - v4.x, 6.283185307179586);
    if (a > v4.y) cover = 0.0;
    if (v4.z > 0.0 && mod(a * v3.z, v4.z + v4.w) >= v4.z) cover = 0.0;
    c = over(ringColor * cover, c);
  }
  outColor = c * v3.w;
}`

/** Tool cards, one instance each: fill, outline and spinning ring, in that order, in the cards' order */
export class CardLayer implements Layer {
  private gpu = new Instances(CARD_VS, CARD_FS, [4, 4, 4, 4, 4], ['a0', 'a1', 'a2', 'a3', 'a4'])
  private cam = [0, 0, 1]
  private ring = [0, 0, 0, 0]

  set(data: ArrayLike<number>, count: number, cam: readonly [number, number, number], ringColor: string) {
    this.cam = [cam[0], cam[1], cam[2]]
    const [r, g, b, a] = rgba(ringColor)
    this.ring = [r * a, g * a, b * a, a]
    this.gpu.reserve(count)
    const d = this.gpu.data
    for (let i = 0; i < count * 20; i++) d[i] = data[i]
    this.gpu.count = count
    this.gpu.dirty = true
  }

  draw(gl: WebGL2RenderingContext, view: LayerView) {
    if (!this.gpu.use(gl)) return
    this.gpu.uf(gl, 'res', view.resW, view.resH)
    this.gpu.uf(gl, 'cam', this.cam[0], this.cam[1], this.cam[2])
    this.gpu.uf(gl, 'frameDpr', view.frameDpr)
    this.gpu.uf(gl, 'dpr', view.dpr)
    this.gpu.uf(gl, 'ringColor', this.ring[0], this.ring[1], this.ring[2], this.ring[3])
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.gpu.count)
  }

  lost() { this.gpu.lost() }
}

// ── Beams ─────────────────────────────────────────────────────────────────────────

const BEAM_SEGMENTS = 16
const BEAM_VS = `#version 300 es
uniform vec2 res;
uniform vec3 cam;
uniform float frameDpr;
in vec4 a0;            // from x, y; first control point x, y (the drawing's units)
in vec4 a1;            // second control point x, y; to x, y
in vec4 a2;            // the color, premultiplied
in vec2 a3;            // the width at its start and at its end
out float vDist;       // how far into the fringe, CSS pixels
flat out float vCore;
flat out vec4 vColor;
const float SEG = ${BEAM_SEGMENTS}.0;
vec2 bez(float t) {
  float m = 1.0 - t;
  return m * m * m * a0.xy + 3.0 * m * m * t * a0.zw + 3.0 * m * t * t * a1.xy + t * t * t * a1.zw;
}
// The ribbon's sample i: its middle and its half width across, as the CPU worked them out (a short
// chord either side of t for the direction)
void sampleAt(float i, out vec2 p, out vec2 n) {
  float t = i / SEG;
  float hw = (a3.x + (a3.y - a3.x) * t) * 0.5;
  vec2 d = bez(min(1.0, t + 0.001)) - bez(max(0.0, t - 0.001));
  float len = length(d);
  d = len > 0.0 ? d / len : vec2(1.0, 0.0);
  p = bez(t) * cam.z + cam.xy;
  n = vec2(-d.y, d.x) * hw * cam.z;
}
vec2 side(float i, float s) { vec2 p, n; sampleAt(clamp(i, 0.0, SEG), p, n); return p + n * s; }
vec2 outward(vec2 e) { float l = length(e); return l > 0.0 ? vec2(-e.y, e.x) / l : vec2(0.0); }
// A corner of the outline (left side forward, right side back): its fringe's outer point, along the
// mean of its two edges' normals, a device pixel, mitred as the painter's
vec2 fringeAt(float i, float s) {
  vec2 here = side(i, s), prev, next;
  if (s > 0.0) { prev = i <= 0.0 ? side(0.0, -1.0) : side(i - 1.0, 1.0); next = i >= SEG ? side(SEG, -1.0) : side(i + 1.0, 1.0); }
  else { prev = i >= SEG ? side(SEG, 1.0) : side(i + 1.0, -1.0); next = i <= 0.0 ? side(0.0, 1.0) : side(i - 1.0, -1.0); }
  vec2 o0 = outward(here - prev), o1 = outward(next - here);
  vec2 mn = o0 + o1;
  float ml = length(mn);
  mn = ml < 1e-6 ? o1 : mn / ml;
  float miter = min(2.0, 1.0 / max(0.5, dot(mn, o1)));
  return here + mn * miter / frameDpr;
}
void main() {
  vColor = a2;
  int id = gl_VertexID;
  vec2 pos;
  vDist = 0.0;
  vCore = 0.0;
  if (id >= ${BEAM_SEGMENTS} * 18) {
    // The ends' fringes: across the end (cap 0) and the start (cap 1), between the corners' points
    int k = id - ${BEAM_SEGMENTS} * 18, cap = k / 6, v = k - cap * 6;
    float i = cap == 0 ? SEG : 0.0;
    int corner = v == 0 || v == 3 ? 0 : v == 1 ? 1 : v == 2 || v == 4 ? 2 : 3;
    // 0: left, 1: right, 2: right's outer, 3: left's outer
    float s = corner == 0 || corner == 3 ? 1.0 : -1.0;
    bool outer = corner >= 2;
    pos = outer ? fringeAt(i, s) : side(i, s);
    vDist = outer ? 1.0 / frameDpr : 0.0;
  } else {
    int seg = id / 18, within = id - seg * 18, band = within / 6, v = within - band * 6;
    // A quad of the band between two columns: outer left, left, right, outer right
    bool second = v == 2 || v == 4 || v == 5;
    bool atB = v == 1 || v == 2 || v == 4;
    int col = atB ? band + 1 : band;
    float i = float(seg + (second ? 1 : 0));
    float s = col <= 1 ? 1.0 : -1.0;
    vCore = band == 1 ? 1.0 : 0.0;
    bool outer = col == 0 || col == 3;
    pos = outer ? fringeAt(i, s) : side(i, s);
    vDist = outer ? 1.0 / frameDpr : 0.0;
  }
  vec2 c = pos / res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`

const BEAM_FS = `#version 300 es
precision highp float;
uniform float dpr;
in float vDist;
flat in float vCore;
flat in vec4 vColor;
out vec4 outColor;
void main() {
  // Whole inside, as the polygon's own triangles; its fringe half at the edge, gone half a pixel out
  float cover = vCore > 0.5 ? 1.0 : clamp(0.5 - vDist * dpr, 0.0, 1.0);
  outColor = vColor * cover;
}`

/** Tapered beams, one instance each, their ribbons built on the GPU, in their order */
export class BeamLayer implements Layer {
  private gpu = new Instances(BEAM_VS, BEAM_FS, [4, 4, 4, 2], ['a0', 'a1', 'a2', 'a3'], false)
  private cam = [0, 0, 1]

  /** This frame's beams, 14 numbers each: from, two control points, to; the color premultiplied; the widths */
  set(data: ArrayLike<number>, count: number, cam: readonly [number, number, number]) {
    this.cam = [cam[0], cam[1], cam[2]]
    this.gpu.reserve(count)
    const d = this.gpu.data
    for (let i = 0; i < count * 14; i++) d[i] = data[i]
    this.gpu.count = count
    this.gpu.dirty = true
  }

  draw(gl: WebGL2RenderingContext, view: LayerView) {
    if (!this.gpu.use(gl)) return
    this.gpu.uf(gl, 'res', view.resW, view.resH)
    this.gpu.uf(gl, 'cam', this.cam[0], this.cam[1], this.cam[2])
    this.gpu.uf(gl, 'frameDpr', view.frameDpr)
    this.gpu.uf(gl, 'dpr', view.dpr)
    gl.drawArraysInstanced(gl.TRIANGLES, 0, BEAM_SEGMENTS * 18 + 12, this.gpu.count)
  }

  lost() { this.gpu.lost() }
}

// ── Shapes ────────────────────────────────────────────────────────────────────────

const SHAPE_VS = `#version 300 es
uniform vec2 res;
uniform vec3 cam;
uniform float frameDpr;
in vec2 corner;
in vec4 a0;            // x, y (the drawing's units), p0, p1
in vec4 a1;            // the color (not premultiplied), its alpha
in vec4 a2;            // kind, p2, p3, p4
in vec4 a3;            // p5, p6
out vec2 vLocal;
flat out vec4 v0; flat out vec4 v1; flat out vec4 v2; flat out vec4 v3;
void main() {
  v0 = a0; v1 = a1; v2 = a2; v3 = a3;
  float px = 1.0 / (frameDpr * cam.z), k = a2.x, reach;
  if (k < 0.5) reach = max(a0.z, 0.5 * px) + 2.0 * px;          // disc
  else if (k < 1.5) reach = a0.w;                                 // radial glow
  else reach = a0.z + a0.w + 2.0 * px;                            // hexagon ring, arc
  vLocal = corner * reach;
  vec2 p = (a0.xy + vLocal) * cam.z + cam.xy;
  vec2 c = p / res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`

const SHAPE_FS = `#version 300 es
precision highp float;
uniform vec3 cam;
uniform float dpr;
uniform float frameDpr;
in vec2 vLocal;
flat in vec4 v0; flat in vec4 v1; flat in vec4 v2; flat in vec4 v3;
out vec4 outColor;
float hexDist(vec2 q, float R) {
  q = abs(q);
  return max(q.x, dot(q, vec2(0.5, 0.8660254037844386))) - R * 0.8660254037844386;
}
float strokeCover(float d, float widthCss) {
  float hw = widthCss * 0.5, least = 0.5 / frameDpr, dim = 1.0;
  if (hw < least) { dim = hw / least; hw = least; }
  return abs(d) > hw + 1.0 / frameDpr ? 0.0 : clamp((hw - abs(d)) * dpr + 0.5, 0.0, 1.0) * dim;
}
void main() {
  float z = cam.z, k = v2.x, a = v1.a, cover = 0.0;
  if (k < 0.5) {
    // A disc as the painter's: its edge over a pixel; smaller than half a device pixel, dimmed by area
    float r = v0.z * z, least = 0.5 / frameDpr;
    if (r < least) { a *= (r / least) * (r / least); r = least; }
    cover = clamp((r - length(vLocal) * z) * dpr + 0.5, 0.0, 1.0);
  } else if (k < 1.5) {
    // A radial glow from r0 to r1: three stops' alphas, the middle one at p5 (1: two stops), nothing past r1
    float len = length(vLocal), r0 = v0.z, r1 = v0.w;
    if (len > r1) discard;
    float t = clamp((len - r0) / max(r1 - r0, 1e-6), 0.0, 1.0), m = v3.x;
    cover = t <= m ? mix(v2.y, v2.z, m > 0.0 ? t / m : 1.0) : mix(v2.z, v2.w, (t - m) / max(1.0 - m, 1e-6));
  } else if (k < 2.5) {
    cover = strokeCover(hexDist(vLocal, v0.z) * z, v0.w * z);
  } else {
    // An arc from p2, clockwise, p3 round, dashed p5 on and p6 off when p5 isn't 0
    cover = strokeCover((length(vLocal) - v0.z) * z, v0.w * z);
    float ang = mod(atan(vLocal.y, vLocal.x) - v2.y, 6.283185307179586);
    if (ang > v2.z) cover = 0.0;
    if (v3.x > 0.0 && mod(ang * v0.z, v3.x + v3.y) >= v3.x) cover = 0.0;
  }
  outColor = vec4(v1.rgb, 1.0) * a * cover;
}`

/** Small shapes, one instance each, in their order: discs, radial glows, hexagon rings, arcs */
export class ShapeLayer implements Layer {
  private gpu = new Instances(SHAPE_VS, SHAPE_FS, [4, 4, 4, 4], ['a0', 'a1', 'a2', 'a3'])
  private cam = [0, 0, 1]

  set(data: ArrayLike<number>, count: number, cam: readonly [number, number, number]) {
    this.cam = [cam[0], cam[1], cam[2]]
    this.gpu.reserve(count)
    const d = this.gpu.data
    for (let i = 0; i < count * 16; i++) d[i] = data[i]
    this.gpu.count = count
    this.gpu.dirty = true
  }

  draw(gl: WebGL2RenderingContext, view: LayerView) {
    if (!this.gpu.use(gl)) return
    this.gpu.uf(gl, 'res', view.resW, view.resH)
    this.gpu.uf(gl, 'cam', this.cam[0], this.cam[1], this.cam[2])
    this.gpu.uf(gl, 'frameDpr', view.frameDpr)
    this.gpu.uf(gl, 'dpr', view.dpr)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.gpu.count)
  }

  lost() { this.gpu.lost() }
}
