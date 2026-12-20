/**
 * The painter the canvases draw through on the GPU: the whole scene gathered into one vertex stream
 * and drawn in a single WebGL 2 call. Canvas 2D drew each of its thousands of strokes and dots as a path of its own, to be
 * filled, antialiased and blended by the browser; here each is a few triangles, and the shader
 * antialiases them as it colors them.
 *
 * One blend for everything: colors are premultiplied, so "over" is (rgb·a, a), and additive light,
 * the 2D scene's `lighter`, is the same color with an alpha of 0. Layers mix freely, in order,
 * without a change of state. Light with no alpha only shows on something opaque, so the canvas is:
 * the frame starts with the view's backdrop, and the page composites it without blending.
 *
 * Coordinates are CSS pixels, as the 2D scene's; the shader scales them to the device's.
 */
import { VERTEX as FULLSCREEN, blurShader } from '../gl-bloom'
import { benchProbe } from '@/lib/bench-probe'
import { bindVao, unbind, useProgram, AgentBodyLayer, BackdropLayer, BeamLayer, CardLayer, ShapeLayer, DotsLayer, HexGridLayer, type Layer } from './layers'

const VERTEX = `#version 300 es
uniform vec2 res;
in vec2 pos;
in vec4 color;
in vec4 shape;
out vec4 vColor;
out vec3 vShape;
flat out int vMode;
flat out float vEdge;
void main() {
  vColor = color;
  vShape = shape.xyz;
  vMode = int(shape.w + 0.5);
  vEdge = (fract(shape.w + 0.5) - 0.5) / 0.4;
  vec2 c = pos / res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`

/**
 * By mode: 0 flat (fills and gradient meshes, colored per vertex); 1 a line, shape.x its signed
 * distance across and shape.y its half width; 2 a disc, shape.xy the offset from its center and
 * shape.z its radius; 3 a glow, fading from its center to its radius; 4 text, shape.xy into the atlas,
 * tinted; 5 the view's backdrop; 6 a soft line, fading from its middle to its edges (a shadow);
 * 7 an image from the atlas, in its own colors; 9 a radial gradient from the ramp (radial); 10 and 11
 * a rounded rectangle's fill and outline (roundRectFill, roundRectStroke).
 * Distances are CSS pixels: `dpr` turns an edge into one device pixel of antialiasing.
 */
const FRAGMENT = `#version 300 es
precision highp float;
uniform float dpr;
uniform sampler2D atlas;
/** The frame: x, y, z unused; w the device's dpr (the fringes' reach, which the bloom's own dpr doesn't change) */
uniform vec4 frame;
uniform sampler2D ramp;
in vec4 vColor;
flat in float vEdge;
in vec3 vShape;
flat in int vMode;
out vec4 outColor;
void main() {
  float cover = 1.0;
  if (vMode == 1) cover = clamp((vShape.y - abs(vShape.x)) * dpr + 0.5, 0.0, 1.0);
  else if (vMode == 2) cover = clamp((vShape.z - length(vShape.xy)) * dpr + 0.5, 0.0, 1.0);
  else if (vMode == 3) cover = max(0.0, 1.0 - length(vShape.xy) / vShape.z);
  else if (vMode == 4) cover = texture(atlas, vShape.xy).a;
  else if (vMode == 6) cover = clamp(1.0 - abs(vShape.x) / vShape.y, 0.0, 1.0);
  else if (vMode == 7) { outColor = texture(atlas, vShape.xy) * vColor.a; return; }
  else if (vMode == 9) {
    // A radial gradient: its row of the ramp, read at the distance from r0 to r1 (vEdge: its last
    // stop's offset, where it ends). Its strength in vColor: rgb as drawn, alpha 0 when it adds
    float len = length(vShape.xy), k = fract(vShape.z) * 2.0;
    float t = clamp((len - k) / max(1.0 - k, 1e-6), 0.0, 1.0);
    if (len - k > vEdge * (1.0 - k) + 1e-5) { outColor = vec4(0.0); return; }
    vec4 c = texture(ramp, vec2((t * 255.0 + 0.5) / 256.0, (floor(vShape.z) + 0.5) / 256.0));
    outColor = vec4(c.rgb * vColor.r, c.a * vColor.a);
    return;
  }
  else if (vMode == 10 || vMode == 11) {
    // A rounded rectangle's quarter, in its corner's own units: q from the corner's center, the
    // corner toward +x, +y, r its radius. The shape is the path's polygon, not a circle: each corner
    // six chords of 15 degrees, as roundRect flattens it, and the distance from it mitred, as the fill's
    // fringe and the stroke's strip were
    vec2 q = vShape.xy;
    float r = vShape.z;
    float d = max(q.x, q.y) - r;
    if (q.x > 0.0 && q.y > 0.0) {
      // The chords' lines, normals at 7.5, 22.5 ... 82.5 degrees: the farthest is the chord facing q
      float m = max(max(dot(q, vec2(0.9914448613738104, 0.1305261922200516)), dot(q, vec2(0.9238795325112867, 0.3826834323650898))),
                    max(dot(q, vec2(0.7933533402912352, 0.6087614290087207)), dot(q, vec2(0.6087614290087207, 0.7933533402912352))));
      m = max(m, max(dot(q, vec2(0.3826834323650898, 0.9238795325112867)), dot(q, vec2(0.1305261922200516, 0.9914448613738104))));
      d = max(d, m - r * 0.9914448613738104);
    }
    // The fringe's and the strip's reach were a device pixel at the frame's own dpr (frame.w)
    float px = 1.0 / frame.w;
    if (vMode == 10) cover = d < 0.0 ? 1.0 : d < px ? clamp(0.5 - d * dpr, 0.0, 1.0) : 0.0;
    else {
      float hw = (r + 1.0) * vEdge / (1.0 - vEdge);
      cover = abs(d) > hw + px ? 0.0 : clamp((hw - abs(d)) * dpr + 0.5, 0.0, 1.0);
    }
  }
  outColor = vColor * cover;
}`

/** A vector's length: Math.hypot's, without its cost (it guards against overflow these never reach) */
const len2 = (x: number, y: number) => Math.sqrt(x * x + y * y)

/** Floats a vertex: x, y; r, g, b, a premultiplied; shape x, y, z, mode */
const STRIDE = 10
const FLAT = 0, LINE = 1, DISC = 2, GLOW = 3, TEXT = 4, SOFT = 6, IMAGE = 7, RADIAL = 9, RRFILL = 10, RRSTROKE = 11

export type RGBA = readonly [number, number, number, number]
const parsed = new Map<string, RGBA>()
/** A CSS color as canvas takes one, 0 to 1: '#rgb(a)', '#rrggbb(aa)', 'rgb(a)(…)' or 'transparent' */
export function rgba(color: string): RGBA {
  let c = parsed.get(color)
  if (!c) {
    c = parseColor(color)
    parsed.set(color, c)
  }
  return c
}

function parseColor(color: string): RGBA {
  const s = color.trim()
  if (s[0] === '#') {
    const hex = s.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const n = (i: number) => parseInt(hex[i] + hex[i], 16) / 255
      return [n(0), n(1), n(2), hex.length === 4 ? n(3) : 1]
    }
    const n = (i: number) => parseInt(hex.slice(i, i + 2), 16) / 255
    return [n(0), n(2), n(4), hex.length >= 8 ? n(6) : 1]
  }
  const m = /^rgba?\(([^)]*)\)$/i.exec(s)
  if (m) {
    const [r, g, b, a = '1'] = m[1].split(/[\s,/]+/).filter(Boolean)
    return [parseFloat(r) / 255, parseFloat(g) / 255, parseFloat(b) / 255, a.endsWith('%') ? parseFloat(a) / 100 : parseFloat(a)]
  }
  if (s === 'white') return [1, 1, 1, 1]
  if (s === 'black') return [0, 0, 0, 1]
  return [0, 0, 0, 0]
}

