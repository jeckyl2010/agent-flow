import { Agent, ToolCallNode, Particle, Edge, BEAM, ANIM } from '@/lib/agent-types'
import { COLORS } from '@/lib/colors'
import { alphaHex } from '@/lib/utils'
import { MIN_VISIBLE_OPACITY } from '@/lib/canvas-constants'
import type { StripFill, StripPoints } from '../gl/context2d'

export function bezierPoint(t: number, p0: number, p1: number, p2: number, p3: number) {
  const mt = 1 - t
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3
}

/** Resolve edge endpoint to {x, y} from either agents or toolCalls map */
export function resolveEdgeTarget(
  edge: Edge, agents: Map<string, Agent>, toolCalls: Map<string, ToolCallNode>,
  minOpacity = 0,
): { x: number; y: number } | null {
  const toAgent = agents.get(edge.to)
  if (toAgent && toAgent.opacity >= minOpacity) return toAgent
  const toTool = toolCalls.get(edge.to)
  if (toTool && toTool.opacity >= minOpacity) return toTool
  return null
}

/** Resolve an edge's source to {x, y}: its agent, or the tool call it comes from (a Code Mode
 *  script's card, which its calls fly out of) */
export function resolveEdgeSource(
  edge: Edge, agents: Map<string, Agent>, toolCalls: Map<string, ToolCallNode>,
  minOpacity = 0,
): { x: number; y: number } | null {
  const agent = agents.get(edge.from)
  if (agent) return agent.opacity >= minOpacity ? agent : null
  const tool = toolCalls.get(edge.from)
  return tool && tool.opacity >= minOpacity ? tool : null
}

/** Compute bezier control points for an edge between two positions */
export function computeControlPoints(fromX: number, fromY: number, toX: number, toY: number) {
  const dx = toX - fromX, dy = toY - fromY
  const dist = Math.sqrt(dx * dx + dy * dy)
  if (dist < 1) return null
  const curvature = dist * BEAM.curvature
  const perpX = -dy / dist * curvature, perpY = dx / dist * curvature
  return {
    cp1x: fromX + dx * BEAM.cp1 + perpX, cp1y: fromY + dy * BEAM.cp1 + perpY,
    cp2x: fromX + dx * BEAM.cp2 + perpX, cp2y: fromY + dy * BEAM.cp2 + perpY,
    dist, dx, dy,
  }
}

export function drawTaperedBezier(
  ctx: CanvasRenderingContext2D,
  fromX: number, fromY: number,
  cp1x: number, cp1y: number,
  cp2x: number, cp2y: number,
  toX: number, toY: number,
  startWidth: number, endWidth: number,
  color: string, alpha: number,
) {
  const steps = BEAM.segments
  // The curve's points and normals, once for both sides (each was worked out twice): the normal
  // across a short chord either side of t, half the width long, without an object for each
  const n = steps + 1
  if (beamX.length < n) { beamX = new Float64Array(n); beamY = new Float64Array(n); beamNX = new Float64Array(n); beamNY = new Float64Array(n); beamXY = new Float64Array(n * 4) }
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const halfW = (startWidth + (endWidth - startWidth) * t) / 2
    const t0 = Math.max(0, t - 0.001), t1 = Math.min(1, t + 0.001)
    const tx = bezierPoint(t1, fromX, cp1x, cp2x, toX) - bezierPoint(t0, fromX, cp1x, cp2x, toX)
    const ty = bezierPoint(t1, fromY, cp1y, cp2y, toY) - bezierPoint(t0, fromY, cp1y, cp2y, toY)
    const len = Math.sqrt(tx * tx + ty * ty) || 1
    beamX[i] = bezierPoint(t, fromX, cp1x, cp2x, toX); beamY[i] = bezierPoint(t, fromY, cp1y, cp2y, toY)
    beamNX[i] = (-ty / len) * halfW; beamNY[i] = (tx / len) * halfW
  }

  // On the GPU, straight to the painter: the outline's points, left side forward, right side back
  const direct = ctx as unknown as Partial<StripPoints>
  if (direct.fillStripPoints) {
    const xy = beamXY
    for (let i = 0; i <= steps; i++) { xy[2 * i] = beamX[i] + beamNX[i]; xy[2 * i + 1] = beamY[i] + beamNY[i] }
    for (let i = steps, o = 2 * n; i >= 0; i--, o += 2) { xy[o] = beamX[i] - beamNX[i]; xy[o + 1] = beamY[i] - beamNY[i] }
    direct.fillStripPoints(xy, n * 2, color + alphaHex(alpha))
    return
  }

  // Both sides of the tapered curve, filled as a single polygon (1 draw call instead of N strokes):
  // forward along the left side, back along the right
  ctx.beginPath()
  ctx.moveTo(beamX[0] + beamNX[0], beamY[0] + beamNY[0])
  for (let i = 1; i <= steps; i++) ctx.lineTo(beamX[i] + beamNX[i], beamY[i] + beamNY[i])
  for (let i = steps; i >= 0; i--) ctx.lineTo(beamX[i] - beamNX[i], beamY[i] - beamNY[i])
  ctx.closePath()
  ctx.fillStyle = color + alphaHex(alpha)
  // On the GPU, a strip: its triangles listed rather than searched for
  const strip = ctx as unknown as Partial<StripFill>
  if (strip.fillStrip) strip.fillStrip()
  else ctx.fill()
}

