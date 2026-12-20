#!/usr/bin/env node
/**
 * Render benchmark: plays a scenario in Chrome and measures what the canvas costs.
 *
 *   node scripts/bench/render-bench.mjs [--url http://localhost:4173] [--seconds 20] [--headed]
 *
 * For each scenario it reports, over the measured window (after a warm-up):
 *   - CPU: the renderer's and the GPU process's CPU time, as % of one core (SystemInfo.getProcessInfo)
 *   - Work: their instructions and cycles retired and energy (rusage.c): CPU time grows when macOS
 *     slows a core down or moves a thread to an efficiency core, these don't
 *   - main-thread script and task time (Performance.getMetrics)
 *   - frames drawn and the draw time of a frame (window.__afBench, set by the canvas under ?bench)
 *   - memory: JS heap used, and the resident size of the renderer and GPU processes (ps)
 * Nothing leaves the machine: Chrome runs with a throwaway profile against a local server.
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const BASE = opt('--url', 'http://localhost:4173')
/** --keys: list the atlas pictures drawn most often */
const KEYS = args.includes('--keys')
const SECONDS = Number(opt('--seconds', '20'))
const WARMUP = Number(opt('--warmup', '6'))
const HEADED = args.includes('--headed')
const ONLY = opt('--only', '')
/** --extra: appended to every scenario's query (e.g. '&main=gpu') */
const EXTRA = opt('--extra', '')
/** --profile: also sample the page's main thread and print the functions with the most self time */
const PROFILE = args.includes('--profile')
const CHROME = opt('--chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
const SCENARIOS = [
  { name: 'demo', query: '?bench' },
  // Chrome itself: an empty page, to tell the app's memory and CPU from the browser's
  { name: 'blank', query: '', url: 'data:text/html,<body style="background:#000">' },
  // The least any page drawing like this can cost: a WebGL canvas the view's size, cleared 60 times a second
  { name: 'floor', query: '', url: 'data:text/html,' + encodeURIComponent("<body style=\"margin:0;background:#000\"><canvas id=c style=\"width:100vw;height:100vh;display:block\"></canvas><script>\nconst c=document.getElementById('c');c.width=innerWidth*devicePixelRatio;c.height=innerHeight*devicePixelRatio;\nconst gl=c.getContext('webgl2',{alpha:false,antialias:false});let last=0;\nfunction f(t){requestAnimationFrame(f);if(t-last<1000/60-1)return;last=t;gl.clearColor(0.02,0.02,0.06,1);gl.clear(gl.COLOR_BUFFER_BIT);}requestAnimationFrame(f);\n</script>") },
  { name: 'heavy', query: '?bench&stress=heavy' },
  { name: 'extreme', query: '?bench&stress=extreme' },
  // Heavy without the probe: what the page costs with no measuring code in it (no frame times)
  { name: 'heavy-plain', query: '?stress=heavy' },
  // The demo once it has played out: the view at rest
  { name: 'idle', query: '?bench', warmup: 95 },
].filter(s => !ONLY || ONLY.split(',').includes(s.name))

const profile = mkdtempSync(join(tmpdir(), 'af-bench-'))
const port = 9300 + Math.floor(Math.random() * 500)
const chrome = spawn(CHROME, [
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--disable-default-apps',
  '--window-size=1600,1000', '--force-device-scale-factor=2',
  '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
  ...(HEADED ? [] : ['--headless=new']),
  'about:blank',
], { stdio: 'ignore' })

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function json(path) {
  for (let i = 0; i < 100; i++) {
    try { return await (await fetch(`http://127.0.0.1:${port}${path}`)).json() } catch { await sleep(100) }
  }
  throw new Error('Chrome did not answer')
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let id = 0
  const pending = new Map()
  ws.onmessage = m => {
    const msg = JSON.parse(m.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
  }
  const ready = new Promise(r => { ws.onopen = r })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id
    pending.set(n, { resolve, reject })
    ws.send(JSON.stringify({ id: n, method, params }))
  })
  return { ready, send, close: () => ws.close() }
}

// GPU time per process (macOS): each Metal client in the I/O registry keeps the GPU time its work took
// (AppUsage's accumulatedGPUTime, ns), by the process that opened it. Readable without root
const gpuNs = pid => {
  try {
    const out = execFileSync('ioreg', ['-l', '-w0', '-r', '-c', 'AGXDeviceUserClient'], { maxBuffer: 64 << 20 }).toString()
    let total = 0
    for (const block of out.split(/\+-o /)) {
      if (!new RegExp(`"IOUserClientCreator" = "pid ${pid},`).test(block)) continue
      for (const m of block.matchAll(/"accumulatedGPUTime"=(\d+)/g)) total += Number(m[1])
    }
    return total
  } catch { return NaN }
}

