/**
 * What the render benchmark (scripts/bench/render-bench.mjs) reads from the page: each frame's draw
 * time, under `?bench` only. Absent otherwise, so the draw loop pays one check for it.
 */
export interface BenchProbe {
  record(drawMs: number, onGpu: boolean): void
  /** The painter's frame: vertices, indices, and the pictures drawn into the atlas */
  geometry(vertices: number, indices: number, newSprites: string[]): void
  reset(): void
  read(): {
    frames: number; gpuFrames: number; drawMsAvg: number; drawMsP50: number; drawMsP95: number; drawMsMax: number
    verticesAvg: number; indicesAvg: number; spritesPerFrame: number; spriteKeys: string[]
  }
}

function createProbe(): BenchProbe {
  let times: number[] = []
  let gpuFrames = 0
  let geo = { frames: 0, v: 0, i: 0, sprites: 0 }
  let keys = new Map<string, number>()
  return {
    record(ms, onGpu) { times.push(ms); if (onGpu) gpuFrames++ },
    geometry(v, i, sprites) {
      geo.frames++; geo.v += v; geo.i += i; geo.sprites += sprites.length
      for (const k of sprites) { const s = k.replace(/\d+(\.\d+)?/g, '#'); keys.set(s, (keys.get(s) ?? 0) + 1) }
    },
    reset() { times = []; gpuFrames = 0; geo = { frames: 0, v: 0, i: 0, sprites: 0 }; keys = new Map() },
    read() {
      const sorted = times.toSorted((a, b) => a - b)
      const at = (q: number) => +(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0).toFixed(3)
      const sum = times.reduce((a, b) => a + b, 0)
      return {
        frames: times.length, gpuFrames,
        drawMsAvg: +(times.length ? sum / times.length : 0).toFixed(3),
        drawMsP50: at(0.5), drawMsP95: at(0.95), drawMsMax: at(1),
        verticesAvg: Math.round(geo.v / (geo.frames || 1)), indicesAvg: Math.round(geo.i / (geo.frames || 1)),
        spritesPerFrame: +(geo.sprites / (geo.frames || 1)).toFixed(2),
        spriteKeys: [...keys].toSorted((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${n} ${k.slice(0, 90)}`),
      }
    },
  }
}

export const benchProbe: BenchProbe | undefined =
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('bench') ? createProbe() : undefined

if (benchProbe) (window as unknown as { __afBench: BenchProbe }).__afBench = benchProbe