/** A beam's points and normals, reused from beam to beam */
let beamX = new Float64Array(0), beamY = new Float64Array(0), beamNX = new Float64Array(0), beamNY = new Float64Array(0), beamXY = new Float64Array(0)

/** Pre-compute active edge IDs from particles. Call once per frame, pass to drawEdges. */
export function getActiveEdgeIds(particles: Particle[]): Set<string> {
  const ids = new Set<string>()
  for (const p of particles) ids.add(p.edgeId)
  return ids
}

export function drawEdges(
  ctx: CanvasRenderingContext2D,
  edges: Edge[],
  agents: Map<string, Agent>,
  toolCalls: Map<string, ToolCallNode>,
  activeEdgeIds: Set<string>,
  time: number,
) {
  for (const edge of edges) {
    const fromAgent = resolveEdgeSource(edge, agents, toolCalls, MIN_VISIBLE_OPACITY)
    if (!fromAgent) continue

    const target = resolveEdgeTarget(edge, agents, toolCalls, MIN_VISIBLE_OPACITY)
    if (!target) continue
    const toX = target.x, toY = target.y

    const fromX = fromAgent.x, fromY = fromAgent.y
    const hasActiveParticles = activeEdgeIds.has(edge.id)
    const baseAlpha = hasActiveParticles ? BEAM.activeAlpha : BEAM.idleAlpha
    const pulsing = hasActiveParticles ? Math.sin(time * ANIM.pulseSpeed) * 0.1 + 0.9 : 1

    const cp = computeControlPoints(fromX, fromY, toX, toY)
    if (!cp) continue
    const { cp1x, cp1y, cp2x, cp2y } = cp

    const beamColor = edge.type === 'tool' ? COLORS.tool : COLORS.holoBase
    const bw = edge.type === 'tool' ? BEAM.tool : BEAM.parentChild

    ctx.save()

    // Tapered beam: wider at source, thin at destination
    drawTaperedBezier(ctx, fromX, fromY, cp1x, cp1y, cp2x, cp2y, toX, toY,
      bw.startW, bw.endW, beamColor, baseAlpha * pulsing)

    // Active glow beam (wider, dimmer)
    if (hasActiveParticles) {
      drawTaperedBezier(ctx, fromX, fromY, cp1x, cp1y, cp2x, cp2y, toX, toY,
        bw.startW + BEAM.glowExtra.startW, bw.endW + BEAM.glowExtra.endW, beamColor, BEAM.glowExtra.alpha)
    }

    ctx.restore()
  }
}