const ATLAS_W = 2048, ATLAS_H = 2048
/** The ramp texture: a row for each radial gradient's stops, 256 steps from r0 to r1 */
const RAMP_W = 256, RAMP_H = 256

/** A gradient's row of the ramp, RAMP_W steps from offset 0 to 1: premultiplied, each stop's alpha over the strongest's */
export function rampRow(stops: ReadonlyArray<readonly [number, string, number]>, peak: number): Float32Array {
  const out = new Float32Array(RAMP_W * 4)
  const cols = stops.map(([o, c, a]) => { const [r, g, b, ca] = rgba(c); const al = (ca * a) / peak; return [o, r * al, g * al, b * al, al] as const })
  for (let i = 0; i < RAMP_W; i++) {
    const t = i / (RAMP_W - 1)
    let j = 0
    while (j < cols.length - 1 && t > cols[j + 1][0]) j++
    const c0 = cols[j], c1 = cols[Math.min(j + 1, cols.length - 1)]
    const u = t <= c0[0] ? 0 : c1[0] > c0[0] ? Math.min(1, (t - c0[0]) / (c1[0] - c0[0])) : 1
    for (let ch = 1; ch <= 4; ch++) out[i * 4 + ch - 1] = c0[ch] + (c1[ch] - c0[ch]) * u
  }
  return out
}

/** A picture in the atlas: where it is, its size in the units it was drawn in, and the point it's placed by */
export interface Sprite { u0: number; v0: number; u1: number; v1: number; w: number; h: number; ax: number; ay: number }

/** The zoom a picture is drawn into the atlas at: steps of about 9%, so a zooming view reuses them */
export const quantize = (scale: number) => 2 ** (Math.round(Math.log2(Math.max(scale, 1 / 64)) * 8) / 8)

/** A shadow's blur, in steps of about 19%: a blur that breathes or pulses reuses a few pictures */
export const quantizeBlur = (blur: number) => (blur < 0.25 ? 0 : 2 ** (Math.round(Math.log2(blur) * 4) / 4))

export class Painter {
  readonly canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext | null = null
  private program: WebGLProgram | null = null
  private atlasTex: WebGLTexture | null = null
  private rampTex: WebGLTexture | null = null
  /** Each gradient's row of the ramp, by its stops; rows still to be sent up; the next free row */
  private rampRows = new Map<string, number>()
  private rampPending: Array<{ row: number; data: Float32Array }> = []
  private rampNext = 0
  private vao: WebGLVertexArrayObject | null = null
  private uRes: WebGLUniformLocation | null = null
  private uDpr: WebGLUniformLocation | null = null
  private uFrame: WebGLUniformLocation | null = null
  /** The frame's uniform: its dpr in w */
  private frameU = [0, 0, 0, 1]
  /**
   * The frame's geometry goes up into one of three buffer pairs in turn, written in place and grown
   * only when it must be: a buffer allocated anew each frame cost Safari a GPU copy pass of its own
   */
  private ring: Array<{ vbo: WebGLBuffer; ibo: WebGLBuffer; vCap: number; iCap: number }> = []
  private ringAt = 0

  private verts = new Float32Array(STRIDE * 65536)
  private idx = new Uint32Array(65536 * 3)
  private nv = 0
  private ni = 0
  private dpr = 1
  private resW = 0
  private resH = 0

  // A path being gathered: its points, and each point's half width and color
  private px: number[] = []
  private py: number[] = []
  private pw: number[] = []
  private pc: number[] = []

