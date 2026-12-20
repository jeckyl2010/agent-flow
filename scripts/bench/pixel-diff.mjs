#!/usr/bin/env node
/**
 * Pixel comparison of two builds: each plays the same scenario with Math.random seeded and the
 * clock virtual, so both draw the same frames; screenshots at the same instants are compared.
 *
 *   node scripts/bench/pixel-diff.mjs --a http://localhost:4174 --b http://localhost:4173 [--query '?stress=heavy'] [--at 3000,6000,12000]
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const A = opt('--a'), B = opt('--b')
const QUERY = opt('--query', '')
const AT = opt('--at', '2500,5000,9000,15000').split(',').map(Number)
const OUT = opt('--out', '')
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const profile = mkdtempSync(join(tmpdir(), 'af-diff-'))
const port = 9800 + Math.floor(Math.random() * 100)
const chrome = spawn(CHROME, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--headless=new', '--no-first-run',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', 'about:blank'], { stdio: 'ignore' })
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function json(path) {
  for (let i = 0; i < 100; i++) { try { return await (await fetch('http://127.0.0.1:' + port + path)).json() } catch { await sleep(100) } }
  throw new Error('no chrome')
}
function connect(url) {
  const ws = new WebSocket(url); let id = 0; const pending = new Map(); const listeners = []
  ws.onmessage = m => { const msg = JSON.parse(m.data); if (msg.id) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result) } else listeners.forEach(l => l(msg)) }
  return { ready: new Promise(r => { ws.onopen = r }), on: l => listeners.push(l),
    send: (method, params = {}) => new Promise((resolve, reject) => { const n = ++id; pending.set(n, { resolve, reject }); ws.send(JSON.stringify({ id: n, method, params })) }), close: () => ws.close() }
}
// A seeded Math.random, and a clock, frames and timers that move only when the harness steps them:
// both builds see the same time at every frame
const SEED = `(() => {
  let s = 0x2545F491
  Math.random = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) % 1e9) / 1e9 }
  let now = 0, seq = 0
  const frames = new Map(), timers = new Map()
  const perfNow = () => now
  performance.now = perfNow
  const D = Date
  Date.now = () => 1.75e12 + now
  window.requestAnimationFrame = cb => { const id = ++seq; frames.set(id, cb); return id }
  window.cancelAnimationFrame = id => { frames.delete(id) }
  window.setTimeout = (cb, ms = 0, ...a) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, +ms || 0), cb: () => typeof cb === 'function' && cb(...a), every: 0 }); return id }
  window.setInterval = (cb, ms = 0, ...a) => { const id = ++seq; const every = Math.max(1, +ms || 1); timers.set(id, { at: now + every, cb: () => cb(...a), every }); return id }
  window.clearTimeout = window.clearInterval = id => { timers.delete(id) }
  // Only the timers due as the step starts, in order: one a timer sets for now runs next step, so a
  // timer that keeps setting itself for 0 ms can't hold the step forever
  const runTimers = () => {
    const due = [...timers].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])
    for (const [id, t] of due) {
      if (!timers.has(id)) continue
      if (t.every) t.at += t.every; else timers.delete(id)
      try { t.cb() } catch (e) { console.error(e) }
    }
  }
  // CSS animations run on the real clock: still, in both builds (the canvas is what's compared)
  document.addEventListener('DOMContentLoaded', () => {
    const st = document.createElement('style')
    st.textContent = '*,*::before,*::after{animation-play-state:paused!important;animation-delay:0s!important;transition:none!important}'
    document.head.appendChild(st)
  })
  window.__step = (n, dt) => {
    for (let i = 0; i < n; i++) {
      now += dt
      runTimers()
      const due = [...frames]; frames.clear()
      for (const [, cb] of due) cb(now)
    }
    return now
  }
})()`

async function shots(browser, base) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const page = connect((await json('/json/list')).find(t => t.id === targetId).webSocketDebuggerUrl)
  await page.ready
  await page.send('Page.enable')
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 2, mobile: false })
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: SEED })
  const log = (...m) => process.env.DIFF_DEBUG && console.error(base, ...m)
  log('navigate')
  await page.send('Page.navigate', { url: base + '/' + QUERY })
  await sleep(2500)
  log('loaded', JSON.stringify((await page.send('Runtime.evaluate', { expression: 'typeof __step + " " + document.readyState', returnByValue: true })).result.value))
  const out = []
  // Counted in whole frames: a sum of 1/60ths drifts short of a frame and steps nothing
  let frame = 0
  const dt = 1000 / 60
  for (const t of AT) {
    const until = Math.round(t / dt)
    // In slices, so React and the browser keep up between them
    while (frame < until) {
      const n = Math.min(30, until - frame)
      log('step', frame)
      await page.send('Runtime.evaluate', { expression: `__step(${n}, ${dt})` })
      frame += n
      await sleep(5)
    }
    await sleep(300)
    log('shot', t)
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
    out.push(data)
  }
  page.close(); await browser.send('Target.closeTarget', { targetId })
  return out
}

async function main() {
  const browser = connect((await json('/json/version')).webSocketDebuggerUrl)
  await browser.ready
  const a = await shots(browser, A), b = await shots(browser, B)
  // Compared in a page of its own: decoded by the browser, differences counted per pixel
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const page = connect((await json('/json/list')).find(t => t.id === targetId).webSocketDebuggerUrl)
  await page.ready
  const results = []
  for (let i = 0; i < AT.length; i++) {
    const expr = '(' + (async (pa, pb) => {
      const load = src => new Promise(r => { const im = new Image(); im.onload = () => r(im); im.src = 'data:image/png;base64,' + src })
      const [ia, ib] = await Promise.all([load(pa), load(pb)])
      const w = ia.width, h = ia.height
      const read = im => { const c = new OffscreenCanvas(w, h); const g = c.getContext('2d'); g.drawImage(im, 0, 0); return g.getImageData(0, 0, w, h).data }
      const da = read(ia), db = read(ib)
      let max = 0, maxAt = 0, sum = 0, over2 = 0, over8 = 0, over32 = 0
      const diff = new OffscreenCanvas(w, h), dg = diff.getContext('2d'), img = dg.createImageData(w, h)
      for (let p = 0; p < da.length; p += 4) {
        const d = Math.max(Math.abs(da[p] - db[p]), Math.abs(da[p + 1] - db[p + 1]), Math.abs(da[p + 2] - db[p + 2]))
        if (d > max) { max = d; maxAt = p / 4 }
        sum += d
        if (d > 2) over2++
        if (d > 8) over8++
        if (d > 32) over32++
        const v = Math.min(255, d * 8)
        img.data[p] = v; img.data[p + 1] = v; img.data[p + 2] = v; img.data[p + 3] = 255
      }
      dg.putImageData(img, 0, 0)
      const blob = await diff.convertToBlob({ type: 'image/png' })
      const buf = new Uint8Array(await blob.arrayBuffer())
      let bin = ''; for (let k = 0; k < buf.length; k += 8192) bin += String.fromCharCode(...buf.subarray(k, k + 8192))
      const n = da.length / 4
      return { w, h, maxDiff: max, maxAt: [maxAt % w, Math.floor(maxAt / w)], meanDiff: +(sum / n).toFixed(4), pctOver2: +(over2 / n * 100).toFixed(3), pctOver8: +(over8 / n * 100).toFixed(3), pctOver32: +(over32 / n * 100).toFixed(3), png: btoa(bin) }
    }).toString() + ')(' + JSON.stringify(a[i]) + ',' + JSON.stringify(b[i]) + ')'
    const r = (await page.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value
    if (OUT) {
      writeFileSync(join(OUT, 'diff-' + AT[i] + '.png'), Buffer.from(r.png, 'base64'))
      writeFileSync(join(OUT, 'a-' + AT[i] + '.png'), Buffer.from(a[i], 'base64'))
      writeFileSync(join(OUT, 'b-' + AT[i] + '.png'), Buffer.from(b[i], 'base64'))
    }
    delete r.png
    results.push({ at: AT[i], ...r })
  }
  console.log(JSON.stringify(results, null, 2))
  browser.close()
}
main().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => { chrome.kill(); setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500) })
