/**
 * The session sky: a sun per session, its subagents its moons, its context a gauge around it. What
 * needs you falls to the middle (lib/sky-layout.ts says where). Its light is drawn on the GPU
 * (sky-gl.ts); its words, and the lines between stars, on a canvas over it.
 */
import { COLORS } from '@/lib/colors'
import { alphaHex, easeInOutCubic } from '@/lib/utils'
import { energyNow, type Clash, type SkyStatus, type Star } from '@/lib/session-sky'
import { hashOf, labelSide, layoutSky, nameAngle, ORBIT, type SkyLayout } from '@/lib/sky-layout'
import { createSkyGl, HOLE, rgb, SPRITE, type Rgb, type Sprite } from './sky-gl'

export const STATUS_COLOR: Record<SkyStatus, string> = {
  needs: COLORS.skyNeeds, maybe: COLORS.skyMaybe, done: COLORS.skyDone, working: COLORS.skyWorking, idle: COLORS.skyIdle,
}

const TAU = Math.PI * 2
const FONT = "'SF Mono', 'Fira Code', monospace"
/** How fast a star falls to its place: most of the way in this long, ms */
const FALL_MS = 1100
const FLIGHT_MS = 950
const FLIGHT_ZOOM = 16
/** The gauge around a star, px from its middle */
const GAUGE = 24
const SUN_R: Record<SkyStatus, number> = { needs: 12.5, working: 11, done: 10, maybe: 8.5, idle: 5.5 }
/** Sparks on their way in from each session that waits on you, and along each clash */
const INFALL = 34
const CLASH_SPARKS = 10
/** Kept clear of stars, px: the bar along the top, the list down the right */
export const INSET = { top: 40, right: 316, bottom: 8 }

export interface SkyInput { stars: Star[]; clashes: Clash[]; hoverId?: string }

interface Body {
  x: number
  y: number
  shown: number
  color: Rgb
  r: number
  /** Where it has been, newest last, while it moves */
  tail: [number, number][]
  lastAt: number
}
interface Ripple { id: string; from: number; color: Rgb }
interface Flight { id: string; from: number; into: boolean; onLand?: () => void }
interface Camera { zoom: number; x: number; y: number; alpha: number }

export interface SkyScene {
  draw(input: SkyInput, frame: number, now: number, width: number, height: number, dpr: number): void
  /** Whether anything moves fast enough to want every frame */
  isLively(): boolean
  starAt(x: number, y: number): string | undefined
  /** Flies into a star, or out of the one you were in */
  fly(id: string, into: boolean, onLand?: () => void): void
  dispose(): void
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t
const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + '…' : text)
const hueOf = (project: string) => hashOf(project) * 360

function hsl(hue: number, s: number, l: number): Rgb {
  const k = (n: number) => (n + hue / 30) % 12
  const f = (n: number) => l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [f(0), f(8), f(4)]
}