  // Text: each string drawn once into the atlas, white, its coverage read as alpha
  private glyphs = new Map<string, Sprite | null>()
  private shelfX = 0
  private shelfY = 0
  private shelfH = 0
  private scratch = document.createElement('canvas')
  private scratchCtx = this.scratch.getContext('2d')!
  private atlasDpr = 0
  /**
   * The frame's instanced layers, each where it falls among the triangles (the index count when it
   * was drawn): the frame is drawn in runs, triangles and layers in turn, in the order they were drawn
   */
  private marks: Array<{ at: number; layer: Layer }> = []
  private hexLayer = new HexGridLayer()
  private backdropLayer = new BackdropLayer()
  private agentLayer = new AgentBodyLayer()
  private beamLayer = new BeamLayer()
  /** Card layers, reused from frame to frame in the order they're asked for */
  private cardLayers: CardLayer[] = []
  private cardsUsed = 0
  /** Shape layers, as the cards' */
  private shapeLayers: ShapeLayer[] = []
  private shapesUsed = 0
  /** Dot layers, reused from frame to frame in the order they're asked for */
  private dotLayers: DotsLayer[] = []
  private dotsUsed = 0
  /** Under ?bench: the keys of this frame's new pictures */
  private newKeys: string[] = []
  /**
   * Pictures placed in the atlas this frame, still to be drawn into it: drawn as the frame ends,
   * each shelf's together on the scratch canvas and sent up in one upload. An upload each was most
   * of a frame's time when many labels were new at once (a zoom step, the atlas starting again):
   * Safari reads the source canvas back for every upload, about half a millisecond each
   */
  private pending: Array<{ x: number; y: number; w: number; h: number; res: number; draw: (g: CanvasRenderingContext2D) => void }> = []

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    // In the document, as the 2D scene's canvas was: a detached canvas resolves `monospace` to
    // another font (Courier rather than Menlo, in Safari)
    this.scratch.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden;pointer-events:none'
    canvas.after(this.scratch)
    canvas.addEventListener('webglcontextlost', this.onLost)
    canvas.addEventListener('webglcontextrestored', this.onRestored)
    this.init()
    if (!this.gl) this.dispose()
    // Counting is costly: only when asked for (?bench=verts)
    if (benchProbe && new URLSearchParams(window.location.search).get('bench') === 'verts') this.countVertices()
  }

  /** Under ?bench: which shapes the frame's vertices come from */
  private countVertices() {
    const counts = new Map<string, number>()
    ;(window as unknown as { __afVerts: () => object }).__afVerts = () => Object.fromEntries([...counts].toSorted((a, b) => b[1] - a[1]))
    const self = this as unknown as Record<string, (...a: unknown[]) => unknown>
    for (const name of ['disc', 'glow', 'radial', 'polygon', 'stroke', 'image', 'backdrop', 'roundRectFill', 'roundRectStroke']) {
      const f = self[name].bind(this)
      self[name] = (...a: unknown[]) => {
        const before = this.nv; const r = f(...a)
        const key = name === 'polygon' ? `polygon:${a[1]}${a[8] ? ':known' : ''}${a[6] ? ':colors' : ''}` : name === 'stroke' ? `stroke:${this.px.length}` : name
        counts.set(key, (counts.get(key) ?? 0) + this.nv - before); return r
      }
    }
  }

  private onLost = (e: Event) => { e.preventDefault(); this.gl = null }
  private onRestored = () => this.init()

  get ok(): boolean { return !!this.gl }

  private init() {
    // Opaque: light that adds has no alpha, and shows only over something opaque (see above). No
    // multisampling: lines, discs and glows antialias in the shader, fills by a stroke round their
    // edge, and resolving 4× samples was a third of the GPU's time on the scene
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false })
    if (!gl) return
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src); gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader')
      return s
    }
    const p = gl.createProgram()!
    gl.attachShader(p, shader(gl.VERTEX_SHADER, VERTEX))
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, FRAGMENT))
    gl.bindAttribLocation(p, 0, 'pos'); gl.bindAttribLocation(p, 1, 'color'); gl.bindAttribLocation(p, 2, 'shape')
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link')
    this.program = p
    this.uRes = gl.getUniformLocation(p, 'res')
    this.uDpr = gl.getUniformLocation(p, 'dpr')
    this.uFrame = gl.getUniformLocation(p, 'frame')

    this.vao = gl.createVertexArray()
    gl.bindVertexArray(this.vao)
    gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(1); gl.enableVertexAttribArray(2)
    // Made again on this context when it's needed
    this.bloomProgs = null; this.bloomTargets = []
    this.hexLayer.lost(); this.backdropLayer.lost(); this.agentLayer.lost(); this.beamLayer.lost(); for (const l of this.cardLayers) l.lost(); for (const l of this.shapeLayers) l.lost(); for (const l of this.dotLayers) l.lost()
    this.ring = Array.from({ length: 3 }, () => ({ vbo: gl.createBuffer(), ibo: gl.createBuffer(), vCap: 0, iCap: 0 }))

    this.atlasTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, ATLAS_W, ATLAS_H)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)

    // Half floats: a faint glow's colors, premultiplied, keep their precision
    this.rampTex = gl.createTexture()
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.rampTex)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, RAMP_W, RAMP_H)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.activeTexture(gl.TEXTURE0)
    this.rampRows.clear(); this.rampPending = []; this.rampNext = 0

    gl.useProgram(p)
    gl.uniform1i(gl.getUniformLocation(p, 'atlas'), 0)
    gl.uniform1i(gl.getUniformLocation(p, 'ramp'), 1)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.disable(gl.DEPTH_TEST)
    this.gl = gl
    // The atlas is empty again: every string is drawn into it anew
    this.clearAtlas()
  }

  /** Every picture forgotten, to be drawn into the atlas again as it's next needed */
  /** fillText's fast way to text it has drawn: font, baseline, zoom step, then the string */
  private textFront = new Map<string, Map<CanvasTextBaseline, Map<number, Map<string, Sprite & { advance: number }>>>>()
  private fontInfo = new Map<string, { ratio: number }>()
  private lastS = NaN
  private lastQ = 1
  /** A font's size to the nearest quarter pixel, as fillText draws it: the rest of the way, a scale */
  private fontEven(font: string) {
    let f = this.fontInfo.get(font)
    if (!f) {
      const px = /(\d*\.?\d+)px/.exec(font)
      let ratio = 1
      if (px) { const size = parseFloat(px[1]), even = Math.max(0.25, Math.round(size * 4) / 4); if (even !== size) ratio = size / even }
      f = { ratio }
      if (this.fontInfo.size > 500) this.fontInfo.clear()
      this.fontInfo.set(font, f)
    }
    return f
  }

  private clearAtlas() {
    this.glyphs.clear(); this.textFront.clear(); this.shelfX = this.shelfY = this.shelfH = 0
    this.pending = []
  }

  /**
   * This frame's new pictures, drawn into the atlas: those on one shelf lie side by side, so each
   * shelf's are drawn together on the scratch canvas and uploaded at once (one or two a frame)
   */
  private uploadAtlas(gl: WebGL2RenderingContext) {
    const pending = this.pending
    if (pending.length === 0) return
    this.pending = []
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
    const g = this.scratchCtx
    for (let i = 0; i < pending.length;) {
      let j = i
      while (j < pending.length && pending[j].y === pending[i].y) j++
      const x0 = pending[i].x, y = pending[i].y
      const last = pending[j - 1]
      let h = 0
      for (let k = i; k < j; k++) h = Math.max(h, pending[k].h)
      // Only ever grown (resizing reallocates it); the part drawn is cleared first, and the gaps
      // between pictures stay empty, as they are in the atlas
      const w = last.x + last.w - x0
      if (this.scratch.width < w || this.scratch.height < h) {
        this.scratch.width = Math.max(this.scratch.width, w); this.scratch.height = Math.max(this.scratch.height, h)
      } else g.clearRect(0, 0, w, h)
      for (let k = i; k < j; k++) {
        const p = pending[k]
        g.save()
        g.beginPath(); g.rect(p.x - x0, 0, p.w, p.h); g.clip()
        g.setTransform(p.res, 0, 0, p.res, p.x - x0, 0)
        p.draw(g)
        g.restore()
      }
      // Just the part drawn: its top left corner, w by h
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.scratch)
      i = j
    }
  }

  /** This frame's new gradients, sent up: a row each */
  private uploadRamp(gl: WebGL2RenderingContext) {
    if (this.rampPending.length === 0) return
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.rampTex)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    for (const { row, data } of this.rampPending) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, RAMP_W, 1, gl.RGBA, gl.FLOAT, data)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    gl.activeTexture(gl.TEXTURE0)
    this.rampPending = []
  }

  dispose() {
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    this.scratch.remove()
    // The context stays with the canvas, and a scene made on it again (React remounting) takes it up
    this.gl = null
  }

  /** A new frame, the canvas sized to its box at the device's resolution */
  begin(width: number, height: number, dpr: number) {
    this.dpr = dpr
    const w = Math.round(width * dpr), h = Math.round(height * dpr)
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h }
    if (dpr !== this.atlasDpr || this.shelfY + this.shelfH + 4 > ATLAS_H - ATLAS_H / 4) {
      // Labels that change (counting down) fill the atlas over time: start it again, while the
      // biggest picture it takes (a quarter of its height, sprite()) still fits on a row of its own.
      // With less room, a picture that didn't fit was left out of its frame: a glow blinking out
      this.clearAtlas(); this.atlasDpr = dpr
    }
    // Gradients that change (a color fading) fill the ramp over time: start it again between frames
    if (this.rampNext > RAMP_H * 0.85) { this.rampRows.clear(); this.rampNext = 0 }
    this.nv = 0; this.ni = 0
    this.marks = []; this.dotsUsed = 0; this.cardsUsed = 0; this.shapesUsed = 0
    this.resW = width; this.resH = height
    this.frameU[3] = dpr
  }

  /**
   * Everything gathered this frame, in one draw. With `bloom`, the frame's light spread round it at
   * that strength: shrunk to a quarter, blurred, and added back
   */
  end(bloom = 0) {
    const gl = this.gl
    if (!gl) return
    if (benchProbe) { benchProbe.geometry(this.nv, this.ni, this.newKeys); this.newKeys = [] }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindVertexArray(this.vao)
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    if (this.ni === 0 && this.marks.length === 0) {
      gl.clearColor(0, 0, 0, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      return
    }
    gl.useProgram(this.program)
    gl.uniform2f(this.uRes, this.resW, this.resH)
    gl.uniform1f(this.uDpr, this.dpr)
    gl.uniform4fv(this.uFrame, this.frameU)
    gl.activeTexture(gl.TEXTURE0)
    this.uploadAtlas(gl)
    this.uploadRamp(gl)
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
    const r = this.ring[this.ringAt = (this.ringAt + 1) % this.ring.length]
    gl.bindBuffer(gl.ARRAY_BUFFER, r.vbo)
    if (r.vCap < this.nv * STRIDE) { r.vCap = this.verts.length; gl.bufferData(gl.ARRAY_BUFFER, r.vCap * 4, gl.DYNAMIC_DRAW) }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.verts, 0, this.nv * STRIDE)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, STRIDE * 4, 0)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, STRIDE * 4, 8)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, STRIDE * 4, 24)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, r.ibo)
    if (r.iCap < this.ni) { r.iCap = this.idx.length; gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, r.iCap * 4, gl.DYNAMIC_DRAW) }
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, this.idx, 0, this.ni)
    // The bloom's light first: the scene drawn again, small, then blurred
    if (bloom > 0) this.bloom(gl)
    // The scene's first draw covers the canvas: nothing to clear
    this.drawScene(gl, this.dpr)
    if (bloom > 0) this.bloomAdd(gl, bloom)
  }

  /** The frame's runs in order: triangles from the stream, and the instanced layers between them */
  private drawScene(gl: WebGL2RenderingContext, dpr: number) {
    let from = 0
    const view = { resW: this.resW, resH: this.resH, dpr, frameDpr: this.dpr }
    // The stream's program and arrays are bound coming in; between layers, bound again only to draw
    // triangles, and a layer after one of its kind binds nothing
    unbind()
    useProgram(gl, this.program!); bindVao(gl, this.vao)
    const stream = (n: number, at: number) => {
      useProgram(gl, this.program!); bindVao(gl, this.vao)
      gl.drawElements(gl.TRIANGLES, n, gl.UNSIGNED_INT, at * 4)
    }
    for (const { at, layer } of this.marks) {
      if (at > from) stream(at - from, from)
      layer.draw(gl, view)
      from = at
    }
    if (this.ni > from) stream(this.ni - from, from)
    // Left as the stream's, as callers expect
    useProgram(gl, this.program!); bindVao(gl, this.vao)
    unbind()
  }

  /** An instanced layer, drawn here in the frame's order */
  layer(l: Layer) { this.marks.push({ at: this.ni, layer: l }) }

  /** The view's hex grid as a layer: see HexGridLayer */
  hexGrid(transform: { x: number; y: number; scale: number }, width: number, height: number, time: number, color: string) {
    this.hexLayer.set(transform, width, height, time, color)
    this.layer(this.hexLayer)
  }

  /** The agents' hexagons as a layer: see AgentBodyLayer */
  agentBodies(data: ArrayLike<number>, count: number, cam: readonly [number, number, number], interior: string, outerAlpha: number) {
    if (count === 0) return
    this.agentLayer.set(data, count, cam, interior, outerAlpha)
    this.layer(this.agentLayer)
  }

  /** Small shapes as a layer: see ShapeLayer */
  shapes(data: ArrayLike<number>, count: number, cam: readonly [number, number, number]) {
    if (count === 0) return
    const l = this.shapeLayers[this.shapesUsed++] ??= new ShapeLayer()
    l.set(data, count, cam)
    this.layer(l)
  }

  /** Beams as a layer: see BeamLayer */
  beams(data: ArrayLike<number>, count: number, cam: readonly [number, number, number]) {
    if (count === 0) return
    this.beamLayer.set(data, count, cam)
    this.layer(this.beamLayer)
  }

  /** Tool cards as a layer: see CardLayer */
  cards(data: ArrayLike<number>, count: number, cam: readonly [number, number, number], ringColor: string) {
    if (count === 0) return
    const l = this.cardLayers[this.cardsUsed++] ??= new CardLayer()
    l.set(data, count, cam, ringColor)
    this.layer(l)
  }

  /** Filled circles as a layer, x, y, radius, alpha each, in the canvas's pixels: see DotsLayer */
  dots(dots: ArrayLike<number>, count: number, color: string) {
    if (count === 0) return
    const l = this.dotLayers[this.dotsUsed++] ??= new DotsLayer()
    l.set(dots, count, color)
    this.layer(l)
  }

  // ── Bloom ─────────────────────────────────────────────────────────────────────

  private bloomProgs: { blur: WebGLProgram; add: WebGLProgram; dir: WebGLUniformLocation | null; k: WebGLUniformLocation | null } | null = null
  /** Two at a quarter size: the scene drawn small, then blurred across and down */
  private bloomTargets: Array<{ tex: WebGLTexture; fb: WebGLFramebuffer; w: number; h: number }> = []
  private fullscreen: WebGLVertexArrayObject | null = null

  private bloom(gl: WebGL2RenderingContext) {
    const W = this.canvas.width, H = this.canvas.height
    if (!this.bloomProgs) {
      const prog = (frag: string) => {
        const p = gl.createProgram()!
        for (const [type, src] of [[gl.VERTEX_SHADER, FULLSCREEN], [gl.FRAGMENT_SHADER, frag]] as const) {
          const sh = gl.createShader(type)!
          gl.shaderSource(sh, src); gl.compileShader(sh); gl.attachShader(p, sh)
        }
        gl.bindAttribLocation(p, 0, 'pos')
        gl.linkProgram(p)
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'bloom')
        return p
      }
      const blur = prog(blurShader())
      // Added as light: alpha 0, under the one blend
      const add = prog(`#version 300 es
precision mediump float;
uniform sampler2D src;
uniform float k;
in vec2 uv;
out vec4 color;
void main() { color = vec4(texture(src, uv).rgb * k, 0.0); }`)
      this.bloomProgs = { blur, add, dir: gl.getUniformLocation(blur, 'dir'), k: gl.getUniformLocation(add, 'k') }
      gl.useProgram(blur); gl.uniform1i(gl.getUniformLocation(blur, 'src'), 0)
      gl.useProgram(add); gl.uniform1i(gl.getUniformLocation(add, 'src'), 0)
      this.fullscreen = gl.createVertexArray()
      gl.bindVertexArray(this.fullscreen)
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    }
    const sizes = [[W >> 2, H >> 2], [W >> 2, H >> 2]]
    if (this.bloomTargets[0]?.w !== sizes[0][0] || this.bloomTargets[0]?.h !== sizes[0][1]) {
      for (const t of this.bloomTargets) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb) }
      this.bloomTargets = sizes.map(([w, h]) => {
        const tex = gl.createTexture()!
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, Math.max(1, w), Math.max(1, h))
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        const fb = gl.createFramebuffer()!
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
        return { tex, fb, w: Math.max(1, w), h: Math.max(1, h) }
      })
    }
    const [q1, q2] = this.bloomTargets
    const p = this.bloomProgs!
    // Setting up bound other things: the scene's own, again
    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
    // The scene again, at a quarter of the size: its geometry is already up, and a sixteenth of the
    // pixels costs far less than reading the whole frame back to shrink it
    gl.bindFramebuffer(gl.FRAMEBUFFER, q1.fb)
    gl.viewport(0, 0, q1.w, q1.h)
    gl.uniform1f(this.uDpr, this.dpr / 4)
    this.drawScene(gl, this.dpr / 4)
    gl.uniform1f(this.uDpr, this.dpr)
    // Blurred across, then down
    gl.disable(gl.BLEND)
    gl.bindVertexArray(this.fullscreen)
    gl.useProgram(p.blur)
    gl.activeTexture(gl.TEXTURE0)
    gl.viewport(0, 0, q1.w, q1.h)
    gl.bindFramebuffer(gl.FRAMEBUFFER, q2.fb)
    gl.bindTexture(gl.TEXTURE_2D, q1.tex)
    gl.uniform2f(p.dir, 1 / q1.w, 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindFramebuffer(gl.FRAMEBUFFER, q1.fb)
    gl.bindTexture(gl.TEXTURE_2D, q2.tex)
    gl.uniform2f(p.dir, 0, 1 / q1.h)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    // Back to the frame, for the scene
    gl.enable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, W, H)
    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
  }

  /** The bloom's light, added over the frame */
  private bloomAdd(gl: WebGL2RenderingContext, strength: number) {
    const p = this.bloomProgs!, q1 = this.bloomTargets[0]
    gl.bindVertexArray(this.fullscreen)
    gl.useProgram(p.add)
    gl.uniform1f(p.k, strength)
    gl.bindTexture(gl.TEXTURE_2D, q1.tex)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindVertexArray(this.vao)
  }

  // ── The stream ────────────────────────────────────────────────────────────────

  private reserve(nv: number, ni: number) {
    if ((this.nv + nv) * STRIDE > this.verts.length) {
      const next = new Float32Array(Math.max(this.verts.length * 2, (this.nv + nv) * STRIDE))
      next.set(this.verts); this.verts = next
    }
    if (this.ni + ni > this.idx.length) {
      const next = new Uint32Array(Math.max(this.idx.length * 2, this.ni + ni))
      next.set(this.idx); this.idx = next
    }
  }

  /** A vertex; returns its index. Color premultiplied, and alpha 0 when the light adds */
  private v(x: number, y: number, r: number, g: number, b: number, a: number, add: boolean, s0: number, s1: number, s2: number, mode: number): number {
    const o = this.nv * STRIDE, f = this.verts
    f[o] = x; f[o + 1] = y
    f[o + 2] = r * a; f[o + 3] = g * a; f[o + 4] = b * a; f[o + 5] = add ? 0 : a
    f[o + 6] = s0; f[o + 7] = s1; f[o + 8] = s2; f[o + 9] = mode
    return this.nv++
  }

  private quad(a: number, b: number, c: number, d: number) {
    const i = this.idx, o = this.ni
    i[o] = a; i[o + 1] = b; i[o + 2] = c; i[o + 3] = a; i[o + 4] = c; i[o + 5] = d
    this.ni += 6
  }

  private tri(a: number, b: number, c: number) {
    const i = this.idx, o = this.ni
    i[o] = a; i[o + 1] = b; i[o + 2] = c
    this.ni += 3
  }

  /**
   * The view's backdrop over the whole canvas: CSS's `radial-gradient(ellipse at …)`, its center and
   * radii given in this canvas's pixels
   */
  backdrop(cx: number, cy: number, rx: number, ry: number) {
    // A layer of its own: it covers every pixel, and the triangles' larger shader would cost each
    this.backdropLayer.set(cx, cy, rx, ry)
    this.layer(this.backdropLayer)
  }

  // ── Shapes ────────────────────────────────────────────────────────────────────

  /**
   * A rounded rectangle filled as polygon() fills the path roundRect makes: its
   * corners six chords each, its edge's fringe a device pixel wide. Four quads, one a quarter, each
   * in its corner's units, and the shader finds the edge
   */
  roundRectFill(x: number, y: number, w: number, h: number, r: number, color: string, alpha: number) {
    const [cr, cg, cb, ca] = rgba(color)
    const a = ca * alpha
    if (a <= 0.001 || w <= 0 || h <= 0) return
    this.quarters(x, y, w, h, r, 1 / this.dpr, cr, cg, cb, a, RRFILL)
  }

  /**
   * Its outline, as stroke() strokes that closed path: `width` wide, mitred, and thinner than a device
   * pixel drawn a pixel wide and dimmed
   */
  roundRectStroke(x: number, y: number, w: number, h: number, r: number, width: number, color: string, alpha: number) {
    const [cr, cg, cb, ca] = rgba(color)
    let a = ca * alpha, hw = width / 2
    const min = 0.5 / this.dpr
    if (hw < min) { a *= hw / min; hw = min }
    if (a <= 0.001 || w <= 0 || h <= 0) return
    // The half width rides in the mode's fraction, as hw / (r + 1 + hw)
    this.quarters(x, y, w, h, r, hw + 1 / this.dpr, cr, cg, cb, a, RRSTROKE + 0.4 * (hw / (r + 1 + hw)))
  }

  private quarters(x: number, y: number, w: number, h: number, r: number, reach: number, cr: number, cg: number, cb: number, a: number, mode: number) {
    const cx = x + w / 2, cy = y + h / 2
    // The corner centers' offsets from the middle, and how far past the middle each quarter's corner reaches
    const ox = w / 2 - r, oy = h / 2 - r
    this.reserve(16, 24)
    for (let s = 0; s < 4; s++) {
      const sx = s & 1 ? 1 : -1, sy = s & 2 ? 1 : -1
      // Its corners: the middle, and out past the edge; q measured from the corner's center, mirrored
      const x0 = cx, x1 = cx + sx * (w / 2 + reach), y0 = cy, y1 = cy + sy * (h / 2 + reach)
      const q0x = -ox, q1x = r + reach, q0y = -oy, q1y = r + reach
      const i = this.v(x0, y0, cr, cg, cb, a, false, q0x, q0y, r, mode)
      this.v(x1, y0, cr, cg, cb, a, false, q1x, q0y, r, mode)
      this.v(x1, y1, cr, cg, cb, a, false, q1x, q1y, r, mode)
      this.v(x0, y1, cr, cg, cb, a, false, q0x, q1y, r, mode)
      this.quad(i, i + 1, i + 2, i + 3)
    }
  }

  /** A filled circle, antialiased. A circle smaller than a device pixel dims as its area does */
  disc(x: number, y: number, radius: number, color: string, alpha: number, add: boolean) {
    const [r, g, b, ca] = rgba(color)
    const min = 0.5 / this.dpr
    let a = ca * alpha
    if (radius < min) { a *= (radius / min) ** 2; radius = min }
    if (a <= 0.001) return
    const e = radius + 1 / this.dpr
    this.reserve(4, 6)
    const i = this.v(x - e, y - e, r, g, b, a, add, -e, -e, radius, DISC)
    this.v(x + e, y - e, r, g, b, a, add, e, -e, radius, DISC)
    this.v(x + e, y + e, r, g, b, a, add, e, e, radius, DISC)
    this.v(x - e, y + e, r, g, b, a, add, -e, e, radius, DISC)
    this.quad(i, i + 1, i + 2, i + 3)
  }

  /** A soft glow: `alpha` at its center, fading evenly to nothing at its radius */
  glow(x: number, y: number, radius: number, color: string, alpha: number, add: boolean) {
    const [r, g, b, ca] = rgba(color)
    const a = ca * alpha
    if (a <= 0.001 || radius <= 0) return
    this.reserve(4, 6)
    const i = this.v(x - radius, y - radius, r, g, b, a, add, -radius, -radius, radius, GLOW)
    this.v(x + radius, y - radius, r, g, b, a, add, radius, -radius, radius, GLOW)
    this.v(x + radius, y + radius, r, g, b, a, add, radius, radius, radius, GLOW)
    this.v(x - radius, y + radius, r, g, b, a, add, -radius, radius, radius, GLOW)
    this.quad(i, i + 1, i + 2, i + 3)
  }

  /**
   * A radial gradient from r0 to r1, as canvas draws one filled to r1: stops at offsets 0 to 1, and
   * inside r0 the first stop's color. Drawn by the shader on one quad: the stops' colors are a row of
   * the ramp texture, premultiplied, read by the distance from the center, as the bands of triangles
   * it replaces were colored (linear between stops, in premultiplied color). Stops that only differ in
   * strength (a glow breathing) share a row: the strongest is the quad's alpha
   */
  radial(cx: number, cy: number, r0: number, r1: number, stops: ReadonlyArray<readonly [number, string, number]>, add: boolean, segments = 72) {
    if (!(r1 > 0) || stops.length === 0) return
    let peak = 0
    for (const [, c, a] of stops) peak = Math.max(peak, rgba(c)[3] * a)
    if (peak <= 0.001) return
    // By color and relative strength: a color string written with this frame's alpha in it is the same row
    let key = ''
    for (const [o, c, a] of stops) {
      const [r, g, b, ca] = rgba(c)
      key += `${o}|${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)}|${Math.round((ca * a / peak) * 1e4)};`
    }
    let row = this.rampRows.get(key)
    if (row === undefined) {
      // The ramp is full this frame: as bands of triangles, as before
      if (this.rampNext >= RAMP_H) { this.radialMesh(cx, cy, r0, r1, stops, add, segments); return }
      row = this.rampNext++
      this.rampRows.set(key, row)
      this.rampPending.push({ row, data: rampRow(stops, peak) })
      if (benchProbe) this.newKeys.push(`ramp|${key}`)
    }
    const k = Math.min(0.999, Math.max(0, r0 / r1))
    // The stops end at the last one's offset, as the bands did: nothing drawn past it
    const last = Math.min(1, stops[stops.length - 1][0])
    const reach = r0 + (r1 - r0) * last
    if (!(reach > 0)) return
    // shape: the offset from the center in units of r1; z the row, and r0 / r1 in its fraction;
    // the outer edge, the last stop's offset, rides in the mode's fraction
    const z = row + k / 2, w = RADIAL + last * 0.4
    this.reserve(4, 6)
    const e = reach / r1
    const i = this.v(cx - reach, cy - reach, 1, 1, 1, peak, add, -e, -e, z, w)
    this.v(cx + reach, cy - reach, 1, 1, 1, peak, add, e, -e, z, w)
    this.v(cx + reach, cy + reach, 1, 1, 1, peak, add, e, e, z, w)
    this.v(cx - reach, cy + reach, 1, 1, 1, peak, add, -e, e, z, w)
    this.quad(i, i + 1, i + 2, i + 3)
  }

  /** A radial gradient as concentric bands of triangles, colored at their edges: when the ramp is full */
  private radialMesh(cx: number, cy: number, r0: number, r1: number, stops: ReadonlyArray<readonly [number, string, number]>, add: boolean, segments = 72) {
    const cols = stops.map(([, c, a]) => { const [r, g, b, ca] = rgba(c); return [r, g, b, ca * a] as const })
    const radii = stops.map(([o]) => r0 + (r1 - r0) * o)
    this.reserve((segments + 1) * (stops.length + 1), segments * 6 * stops.length)
    const ring = (rad: number, k: number) => {
      const [r, g, b, a] = cols[k]
      const first = this.nv
      for (let s = 0; s < segments; s++) {
        const t = (s / segments) * Math.PI * 2
        this.v(cx + Math.cos(t) * rad, cy + Math.sin(t) * rad, r, g, b, a, add, 0, 0, 0, FLAT)
      }
      return first
    }
    // The pad inside r0
    if (cols[0][3] > 0.001 && radii[0] > 0) {
      const [r, g, b, a] = cols[0]
      const c = this.v(cx, cy, r, g, b, a, add, 0, 0, 0, FLAT)
      const rim = ring(radii[0], 0)
      for (let s = 0; s < segments; s++) this.tri(c, rim + s, rim + (s + 1) % segments)
    }
    let inner = ring(radii[0], 0)
    for (let k = 1; k < stops.length; k++) {
      const outer = ring(radii[k], k)
      if (cols[k - 1][3] > 0.001 || cols[k][3] > 0.001) {
        for (let s = 0; s < segments; s++) {
          const n = (s + 1) % segments
          this.quad(inner + s, outer + s, outer + n, inner + n)
        }
      }
      inner = outer
    }
  }

  /** A filled polygon, flat x, y pairs, in one color */
  fill(points: ArrayLike<number>, color: string, alpha: number, add: boolean) {
    const [r, g, b, ca] = rgba(color)
    this.polygon(points, points.length / 2, r, g, b, ca * alpha, null, add)
  }

  /**
   * A filled polygon of any simple shape, n x, y pairs: in one color, or colored at each vertex
   * (`colors`, r, g, b, a for each, linear between them). Its edge antialiased by a fringe a device
   * pixel wide outside it, so a translucent fill isn't doubled along its edge
   */
  polygon(xy: ArrayLike<number>, n: number, r: number, g: number, b: number, a: number, colors: ArrayLike<number> | null, add: boolean, known?: ArrayLike<number>) {
    if (n < 3 || (!colors && a <= 0.001)) return
    let area = 0
    for (let i = 0, j = n - 1; i < n; j = i++) area += xy[2 * j] * xy[2 * i + 1] - xy[2 * i] * xy[2 * j + 1]
    if (Math.abs(area) < 1e-6) return
    // Its triangles, when the caller knows them (a strip), or found by clipping its ears
    const tris = known ?? triangulate(xy, n, area > 0)
    this.reserve(n * 3, tris.length + n * 6)
    const first = this.nv
    for (let k = 0; k < n; k++) {
      if (colors) this.v(xy[2 * k], xy[2 * k + 1], colors[4 * k], colors[4 * k + 1], colors[4 * k + 2], colors[4 * k + 3], add, 0, 0, 0, FLAT)
      else this.v(xy[2 * k], xy[2 * k + 1], r, g, b, a, add, 0, 0, 0, FLAT)
    }
    for (let k = 0; k < tris.length; k += 3) this.tri(first + tris[k], first + tris[k + 1], first + tris[k + 2])
    // The fringe: from each vertex outward along its corner's mean normal, fading to nothing
    const f = 1 / this.dpr, sign = area > 0 ? 1 : -1
    const outer = this.nv
    for (let k = 0; k < n; k++) {
      const p = (k + n - 1) % n, q = (k + 1) % n
      let ex0 = xy[2 * k] - xy[2 * p], ey0 = xy[2 * k + 1] - xy[2 * p + 1]
      let ex1 = xy[2 * q] - xy[2 * k], ey1 = xy[2 * q + 1] - xy[2 * k + 1]
      const l0 = len2(ex0, ey0) || 1, l1 = len2(ex1, ey1) || 1
      ex0 /= l0; ey0 /= l0; ex1 /= l1; ey1 /= l1
      let nx = (ey0 + ey1) * sign, ny = -(ex0 + ex1) * sign
      const nl = len2(nx, ny)
      if (nl < 1e-6) { nx = ey1 * sign; ny = -ex1 * sign } else { nx /= nl; ny /= nl }
      const miter = Math.min(2, 1 / Math.max(0.5, nx * ey1 * sign - ny * ex1 * sign))
      const cr = colors ? colors[4 * k] : r, cg = colors ? colors[4 * k + 1] : g, cb = colors ? colors[4 * k + 2] : b, cc = colors ? colors[4 * k + 3] : a
      this.v(xy[2 * k] + nx * f * miter, xy[2 * k + 1] + ny * f * miter, cr, cg, cb, cc, add, f, 0, 0, LINE)
    }
    // The inner edge of the fringe: the polygon's own vertices, again, as a line's middle
    const inner = this.nv
    for (let k = 0; k < n; k++) {
      const cr = colors ? colors[4 * k] : r, cg = colors ? colors[4 * k + 1] : g, cb = colors ? colors[4 * k + 2] : b, cc = colors ? colors[4 * k + 3] : a
      this.v(xy[2 * k], xy[2 * k + 1], cr, cg, cb, cc, add, 0, 0, 0, LINE)
    }
    for (let k = 0; k < n; k++) {
      const q = (k + 1) % n
      this.quad(inner + k, outer + k, outer + q, inner + q)
    }
  }

  // ── Strokes: gathered point by point, then built into one strip with mitred joins ──

  /** Starts a stroke */
  path() { this.px.length = this.py.length = this.pw.length = this.pc.length = 0 }

  /** A point of the stroke: its width there and its color (premultiplied as drawn) */
  to(x: number, y: number, width: number, color: string, alpha: number) {
    const [r, g, b, ca] = rgba(color)
    this.px.push(x); this.py.push(y); this.pw.push(width / 2)
    this.pc.push(r, g, b, ca * alpha)
  }

  /**
   * Builds the stroke: butt ends, mitred joins (as canvas's defaults), closed back to its start if
   * asked. A soft one fades from its middle to its edges: a shadow's blur, roughly
   */
  stroke(add: boolean, closed = false, soft = false) {
    const px = this.px, py = this.py, pw = this.pw, pc = this.pc
    let n = px.length
    if (n < 2) return
    if (closed) { px.push(px[0]); py.push(py[0]); pw.push(pw[0]); pc.push(pc[0], pc[1], pc[2], pc[3]); n++ }
    const min = 0.5 / this.dpr, fringe = 1 / this.dpr
    this.reserve(n * 2, (n - 1) * 6)
    let base = -1
    let dxPrev = 0, dyPrev = 0
    for (let k = 0; k < n; k++) {
      // The direction of the segments either side
      let dx0: number, dy0: number, dx1: number, dy1: number
      if (k < n - 1) {
        dx1 = px[k + 1] - px[k]; dy1 = py[k + 1] - py[k]
        const l = len2(dx1, dy1)
        if (l > 1e-6) { dx1 /= l; dy1 /= l } else { dx1 = dxPrev; dy1 = dyPrev }
      } else if (closed) {
        dx1 = px[1] - px[0]; dy1 = py[1] - py[0]
        const l = len2(dx1, dy1) || 1; dx1 /= l; dy1 /= l
      } else { dx1 = dxPrev; dy1 = dyPrev }
      if (k > 0) { dx0 = dxPrev; dy0 = dyPrev } else if (closed) {
        dx0 = px[n - 1] - px[n - 2]; dy0 = py[n - 1] - py[n - 2]
        const l = len2(dx0, dy0) || 1; dx0 /= l; dy0 /= l
      } else { dx0 = dx1; dy0 = dy1 }
      if (dx1 === 0 && dy1 === 0) { dx1 = dx0; dy1 = dy0 }
      if (dx0 === 0 && dy0 === 0) { dx0 = dx1; dy0 = dy1 }
      // The miter: along the mean normal, longer as the join turns, up to twice the width
      let nx = -(dy0 + dy1), ny = dx0 + dx1
      const nl = len2(nx, ny)
      if (nl < 1e-6) { nx = -dy1; ny = dx1 } else { nx /= nl; ny /= nl }
      const cos = nx * -dy1 + ny * dx1
      const miter = Math.min(2, 1 / Math.max(0.5, cos))
      let hw = pw[k], a = pc[4 * k + 3]
      // Thinner than a device pixel: drawn a pixel wide, dimmed by what it covers
      if (hw < min) { a *= hw / min; hw = min }
      const e = soft ? hw : hw + fringe
      const r = pc[4 * k], g = pc[4 * k + 1], b = pc[4 * k + 2]
      const mode = soft ? SOFT : LINE
      const i = this.v(px[k] + nx * e * miter, py[k] + ny * e * miter, r, g, b, a, add, e, hw, 0, mode)
      this.v(px[k] - nx * e * miter, py[k] - ny * e * miter, r, g, b, a, add, -e, hw, 0, mode)
      if (base >= 0) this.quad(base, i, i + 1, base + 1)
      base = i
      dxPrev = dx1; dyPrev = dy1
    }
  }

  /** One straight line, the commonest stroke */
  line(x0: number, y0: number, x1: number, y1: number, width: number, color: string, alpha: number, add: boolean) {
    this.path(); this.to(x0, y0, width, color, alpha); this.to(x1, y1, width, color, alpha); this.stroke(add)
  }

  // ── Pictures and text ─────────────────────────────────────────────────────────

  /**
   * A picture drawn once into the atlas, kept by its key: `draw` paints it with the 2D canvas into
   * a w×h box of its own units, at `res` device pixels a unit, its placing point at (ax, ay).
   * Undefined when the atlas is full for this frame
   */
  sprite(key: string, w: number, h: number, ax: number, ay: number, res: number, draw: (g: CanvasRenderingContext2D) => void): Sprite | undefined {
    const gl = this.gl
    if (!gl) return undefined
    const had = this.glyphs.get(key)
    if (had !== undefined) return had ?? undefined
    const dw = Math.max(1, Math.ceil(w * res)), dh = Math.max(1, Math.ceil(h * res))
    if (dw > ATLAS_W || dh > ATLAS_H / 4) { this.glyphs.set(key, null); return undefined }
    // Entries kept a few texels apart, so filtering never reaches into a neighbor
    if (this.shelfX + dw > ATLAS_W) { this.shelfX = 0; this.shelfY += this.shelfH + 4; this.shelfH = 0 }
    if (this.shelfY + dh > ATLAS_H) return undefined
    // Drawn into its place as the frame ends, with this frame's other new pictures (uploadAtlas)
    this.pending.push({ x: this.shelfX, y: this.shelfY, w: dw, h: dh, res, draw })
    if (benchProbe) this.newKeys.push(key)
    const sp: Sprite = {
      u0: this.shelfX / ATLAS_W, v0: this.shelfY / ATLAS_H, u1: (this.shelfX + dw) / ATLAS_W, v1: (this.shelfY + dh) / ATLAS_H,
      w: dw / res, h: dh / res, ax, ay,
    }
    this.glyphs.set(key, sp)
    this.shelfX += dw + 4
    this.shelfH = Math.max(this.shelfH, dh)
    return sp
  }

  /**
   * A sprite placed with its point at (x, y), `scale` of its units to a pixel: tinted by `color`
   * when it's coverage (text, drawn white), in its own colors otherwise
   */
  image(sp: Sprite, x: number, y: number, scale: number, alpha: number, tint?: string) {
    const [r, g, b, ca] = tint ? rgba(tint) : [1, 1, 1, 1] as const
    const a = ca * alpha
    if (a <= 0.001) return
    let x0 = x - sp.ax * scale, y0 = y - sp.ay * scale
    // Unzoomed: on whole device pixels, as crisp as the atlas drew it
    if (scale === 1) { x0 = Math.round(x0 * this.dpr) / this.dpr; y0 = Math.round(y0 * this.dpr) / this.dpr }
    const w = sp.w * scale, h = sp.h * scale
    const mode = tint ? TEXT : IMAGE
    this.reserve(4, 6)
    const i = this.v(x0, y0, r, g, b, a, false, sp.u0, sp.v0, 0, mode)
    this.v(x0 + w, y0, r, g, b, a, false, sp.u1, sp.v0, 0, mode)
    this.v(x0 + w, y0 + h, r, g, b, a, false, sp.u1, sp.v1, 0, mode)
    this.v(x0, y0 + h, r, g, b, a, false, sp.u0, sp.v1, 0, mode)
    this.quad(i, i + 1, i + 2, i + 3)
  }

  /** How wide text is, as canvas measures it */
  measure(str: string, font: string): TextMetrics {
    const g = this.scratchCtx
    g.font = font
    return g.measureText(str)
  }

  /**
   * Text as canvas's fillText draws it, at `scale` (the drawing's zoom): drawn once into the atlas,
   * white and tinted, or in its color when it casts a shadow
   */
  fillText(
    str: string, x: number, y: number, font: string, align: CanvasTextAlign, baseline: CanvasTextBaseline,
    color: string, alpha = 1, scale = 1, shadow?: { color: string; blur: number },
  ) {
    if (!str) return
    // Text without a shadow drawn before at this font, baseline and zoom step: found by nested
    // lookups, with no key to build and the font's size parsed once
    if (!shadow) {
      const f = this.fontEven(font), s = scale * f.ratio
      const q = s === this.lastS ? this.lastQ : (this.lastQ = quantize(this.lastS = s))
      const sp = this.textFront.get(font)?.get(baseline)?.get(q)?.get(str)
      if (sp) {
        const dx = align === 'center' ? -sp.advance / 2 : align === 'right' || align === 'end' ? -sp.advance : 0
        this.image(sp, x + dx * s, y, s, alpha, color)
        return
      }
    }
    const font0 = font
    // A size that changes smoothly (an icon breathing with its node): drawn at the nearest quarter
    // pixel and scaled the rest of the way, so it reuses a picture
    const px = /(\d*\.?\d+)px/.exec(font)
    if (px) {
      const size = parseFloat(px[1]), even = Math.max(0.25, Math.round(size * 4) / 4)
      if (even !== size) { font = font.replace(px[0], `${even}px`); scale *= size / even }
    }
    const q = quantize(scale)
    if (shadow) shadow = { color: shadow.color, blur: quantizeBlur(shadow.blur) }
    if (shadow && shadow.blur === 0) shadow = undefined
    const key = `t|${font}|${baseline}|${q}|${shadow ? `${shadow.color}|${shadow.blur}|${color}` : ''}|${str}`
    let sp = this.glyphs.get(key) ?? undefined
    if (!sp) {
      const g = this.scratchCtx
      g.font = font
      g.textBaseline = baseline
      g.textAlign = 'left'
      const m = g.measureText(str)
      // A shadow's blur is in the canvas's pixels, which the transform doesn't scale: the atlas's
      // pixels here, as near as its zoom step is to the drawing's
      const pad = 2 + (shadow ? (shadow.blur * 1.5) / (q * this.dpr) : 0)
      const left = Math.max(0, m.actualBoundingBoxLeft), asc = m.actualBoundingBoxAscent
      const w = left + Math.max(m.width, m.actualBoundingBoxRight) + pad * 2
      const h = asc + m.actualBoundingBoxDescent + pad * 2
      sp = this.sprite(key, w, h, pad + left, pad + asc, q * this.dpr, c => {
        c.font = font
        c.textBaseline = baseline
        c.textAlign = 'left'
        c.fillStyle = shadow ? color : '#fff'
        if (shadow) { c.shadowColor = shadow.color; c.shadowBlur = shadow.blur }
        c.fillText(str, pad + left, pad + asc)
      })
      if (!sp) return
      ;(sp as Sprite & { advance?: number }).advance = m.width
    }
    const advance = (sp as Sprite & { advance?: number }).advance ?? 0
    if (!shadow) {
      const byFont = this.textFront.get(font0) ?? new Map<CanvasTextBaseline, Map<number, Map<string, Sprite & { advance: number }>>>()
      this.textFront.set(font0, byFont)
      const byBase = byFont.get(baseline) ?? new Map<number, Map<string, Sprite & { advance: number }>>()
      byFont.set(baseline, byBase)
      const byQ = byBase.get(q) ?? new Map<string, Sprite & { advance: number }>()
      byBase.set(q, byQ)
      byQ.set(str, sp as Sprite & { advance: number })
    }
    const dx = align === 'center' ? -advance / 2 : align === 'right' || align === 'end' ? -advance : 0
    if (shadow) this.image(sp, x + dx * scale, y, scale, alpha * rgba(color)[3])
    else this.image(sp, x + dx * scale, y, scale, alpha, color)
  }

  /** The time horizon's labels: monospace, on an alphabetic baseline, unzoomed */
  text(str: string, x: number, y: number, size: number, bold: boolean, align: 'left' | 'center', color: string, alpha = 1) {
    this.fillText(str, x, y, `${bold ? 'bold ' : ''}${size}px monospace`, align, 'alphabetic', color, alpha)
  }
}

