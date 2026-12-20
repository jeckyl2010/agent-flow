import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rampRow, stripTriangles } from '../web/components/agent-visualizer/gl/painter'

/** The area of a polygon, flat x, y pairs, by the shoelace formula */
function area(xy: number[]): number {
  let a = 0
  for (let i = 0, n = xy.length / 2, j = n - 1; i < n; j = i++) a += xy[2 * j] * xy[2 * i + 1] - xy[2 * i] * xy[2 * j + 1]
  return Math.abs(a) / 2
}

/** A tapered beam's outline, as drawTaperedBezier makes it: a curve's left side forward, its right side back */
function beam(steps: number): number[] {
  const left: number[] = [], right: number[] = []
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const x = 300 * t, y = 120 * Math.sin(t * Math.PI) // bowed: not convex, as a curved beam isn't
    const w = (3 + (1 - 3) * t) / 2
    const dx = 300, dy = 120 * Math.PI * Math.cos(t * Math.PI), l = Math.hypot(dx, dy)
    left.push(x - (dy / l) * w, y + (dx / l) * w)
    right.push(x + (dy / l) * w, y - (dx / l) * w)
  }
  const out = [...left]
  for (let i = steps; i >= 0; i--) out.push(right[2 * i], right[2 * i + 1])
  return out
}

test('a strip\'s listed triangles cover exactly its outline', () => {
  for (const steps of [1, 4, 16]) {
    const xy = beam(steps), n = xy.length / 2
    const tris = stripTriangles(n)
    assert.equal(tris.length, (n / 2 - 1) * 6)
    let covered = 0
    for (let k = 0; k < tris.length; k += 3) {
      const [a, b, c] = [tris[k], tris[k + 1], tris[k + 2]]
      covered += Math.abs((xy[2 * b] - xy[2 * a]) * (xy[2 * c + 1] - xy[2 * a + 1]) - (xy[2 * b + 1] - xy[2 * a + 1]) * (xy[2 * c] - xy[2 * a])) / 2
      for (const v of [a, b, c]) assert.ok(v >= 0 && v < n)
    }
    assert.ok(Math.abs(covered - area(xy)) < 1e-6 * area(xy), `${steps} steps: ${covered} vs ${area(xy)}`)
  }
})

test('a strip\'s triangles are kept for its size', () => {
  assert.equal(stripTriangles(34), stripTriangles(34))
})

test('a radial gradient\'s ramp is its stops, premultiplied, linear between them', () => {
  // A glow: color at 0.6 strength in the middle, fading to nothing; the strongest stop is the quad's
  const row = rampRow([[0, '#ff8000', 0.6], [0.5, '#ff8000', 0.3], [1, '#ff8000', 0]], 0.6)
  const at = (i: number) => Array.from(row.subarray(i * 4, i * 4 + 4))
  const near = (a: number[], b: number[]) => a.every((v, k) => Math.abs(v - b[k]) < 1e-6)
  assert.ok(near(at(0), [1, 128 / 255, 0, 1]))
  assert.ok(near(at(255), [0, 0, 0, 0]))
  // A quarter of the way: between the first two stops, a quarter... half way from full strength to half
  const i = Math.round(0.25 * 255), t = i / 255, u = t / 0.5, al = 1 + (0.5 - 1) * u
  assert.ok(near(at(i), [al, (128 / 255) * al, 0, al]), `${at(i)}`)
})

test('a ramp\'s colors interpolate in premultiplied color, as the bands of triangles did', () => {
  // Opaque red to transparent blue: halfway is half red, no blue (premultiplied), half alpha
  const row = rampRow([[0, '#ff0000', 1], [1, 'rgba(0, 0, 255, 0)', 1]], 1)
  const i = 128, t = i / 255
  assert.ok(Math.abs(row[i * 4] - (1 - t)) < 1e-6)
  assert.ok(Math.abs(row[i * 4 + 2]) < 1e-9)
  assert.ok(Math.abs(row[i * 4 + 3] - (1 - t)) < 1e-6)
})