/** The scene on two canvases: the light's, and over it the words' */
export function createSkyScene(light: HTMLCanvasElement, words: HTMLCanvasElement, isStill: boolean): SkyScene | undefined {
  const ctx = words.getContext('2d')
  if (!ctx) return undefined
  let gl = createSkyGl(light)
  // The browser can take the GPU away and give it back: plain discs meanwhile
  const onLost = (e: Event) => {
    e.preventDefault()
    gl = undefined
    // Without its context the canvas is white
    light.style.visibility = 'hidden'
  }
  const onRestored = () => {
    gl = createSkyGl(light)
    light.style.visibility = ''
  }
  light.addEventListener('webglcontextlost', onLost)
  light.addEventListener('webglcontextrestored', onRestored)
  const bodies = new Map<string, Body>()
  const nameAt = new Map<string, number>()
  let ripples: Ripple[] = []
  let flight: Flight | undefined
  let lastFrame = 0
  let heat = 0
  let livelyUntil = 0
  /** The last layout: the stars change twice a second, not every frame */
  let laid: { stars: Star[]; w: number; h: number; sky: SkyLayout } | undefined

  function camera(frame: number, cx: number, cy: number): Camera {
    const still = { zoom: 1, x: cx, y: cy, alpha: 1 }
    const target = flight && bodies.get(flight.id)
    if (!flight || !target) return still
    flight.from ||= frame
    const t = Math.min(1, (frame - flight.from) / FLIGHT_MS)
    const near = easeInOutCubic(flight.into ? t : 1 - t)
    if (t >= 1 && !flight.into) flight = undefined
    const aim = Math.min(1, near * 1.8)
    return { zoom: FLIGHT_ZOOM ** near, x: mix(cx, target.x, aim), y: mix(cy, target.y, aim), alpha: 1 - near ** 5 }
  }

  /** Eases every star to its place, its color and its size, and notes what just happened in it */
  function move(sky: SkyLayout, stars: Star[], frame: number, dt: number): void {
    const pull = isStill ? 1 : 1 - Math.exp(-dt / (FALL_MS / 3))
    const alive = new Set<string>()
    for (const s of stars) {
      alive.add(s.id)
      const [x, y] = sky.at.get(s.id)!
      const color = rgb(STATUS_COLOR[s.status])
      const b = bodies.get(s.id)
      if (!b) {
        bodies.set(s.id, { x, y, shown: isStill ? 1 : 0, color, r: SUN_R[s.status], tail: [], lastAt: s.lastAt })
        continue
      }
      // Round the middle, not across it, wherever it is headed
      const [cx, cy] = sky.center
      const from = Math.atan2(b.y - cy, b.x - cx), to = Math.atan2(y - cy, x - cx)
      const angle = from + Math.atan2(Math.sin(to - from), Math.cos(to - from)) * pull
      const reach = mix(Math.hypot(b.x - cx, b.y - cy), Math.hypot(x - cx, y - cy), pull)
      const nx = cx + Math.cos(angle) * reach, ny = cy + Math.sin(angle) * reach
      const speed = Math.hypot(nx - b.x, ny - b.y) / dt
      b.x = nx; b.y = ny
      b.shown = mix(b.shown, 1, pull)
      b.r = mix(b.r, SUN_R[s.status], pull)
      b.color = b.color.map((c, i) => mix(c, color[i], pull)) as Rgb
      if (speed > 0.02 && !isStill) { b.tail.push([nx, ny]); livelyUntil = frame + 500 }
      if (b.tail.length > 26 || (speed <= 0.02 && b.tail.length > 0)) b.tail.shift()
      // Something happened in it: a ripple, but not one per event of a burst
      if (s.lastAt > b.lastAt) {
        b.lastAt = s.lastAt
        if (!isStill && !ripples.some(r => r.id === s.id && frame - r.from < 700)) ripples.push({ id: s.id, from: frame, color: b.color })
      }
    }
    for (const id of bodies.keys()) if (!alive.has(id)) bodies.delete(id)
    ripples = ripples.filter(r => frame - r.from < 1800 && bodies.has(r.id))
  }

  /** Everything that shines, back to front, in the sky's own pixels */
  function lights(stars: Star[], clashes: Clash[], hoverId: string | undefined, sky: SkyLayout, frame: number, now: number, time: number): Sprite[] {
    const out: Sprite[] = []
    const [cx, cy] = sky.center
    for (const r of ripples) {
      const b = bodies.get(r.id)!
      out.push({ kind: SPRITE.ripple, x: b.x, y: b.y, r: 74, color: r.color, alpha: 0.55, a: (frame - r.from) / 1800 })
    }
    for (const s of stars) {
      const b = bodies.get(s.id)!
      for (const [i, [x, y]] of b.tail.entries()) {
        const k = i / b.tail.length
        out.push({ kind: SPRITE.spark, x, y, r: 3 + k * 11, color: b.color, alpha: k * k * 0.5 })
      }
      if (s.status !== 'needs') continue
      // Drawn in along a spiral, faster the nearer it gets
      const start = Math.atan2(b.y - cy, b.x - cx), far = Math.hypot(b.x - cx, b.y - cy)
      const rim = sky.radius * 0.12
      for (let i = 0; i < INFALL; i++) {
        const seed = hashOf(`${s.id}${i}`)
        const t = (time * (0.16 + seed * 0.07) + i / INFALL) % 1
        const reach = rim + (far - rim) * (1 - t ** 1.7)
        const angle = start + t ** 2 * 2.5 + (seed - 0.5) * 0.30 * Math.sin(t * Math.PI)
        out.push({
          kind: SPRITE.spark, x: cx + Math.cos(angle) * reach, y: cy + Math.sin(angle) * reach,
          r: 3 + seed * 4, color: b.color, alpha: Math.sin(Math.PI * Math.min(1, t * 1.15)) ** 0.7 * 0.85 * b.shown,
        })
      }
    }
    for (const clash of clashes) {
      const arc = arcOf(clash, sky)
      if (!arc) continue
      for (let i = 0; i < CLASH_SPARKS; i++) {
        const t = (time * 0.22 + i / CLASH_SPARKS) % 1
        const [x, y] = along(arc, i % 2 ? t : 1 - t)
        out.push({ kind: SPRITE.spark, x, y, r: 7, color: rgb(COLORS.skyClash), alpha: Math.sin(t * Math.PI) })
      }
    }
    for (const s of stars) {
      const b = bodies.get(s.id)!
      const isHovered = s.id === hoverId
      const energy = s.status === 'maybe' || s.status === 'idle' ? 0 : Math.min(1, energyNow(s, now) / 8)
      const urgency = s.status === 'needs' ? 0.75 + 0.25 * Math.sin(time * 3) : 0
      const alpha = b.shown * (s.status === 'idle' && !isHovered ? 0.6 : 1)
      out.push({
        kind: SPRITE.gauge, x: b.x, y: b.y, r: GAUGE, alpha: alpha * (isHovered ? 1.3 : 0.9), a: s.context,
        color: s.context > 0.85 ? rgb(COLORS.error) : b.color,
      })
      const moons = s.moons.slice(0, 12).map((moon, i) => {
        const r = GAUGE + 10 + (i % 3) * 8
        const angle = time * (0.95 - (i % 3) * 0.22) + hashOf(moon) * TAU
        return { r, angle, x: b.x + Math.cos(angle) * r, y: b.y + Math.sin(angle) * r }
      })
      const violet = rgb(COLORS.dispatch)
      for (const m of moons) out.push({ kind: SPRITE.trail, x: b.x, y: b.y, r: m.r, color: violet, alpha: alpha * 0.8, a: m.angle })
      out.push({
        kind: SPRITE.sun, x: b.x, y: b.y, r: b.r * (1 + energy * 0.22 + urgency * 0.12 + (isHovered ? 0.18 : 0)),
        color: b.color, alpha, a: energy, b: urgency, c: hashOf(s.id),
      })
      for (const m of moons) out.push({ kind: SPRITE.moon, x: m.x, y: m.y, r: 3.6, color: violet, alpha, a: m.angle + Math.PI })
    }
    return out
  }

  /** From one session to the other round the outside, clear of the ones that wait on you */
  function arcOf(clash: Clash, sky: SkyLayout): [number, number][] | undefined {
    const a = bodies.get(clash.a), b = bodies.get(clash.b)
    if (!a || !b) return undefined
    const mx = (a.x + b.x) / 2 - sky.center[0], my = (a.y + b.y) / 2 - sky.center[1]
    const out = Math.hypot(mx, my) || 1
    const bow = Math.max(56, Math.hypot(a.x - b.x, a.y - b.y) * 0.35)
    return [[a.x, a.y], [sky.center[0] + mx + (mx / out) * bow, sky.center[1] + my + (my / out) * bow], [b.x, b.y]]
  }

  function writeWords(input: SkyInput, sky: SkyLayout, time: number, cam: Camera, toScreen: (x: number, y: number) => [number, number]): void {
    const c = ctx!
    const { stars, clashes, hoverId } = input
    // Words would only swell in your face on the way in
    const alpha = cam.alpha * Math.max(0, 1 - Math.log2(cam.zoom) / 2)
    if (alpha <= 0) return
    c.globalAlpha = alpha
    c.textBaseline = 'middle'

    const [mx, my] = toScreen(...sky.center)
    // A project's sessions, joined as a constellation, and its name round the rim
    for (const { project, angle } of sky.sectors) {
      const own = stars.filter(s => s.project === project).map(s => bodies.get(s.id)!)
      c.strokeStyle = `hsla(${hueOf(project)}, 75%, 75%, 0.20)`
      c.lineWidth = 1
      for (let i = 1; i < own.length; i++) {
        const a = own[i - 1], b = own[i]
        const d = Math.hypot(b.x - a.x, b.y - a.y)
        const gap = (GAUGE + 8) / d
        if (gap >= 0.45) continue
        c.beginPath()
        c.moveTo(...toScreen(mix(a.x, b.x, gap), mix(a.y, b.y, gap)))
        c.lineTo(...toScreen(mix(b.x, a.x, gap), mix(b.y, a.y, gap)))
        c.stroke()
      }
      const name = clip(project.toUpperCase(), 26) + (own.length > 1 ? `  ${own.length}` : '')
      const at = nameAngle(angle, name.length * 5.5, sky.radius + 34, sky.center, sky.at.values())
      // It slides there, as the stars do
      const from = nameAt.get(project) ?? at
      const eased = isStill ? at : from + (at - from) * 0.12
      nameAt.set(project, eased)
      writeRound(c, name, mx, my, (sky.radius + 34) * cam.zoom, eased, `hsla(${hueOf(project)}, 80%, 80%, 0.85)`)
    }

    const waiting = stars.filter(s => s.status === 'needs').length
    // Dark and silent, until something waits
    if (waiting) {
      c.textAlign = 'center'
      c.fillStyle = '#fff1dc'
      c.font = `200 ${Math.round(sky.radius * 0.1)}px 'SF Pro Display', 'Helvetica Neue', system-ui, sans-serif`
      c.fillText(String(waiting), mx, my - sky.radius * 0.012)
      c.fillStyle = COLORS.skyNeeds
      c.font = `500 9px ${FONT}`
      c.letterSpacing = '2px'
      // Centered by its letters, not by the space after the last
      c.fillText('WAITING', mx + 1, my + sky.radius * 0.055)
      c.letterSpacing = '0px'
    }

    for (const clash of clashes) {
      const arc = arcOf(clash, sky)
      if (!arc) continue
      // Lightning: a line that never quite lies still
      for (const [width, a, shake] of [[5, 0.10, 0], [1.4, 0.8, 1.6], [0.8, 0.45, 5]]) {
        c.strokeStyle = COLORS.skyClash + alphaHex(a)
        c.lineWidth = width
        c.beginPath()
        for (let i = 0; i <= 28; i++) {
          const [x, y] = along(arc, i / 28)
          const j = isStill ? 0 : Math.sin(i * 12.9 + Math.floor(time * 14) * 7.3) * shake * Math.sin((i / 28) * Math.PI)
          c.lineTo(...toScreen(x + j, y - j))
        }
        c.stroke()
      }
      const [x, y] = toScreen(...along(arc, 0.5))
      const side = labelSide(x, mx)
      const file = clash.files[0].split(/[\\/]/).at(-1)!
      c.font = `600 11px ${FONT}`
      c.textAlign = side > 0 ? 'left' : 'right'
      c.fillStyle = COLORS.skyClash
      halo(c, `⚡ ${clip(file, 24)}${clash.files.length > 1 ? ` +${clash.files.length - 1}` : ''}`, x + side * 10, y)
    }

    for (const s of stars) {
      const b = bodies.get(s.id)!
      const isHovered = s.id === hoverId
      const side = labelSide(b.x, sky.center[0])
      const reach = GAUGE + 12 + (s.moons.length ? 6 + Math.min(3, s.moons.length) * 8 : 0)
      const [x, y] = toScreen(b.x + side * reach, b.y)
      const isQuiet = s.status === 'idle' && !isHovered
      c.globalAlpha = alpha * b.shown * (isQuiet ? 0.6 : 1)
      c.textAlign = side > 0 ? 'left' : 'right'
      c.font = `600 12px ${FONT}`
      c.fillStyle = isHovered ? COLORS.holoHot : '#dcefff'
      halo(c, clip(s.title, isHovered ? 60 : 21), x, y - (isQuiet ? 0 : 8))
      if (isQuiet) continue
      c.font = `11px ${FONT}`
      c.fillStyle = STATUS_COLOR[s.status]
      halo(c, clip(s.detail, isHovered ? 70 : 23), x, y + 9)
    }
    c.globalAlpha = 1
  }

  return {
    isLively: () => !!flight || lastFrame < livelyUntil,
    starAt(x, y) {
      let best: string | undefined, nearest = 38
      for (const [id, b] of bodies) {
        const d = Math.hypot(b.x - x, b.y + INSET.top - y)
        if (d < nearest) { nearest = d; best = id }
      }
      if (best || !laid) return best
      // The middle stands for the one that has waited longest: the first, as they are sorted
      const { sky, stars } = laid
      const isMiddle = Math.hypot(sky.center[0] - x, sky.center[1] + INSET.top - y) < sky.radius * HOLE
      return isMiddle ? stars.find(s => s.status === 'needs')?.id : undefined
    },
    fly(id, into, onLand) {
      if (isStill) { onLand?.(); return }
      flight = { id, into, from: 0, onLand }
    },
    dispose() {
      light.removeEventListener('webglcontextlost', onLost)
      light.removeEventListener('webglcontextrestored', onRestored)
      gl?.dispose()
    },

    draw(input, frame, now, fullW, fullH, dpr) {
      const w = Math.max(320, fullW - INSET.right), h = Math.max(260, fullH - INSET.top - INSET.bottom)
      const dt = lastFrame ? Math.min(100, Math.max(1, frame - lastFrame)) : 16
      lastFrame = frame
      const time = isStill ? 0 : frame / 1000
      const { stars, clashes, hoverId } = input
      if (laid?.stars !== stars || laid.w !== w || laid.h !== h) laid = { stars, w, h, sky: layoutSky(stars, w, h, now) }
      const { sky } = laid
      move(sky, stars, frame, dt)
      heat = mix(heat, stars.some(s => s.status === 'needs') ? 1 : 0, isStill ? 1 : 1 - Math.exp(-dt / 900))

      const cam = camera(frame, ...sky.center)
      const toScreen = (x: number, y: number): [number, number] =>
        [(x - cam.x) * cam.zoom + sky.center[0], (y - cam.y) * cam.zoom + sky.center[1] + INSET.top]
      const sprites = lights(stars, clashes, hoverId, sky, frame, now, time).map(s => {
        const [x, y] = toScreen(s.x, s.y)
        return { ...s, x, y, r: s.r * cam.zoom, alpha: s.alpha * cam.alpha }
      })
      gl?.draw(fullW, fullH, dpr, {
        center: toScreen(...sky.center), radius: sky.radius * cam.zoom, zoom: cam.zoom, time, heat, alpha: cam.alpha,
        sectors: sky.sectors.map(({ project, angle }) => ({ angle, color: hsl(hueOf(project), 0.75, 0.55) })),
        orbits: [ORBIT.needs, ORBIT.done, ORBIT.working, ORBIT.idle],
      }, sprites)

      const W = Math.round(fullW * dpr), H = Math.round(fullH * dpr)
      if (words.width !== W || words.height !== H) { words.width = W; words.height = H }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, fullW, fullH)
      if (!gl) drawPlain(ctx, sprites)
      writeWords(input, sky, time, cam, toScreen)

      if (flight?.into && flight.from && frame - flight.from >= FLIGHT_MS) {
        const { onLand } = flight
        flight.onLand = undefined
        onLand?.()
      }
    },
  }
}