const strips = new Map<number, Uint16Array>()
/**
 * The triangles of a strip: a polygon of n points, its first half one side and its second half the
 * other walked back (a tapered beam's outline). Between the sides, a quad each step: the same cover as
 * clipping its ears, without the search, which was most of a beam's cost
 */
export function stripTriangles(n: number): Uint16Array {
  let t = strips.get(n)
  if (!t) {
    const m = n >> 1
    t = new Uint16Array((m - 1) * 6)
    for (let i = 0, o = 0; i < m - 1; i++, o += 6) {
      t[o] = i; t[o + 1] = i + 1; t[o + 2] = n - 2 - i
      t[o + 3] = i; t[o + 4] = n - 2 - i; t[o + 5] = n - 1 - i
    }
    strips.set(n, t)
  }
  return t
}

const fans = new Map<number, Uint16Array>()
/** A convex polygon's fan from its first corner: n - 2 triangles */
export function fanTriangles(n: number): Uint16Array {
  let t = fans.get(n)
  if (!t) {
    t = new Uint16Array((n - 2) * 3)
    for (let i = 1; i < n - 1; i++) { t[3 * i - 3] = 0; t[3 * i - 2] = i; t[3 * i - 1] = i + 1 }
    fans.set(n, t)
  }
  return t
}