const rssKb = pid => { try { return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) } catch { return 0 } }

async function main() {
  const version = await json('/json/version')
  const browser = connect(version.webSocketDebuggerUrl)
  await browser.ready
  const results = []
  for (const sc of SCENARIOS) {
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
    const targets = await json('/json/list')
    const pageWs = connect(targets.find(t => t.id === targetId).webSocketDebuggerUrl)
    const page = pageWs
    await page.ready
    await page.send('Performance.enable')
    await page.send('Runtime.enable')
    await page.send('Page.enable')
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 2, mobile: false })
    await page.send('Page.navigate', { url: sc.url ?? BASE + '/' + sc.query + EXTRA })
    await sleep((sc.warmup ?? WARMUP) * 1000)
    const evalJs = async expr => (await page.send('Runtime.evaluate', { expression: expr, returnByValue: true })).result.value
    const glInfo = await evalJs(`(() => { const c = document.createElement('canvas').getContext('webgl2'); if (!c) return 'none'; const e = c.getExtension('WEBGL_debug_renderer_info'); return e ? c.getParameter(e.UNMASKED_RENDERER_WEBGL) : c.getParameter(c.RENDERER) })()`)

    const procs0 = (await browser.send('SystemInfo.getProcessInfo')).processInfo
    const work0 = work(procs0.map(p => p.id))
    const m0 = Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]))
    await evalJs('window.__afBench && window.__afBench.reset()')
    const gpuPid = procs0.find(p => p.type === 'GPU')?.id
    const gpu0 = gpuPid ? gpuNs(gpuPid) : NaN
    if (PROFILE) { await page.send('Profiler.enable'); await page.send('Profiler.setSamplingInterval', { interval: 200 }); await page.send('Profiler.start') }
    const t0 = Date.now()
    // Sample each process's resident memory through the window
    const samples = new Map()
    while (Date.now() - t0 < SECONDS * 1000) {
      await sleep(1000)
      for (const p of procs0) if (p.type === 'renderer' || p.type === 'GPU') samples.set(p.id, [...(samples.get(p.id) ?? []), rssKb(p.id)])
    }
    const wall = (Date.now() - t0) / 1000
    const procs1 = (await browser.send('SystemInfo.getProcessInfo')).processInfo
    const work1 = work(procs0.map(p => p.id))
    const gpu1 = gpuPid ? gpuNs(gpuPid) : NaN
    const m1 = Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]))
    const frames = await evalJs('window.__afBench ? window.__afBench.read() : null')
    let hot, inclusive
    if (PROFILE) {
      const { profile } = await page.send('Profiler.stop')
      const self = new Map()
      const dt = profile.timeDeltas
      const byId = new Map(profile.nodes.map(n => [n.id, n]))
      for (let i = 0; i < profile.samples.length; i++) {
        const n = byId.get(profile.samples[i])
        const f = n.callFrame
        const key = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`
        self.set(key, (self.get(key) ?? 0) + (dt[i] ?? 0))
      }
      const total = [...self.values()].reduce((a, b) => a + b, 0)
      hot = [...self].toSorted((a, b) => b[1] - a[1]).slice(0, 30).map(([k, us]) => `${(us / total * 100).toFixed(1).padStart(5)}%  ${k}`)
      // Inclusive time of the draw functions: each sample counted once for every distinct draw* above it
      const parent = new Map()
      for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
      const incl = new Map()
      for (let i = 0; i < profile.samples.length; i++) {
        const seen = new Set()
        for (let id = profile.samples[i]; id !== undefined; id = parent.get(id)) {
          const name = byId.get(id).callFrame.functionName
          if (INCL.test(name) && !seen.has(name)) { seen.add(name); incl.set(name, (incl.get(name) ?? 0) + (dt[i] ?? 0)) }
        }
      }
      // AF_CALLERS=name: that function's time by the nearest draw* function above it
      if (process.env.AF_CALLERS) {
        const by = new Map()
        for (let i = 0; i < profile.samples.length; i++) {
          let hit = false, who = '(none)'
          for (let id = profile.samples[i]; id !== undefined; id = parent.get(id)) {
            const name = byId.get(id).callFrame.functionName
            if (!hit && name === process.env.AF_CALLERS) hit = true
            else if (hit && /^draw/.test(name)) { who = name; break }
          }
          if (hit) by.set(who, (by.get(who) ?? 0) + (dt[i] ?? 0))
        }
        incl.set('— callers of ' + process.env.AF_CALLERS + ' —', 0)
        for (const [k, us] of by) incl.set('  ' + k, us)
      }
      inclusive = [...incl].toSorted((a, b) => b[1] - a[1]).slice(0, 30).map(([k, us]) => `${(us / wall / 1000).toFixed(2).padStart(6)} ms/s  ${k}`)
    }
    // The page's renderer is the busiest one; the GPU process is the only one of its kind
    const delta = p => (procs1.find(q => q.id === p.id)?.cpuTime ?? p.cpuTime) - p.cpuTime
    const pageProc = procs0.filter(p => p.type === 'renderer').toSorted((a, b) => delta(b) - delta(a))[0]
    const gpu = procs0.find(p => p.type === 'GPU')
    const pct = p => (p ? delta(p) / wall * 100 : 0)
    const avgMB = p => { const s = p ? samples.get(p.id) ?? [] : []; return s.length ? Math.round(s.reduce((a, b) => a + b, 0) / s.length / 1024) : 0 }
    results.push({
      scenario: sc.name,
      gl: glInfo,
      cpuRendererPct: +pct(pageProc).toFixed(1),
      cpuGpuPct: +pct(gpu).toFixed(1),
      // Time the GPU itself spent on this Chrome's work, ms per second of wall time
      gpuMsPerSec: +((gpu1 - gpu0) / 1e6 / wall).toFixed(2),
      scriptMsPerSec: +(((m1.ScriptDuration - m0.ScriptDuration) * 1000) / wall).toFixed(1),
      taskMsPerSec: +(((m1.TaskDuration - m0.TaskDuration) * 1000) / wall).toFixed(1),
      heapMB: +(m1.JSHeapUsedSize / 1048576).toFixed(1),
      rssRendererMB: avgMB(pageProc),
      rssGpuMB: avgMB(gpu),
      // Work that doesn't depend on clock speed or core type: instructions and cycles retired (millions
      // a second), energy (milliwatts), for the page's renderer and the GPU process
      ...workRates(work0, work1, wall, pageProc?.id, gpu?.id),
      ...(frames ? (KEYS ? frames : { ...frames, spriteKeys: undefined }) : {}),
      ...(hot ? { hot, inclusive } : {}),
    })
    pageWs.close()
    await browser.send('Target.closeTarget', { targetId })
  }
  console.log(JSON.stringify(results, null, 2))
  browser.close()
}

/** Which functions --profile adds up inclusively: AF_INCL, a regular expression, or the draw functions */
const INCL = new RegExp(process.env.AF_INCL || '^(draw|update|animate|detect|end$|begin$|uploadAtlas|bloom)')

/** The kernel's per-process accounting (rusage.c, built once next to the profile): pid → counters */
let rusageBin
function work(pids) {
  try {
    if (!rusageBin) {
      rusageBin = join(tmpdir(), 'af-bench-rusage')
      execFileSync('cc', ['-O2', '-o', rusageBin, new URL('./rusage.c', import.meta.url).pathname])
    }
    const out = execFileSync(rusageBin, pids.map(String)).toString()
    return new Map(out.trim().split('\n').map(l => l.split(' ')).filter(f => f.length === 6).map(([pid, u, s, ins, cyc, nj]) => [Number(pid), { cpu: Number(u) + Number(s), ins: Number(ins), cyc: Number(cyc), nj: Number(nj) }]))
  } catch { return new Map() }
}
function workRates(w0, w1, wall, rendererPid, gpuPid) {
  const rate = (pid, k, scale) => { const a = w0.get(pid), b = w1.get(pid); return a && b ? +((b[k] - a[k]) / wall / scale).toFixed(1) : null }
  return {
    insRendererM: rate(rendererPid, 'ins', 1e6), insGpuM: rate(gpuPid, 'ins', 1e6),
    cycRendererM: rate(rendererPid, 'cyc', 1e6), cycGpuM: rate(gpuPid, 'cyc', 1e6),
    mWRenderer: rate(rendererPid, 'nj', 1e6), mWGpu: rate(gpuPid, 'nj', 1e6),
  }
}

main().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => {
  chrome.kill()
  setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500)
})