function along([a, q, b]: [number, number][], t: number): [number, number] {
  const at = (i: 0 | 1) => (1 - t) ** 2 * a[i] + 2 * (1 - t) * t * q[i] + t * t * b[i]
  return [at(0), at(1)]
}

/** Text that stays readable over whatever shines behind it */
function halo(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  ctx.lineJoin = 'round'
  ctx.lineWidth = 4
  ctx.strokeStyle = COLORS.void + 'b8'
  ctx.strokeText(text, x, y)
  ctx.fillText(text, x, y)
}

/** Text set round a circle, centered on an angle, and upright on the lower half too */
function writeRound(ctx: CanvasRenderingContext2D, text: string, cx: number, cy: number, r: number, angle: number, color: string): void {
  ctx.font = `600 12px ${FONT}`
  ctx.fillStyle = color
  ctx.textAlign = 'center'
  const step = (ctx.measureText('M').width + 3) / r
  const isLower = Math.sin(angle) > 0
  const turn = isLower ? -1 : 1
  for (const [i, letter] of [...text].entries()) {
    const at = angle + turn * (i - (text.length - 1) / 2) * step
    ctx.save()
    ctx.translate(cx + Math.cos(at) * r, cy + Math.sin(at) * r)
    ctx.rotate(at + (turn * Math.PI) / 2)
    ctx.fillText(letter, 0, 0)
    ctx.restore()
  }
}

/** Without WebGL 2: discs and rings, so the sky still says what it has to */
function drawPlain(ctx: CanvasRenderingContext2D, sprites: Sprite[]): void {
  for (const s of sprites) {
    ctx.globalAlpha = Math.min(1, s.alpha)
    ctx.strokeStyle = ctx.fillStyle = `rgb(${s.color.map(v => Math.round(v * 255)).join(' ')})`
    ctx.lineWidth = 2
    ctx.beginPath()
    if (s.kind === SPRITE.gauge) { ctx.arc(s.x, s.y, s.r, -Math.PI / 2, -Math.PI / 2 + (s.a ?? 0) * TAU); ctx.stroke() }
    else if (s.kind === SPRITE.sun || s.kind === SPRITE.moon) { ctx.arc(s.x, s.y, s.r, 0, TAU); ctx.fill() }
  }
  ctx.globalAlpha = 1
}
