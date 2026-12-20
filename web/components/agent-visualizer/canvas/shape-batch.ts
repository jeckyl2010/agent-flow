import { rgba } from '../gl/painter'
import type { Shapes } from '../gl/context2d'

/**
 * Small shapes gathered for the GPU's shape layer (gl/layers.ts ShapeLayer), in the order they're
 * added, with no Canvas2D call each: sixteen numbers a shape. flush() draws what's gathered; call it
 * before drawing anything else, so the order stays the one the shapes were added in.
 *
 * Alphas here are what the color string and globalAlpha together gave, colors are plain CSS colors.
 */
export class ShapeBatch {
  private data = new Float64Array(16 * 64)
  private n = 0
  private ctx: CanvasRenderingContext2D | null = null
  private gpu: Shapes | null = null

  /** Starts gathering for ctx: false when it can't take shapes (the 2D canvas) */
  begin(ctx: CanvasRenderingContext2D): boolean {
    const g = ctx as unknown as Partial<Shapes>
    this.ctx = ctx
    // Asked with nothing to draw: whether it can now (a plain pan and zoom, no clip or alpha)
    this.gpu = g.shapesLayer && g.shapesLayer(this.data, 0) ? (g as Shapes) : null
    this.n = 0
    return this.gpu !== null
  }

  private slot(): number {
    if (this.data.length < (this.n + 1) * 16) { const next = new Float64Array(this.data.length * 2); next.set(this.data); this.data = next }
    const o = this.n++ * 16
    this.data.fill(0, o, o + 16)
    return o
  }

  private color(o: number, color: string, alpha: number) {
    const [r, g, b, a] = rgba(color)
    this.data[o + 4] = r; this.data[o + 5] = g; this.data[o + 6] = b; this.data[o + 7] = a * alpha
  }

  /** A filled circle */
  disc(x: number, y: number, r: number, color: string, alpha = 1) {
    const o = this.slot(), d = this.data
    d[o] = x; d[o + 1] = y; d[o + 2] = r; d[o + 8] = 0
    this.color(o, color, alpha)
  }

  /** A radial glow from r0 to r1: stops' alphas at 0, mid and 1 (mid 1: two stops, a0 to a1) */
  radial(x: number, y: number, r0: number, r1: number, color: string, a0: number, a1: number, a2: number, mid: number, alpha = 1) {
    const o = this.slot(), d = this.data
    d[o] = x; d[o + 1] = y; d[o + 2] = r0; d[o + 3] = r1
    d[o + 8] = 1; d[o + 9] = a0; d[o + 10] = a1; d[o + 11] = a2; d[o + 12] = mid
    this.color(o, color, alpha)
  }

  /** A hexagon's outline, pointed at the top (drawHexagon's) */
  hexRing(x: number, y: number, R: number, width: number, color: string, alpha = 1) {
    const o = this.slot(), d = this.data
    d[o] = x; d[o + 1] = y; d[o + 2] = R; d[o + 3] = width; d[o + 8] = 2
    this.color(o, color, alpha)
  }

  /** An arc's stroke from start, clockwise, sweep round; dashed on/off when on isn't 0 */
  arc(x: number, y: number, R: number, width: number, start: number, sweep: number, color: string, alpha = 1, on = 0, off = 0) {
    const o = this.slot(), d = this.data
    const tau = Math.PI * 2
    d[o] = x; d[o + 1] = y; d[o + 2] = R; d[o + 3] = width
    d[o + 8] = 3; d[o + 9] = ((start % tau) + tau) % tau; d[o + 10] = sweep; d[o + 12] = on; d[o + 13] = off
    this.color(o, color, alpha)
  }

  /** Draws what's gathered, as one layer, here in the frame's order */
  flush() {
    if (this.n > 0 && this.gpu) this.gpu.shapesLayer(this.data, this.n)
    this.n = 0
  }
}

/** An alpha as alphaHex writes it into a color string, in 255ths */
export const alpha255 = (a: number) => Math.floor(a * 255) / 255