/**
 * Triangles covering a simple polygon, by clipping its ears: a fan where it's convex, as most
 * are. Indices into its vertices, three a triangle
 */
function triangulate(xy: ArrayLike<number>, n: number, ccw: boolean): ArrayLike<number> {
  // Convex, as most are: the fan from the first corner, its indices made once for each size
  const s = ccw ? 1 : -1
  let convex = true
  for (let i = 0; i < n; i++) {
    const a = i, b = i + 1 < n ? i + 1 : i + 1 - n, c = i + 2 < n ? i + 2 : i + 2 - n
    const t = (xy[2 * b] - xy[2 * a]) * (xy[2 * c + 1] - xy[2 * a + 1]) - (xy[2 * b + 1] - xy[2 * a + 1]) * (xy[2 * c] - xy[2 * a])
    if (t * s < -1e-9) { convex = false; break }
  }
  if (convex) return fanTriangles(n)
  const out: number[] = []
  const cross = (a: number, b: number, c: number) =>
    (xy[2 * b] - xy[2 * a]) * (xy[2 * c + 1] - xy[2 * a + 1]) - (xy[2 * b + 1] - xy[2 * a + 1]) * (xy[2 * c] - xy[2 * a])
  const turn = (a: number, b: number, c: number) => (ccw ? cross(a, b, c) : -cross(a, b, c))
  const idx = Array.from({ length: n }, (_, i) => i)
  const inside = (p: number, a: number, b: number, c: number) =>
    turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0
  let guard = n * n
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false
    for (let i = 0; i < idx.length; i++) {
      const a = idx[(i + idx.length - 1) % idx.length], b = idx[i], c = idx[(i + 1) % idx.length]
      if (turn(a, b, c) <= 1e-9) continue
      let ear = true
      for (const p of idx) if (p !== a && p !== b && p !== c && inside(p, a, b, c)) { ear = false; break }
      if (!ear) continue
      out.push(a, b, c)
      idx.splice(i, 1)
      clipped = true
      break
    }
    // Not simple after all (it crosses itself): what's left as a fan
    if (!clipped) break
  }
  for (let i = 1; i < idx.length - 1; i++) out.push(idx[0], idx[i], idx[i + 1])
  return out
}
