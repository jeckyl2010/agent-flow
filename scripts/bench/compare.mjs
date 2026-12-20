#!/usr/bin/env node
/**
 * Two builds compared fairly on a busy machine: short runs of each, alternating, several rounds, and
 * the median of each measure. Contention from other work then falls on both alike.
 *
 *   node scripts/bench/compare.mjs --a http://localhost:4174 --b http://localhost:4173 [--only heavy,demo] [--rounds 3] [--seconds 8]
 *     [--extra-a '&x=1'] [--extra-b '&x=2']   appended to each side's scenario query (the same build two ways)
 */
import { execFileSync } from 'node:child_process'

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const A = opt('--a'), B = opt('--b')
const ONLY = opt('--only', 'demo,heavy')
const ROUNDS = Number(opt('--rounds', '3'))
const SECONDS = opt('--seconds', '8')
const EXTRA = { a: opt('--extra-a', ''), b: opt('--extra-b', '') }
const bench = new URL('./render-bench.mjs', import.meta.url).pathname
const KEYS = ['cpuRendererPct', 'cpuGpuPct', 'insRendererM', 'insGpuM', 'cycRendererM', 'cycGpuM', 'mWRenderer', 'mWGpu', 'gpuMsPerSec', 'scriptMsPerSec', 'drawMsAvg', 'drawMsP95', 'heapMB', 'rssRendererMB', 'rssGpuMB', 'verticesAvg', 'frames']

const runs = { a: [], b: [] }
for (let r = 0; r < ROUNDS; r++) {
  for (const [tag, url] of r % 2 ? [['b', B], ['a', A]] : [['a', A], ['b', B]]) {
    const out = execFileSync('node', [bench, '--url', url, '--only', ONLY, '--seconds', SECONDS, '--warmup', '5', ...(EXTRA[tag] ? ['--extra', EXTRA[tag]] : []), ...(args.includes('--headed') ? ['--headed'] : [])], { maxBuffer: 16 << 20 }).toString()
    runs[tag].push(JSON.parse(out))
  }
}
const median = xs => { const s = xs.filter(Number.isFinite).toSorted((p, q) => p - q); return s.length ? s[Math.floor(s.length / 2)] : null }
const result = {}
for (const scenario of ONLY.split(',')) {
  result[scenario] = {}
  for (const k of KEYS) {
    const pick = tag => median(runs[tag].map(rows => rows.find(x => x.scenario === scenario)?.[k]))
    const a = pick('a'), b = pick('b')
    result[scenario][k] = { a, b, ratio: a && b ? +(a / b).toFixed(2) : null }
  }
}
console.log(JSON.stringify(result, null, 2))
