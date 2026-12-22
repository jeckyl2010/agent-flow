/**
 * Where each star stands. Distance from the center is how much the session wants from you: one that
 * waits on you falls towards it, a working one orbits farther out, a quiet one rests at the rim.
 * Direction is the project, which keeps its part of the sky.
 */
import { DONE_FADES_MS, type SkyStatus, type Star } from './session-sky'

const TAU = Math.PI * 2

/** Distance from the center, 0 to 1 */
export const ORBIT: Record<SkyStatus, number> = { needs: 0.36, done: 0.56, maybe: 0.68, working: 0.78, idle: 1 }

/** What a star takes up, px: its glow on one side, its words on the other, and the height of both */
const BODY = 48
const LABEL = { width: 210, height: 62 }
/** Outside the farthest orbit: the projects' names */
const RIM = 52
/** How far two stars in each other's way slide at a time, px */
const STEP = 3

export interface Sector { project: string; angle: number }
export interface SkyLayout {
  center: [number, number]
  radius: number
  sectors: Sector[]
  at: Map<string, [number, number]>
}

/** A turn that just ended is near; it drifts out as the news grows old */
export function orbitOf(star: Pick<Star, 'status' | 'since'>, now: number): number {
  if (star.status !== 'done') return ORBIT[star.status]
  const age = Math.min(1, Math.max(0, now - star.since) / DONE_FADES_MS)
  return ORBIT.done + (ORBIT.idle - ORBIT.done) * age
}

/** 0 to 1, the same for the same text everywhere */
export function hashOf(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  h = Math.imul(h ^ (h >>> 15), 2246822507)
  return ((h ^ (h >>> 13)) >>> 0) / 2 ** 32
}

/** Each project's direction: its name's own, moved only as far as its neighbours need */
export function sectorsOf(projects: Iterable<string>): Sector[] {
  const sectors = [...new Set(projects)]
    .map(project => ({ project, angle: hashOf(project) * TAU }))
    .sort((a, b) => a.angle - b.angle || a.project.localeCompare(b.project))
  const n = sectors.length
  if (n < 2) return sectors
  const gap = (TAU / n) * 0.8
  for (let pass = 0; pass < 200; pass++) {
    let isSettled = true
    for (let i = 0; i < n; i++) {
      const a = sectors[i], b = sectors[(i + 1) % n]
      const between = b.angle - a.angle + (i === n - 1 ? TAU : 0)
      if (between >= gap - 1e-3) continue
      isSettled = false
      a.angle -= (gap - between) / 2
      b.angle += (gap - between) / 2
    }
    if (isSettled) break
  }
  return sectors
}

/** A star with its words beside it, on the side away from the middle */
export function labelSide(x: number, center: number): 1 | -1 {
  return x >= center ? 1 : -1
}

/** Stars stand on their orbits exactly, and make room for each other only by sliding along them */
export function layoutSky(stars: readonly Star[], width: number, height: number, now: number): SkyLayout {
  const center: [number, number] = [width / 2, height / 2]
  const radius = Math.max(90, Math.min(height / 2 - RIM, width / 2 - LABEL.width - 10))
  const sectors = sectorsOf(stars.map(s => s.project))
  const spread = Math.min(1.5, (TAU / Math.max(1, sectors.length)) * 0.75)

  const nodes = sectors.flatMap(({ project, angle }) => {
    const own = stars.filter(s => s.project === project).sort((a, b) => a.id.localeCompare(b.id))
    return own.map((star, i) => ({
      id: star.id, orbit: orbitOf(star, now) * radius,
      angle: angle + (own.length > 1 ? (i / (own.length - 1) - 0.5) * spread : 0),
    }))
  })
  const place = (n: { orbit: number; angle: number }): [number, number] =>
    [center[0] + Math.cos(n.angle) * n.orbit, center[1] + Math.sin(n.angle) * n.orbit]

  for (let pass = 0; pass < 240; pass++) {
    let moved = false
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j]
      if (!collide(place(a), place(b), center[0])) continue
      // Apart along their orbits, the nearer one farther round for the same way
      const apart = Math.atan2(Math.sin(b.angle - a.angle), Math.cos(b.angle - a.angle)) < 0 ? -1 : 1
      a.angle -= (apart * STEP) / a.orbit
      b.angle += (apart * STEP) / b.orbit
      moved = true
    }
    if (!moved) break
  }
  return { center, radius, sectors, at: new Map(nodes.map(n => [n.id, place(n)])) }
}

/** Where round the rim a project's name goes: its own direction, or the nearest to it clear of the
 *  stars there and their words */
export function nameAngle(angle: number, halfWidth: number, radius: number, center: [number, number], stars: Iterable<[number, number]>): number {
  const taken = [...stars]
  const isClear = (a: number) => [-1, -0.5, 0, 0.5, 1].every(k => {
    const at = a + (k * halfWidth) / radius
    const x = center[0] + Math.cos(at) * radius, y = center[1] + Math.sin(at) * radius
    return taken.every(([sx, sy]) => {
      const side = labelSide(sx, center[0])
      const along = (x - sx) * side
      return Math.abs(y - sy) > 32 || along < -BODY || along > LABEL.width
    })
  })
  for (let i = 0; i <= 16; i++) for (const way of [1, -1]) if (isClear(angle + way * i * 0.06)) return angle + way * i * 0.06
  return angle
}

/** Whether two stars, each with its words, overlap */
export function collide(a: [number, number], b: [number, number], center: number): boolean {
  if (Math.abs(a[1] - b[1]) >= LABEL.height) return false
  const span = ([x]: [number, number]) => (labelSide(x, center) > 0 ? [x - BODY, x + LABEL.width] : [x - LABEL.width, x + BODY])
  const [a0, a1] = span(a), [b0, b1] = span(b)
  return a0 < b1 && b0 < a1
}
