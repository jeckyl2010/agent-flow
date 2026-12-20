import { Agent, ToolCallNode, Particle, Edge, BEAM, FX } from '@/lib/agent-types'
import { COLORS } from '@/lib/colors'
import { PARTICLE_DRAW } from '@/lib/canvas-constants'
import { alphaHex } from '@/lib/utils'
import { bezierPoint, resolveEdgeSource, resolveEdgeTarget, computeControlPoints } from './draw-edges'
import { getGlowSprite } from './render-cache'
import { ShapeBatch, alpha255 } from './shape-batch'

const batch = new ShapeBatch()

/** Pre-build edge lookup map. Call once per frame, pass to drawParticles. */
export function buildEdgeMap(edges: Edge[]): Map<string, Edge> {
  const map = new Map<string, Edge>()
  for (const e of edges) map.set(e.id, e)
  return map
}

export function drawParticles(
  ctx: CanvasRenderingContext2D,
  particles: Particle[],
  edgeMap: Map<string, Edge>,
  agents: Map<string, Agent>,
  toolCalls: Map<string, ToolCallNode>,
  time: number,
) {
  // On the GPU: each particle's trail, glow and core as shapes, gathered in order; a label ends the
  // batch, so it's drawn over what came before it
  const gpu = batch.begin(ctx)
  for (const particle of particles) {
    const edge = edgeMap.get(particle.edgeId)
    if (!edge) continue

    const fromAgent = resolveEdgeSource(edge, agents, toolCalls)
    if (!fromAgent) continue

    const target = resolveEdgeTarget(edge, agents, toolCalls)
    if (!target) continue
    const toX = target.x, toY = target.y

    const fromX = fromAgent.x, fromY = fromAgent.y
    const cp = computeControlPoints(fromX, fromY, toX, toY)
    if (!cp) continue
    const { cp1x, cp1y, cp2x, cp2y, dx, dy, dist } = cp

    const t = particle.progress

    // Wobble: perpendicular displacement
    const tangentX = dx / dist
    const tangentY = dy / dist
    const normalX = -tangentY
    const normalY = tangentX
    // Use particle id hash for phase offset
    const phase = (particle.id.charCodeAt(5) || 0) * 0.7
    const wobbleAmt = Math.sin(t * BEAM.wobble.freq + time * BEAM.wobble.timeFreq + phase) * BEAM.wobble.amp * Math.sin(t * Math.PI)

    const baseX = bezierPoint(t, fromX, cp1x, cp2x, toX)
    const baseY = bezierPoint(t, fromY, cp1y, cp2y, toY)
    const px = baseX + normalX * wobbleAmt
    const py = baseY + normalY * wobbleAmt

    const isReturn0 = particle.type === 'return' || particle.type === 'tool_return'
    if (gpu) {
      for (let i = FX.trailSegments; i >= 0; i--) {
        const offset = (i / FX.trailSegments) * BEAM.wobble.trailOffset
        const tt = isReturn0 ? Math.min(1, t + offset) : Math.max(0, t - offset)
        const wob = Math.sin(tt * BEAM.wobble.freq + time * BEAM.wobble.timeFreq + phase) * BEAM.wobble.amp * Math.sin(tt * Math.PI)
        const tx = bezierPoint(tt, fromX, cp1x, cp2x, toX) + normalX * wob
        const ty = bezierPoint(tt, fromY, cp1y, cp2y, toY) + normalY * wob
        const k = (FX.trailSegments - i) / FX.trailSegments
        batch.disc(tx, ty, particle.size * k, particle.color, alpha255(k * 0.6))
      }
      // The glow sprite's gradient (getGlowSprite: '60' to '00' over its whole radius)
      batch.radial(px, py, 0, Math.ceil(PARTICLE_DRAW.glowRadius), particle.color, 0x60 / 255, 0, 0, 1)
      batch.disc(px, py, particle.size, particle.color)
      batch.disc(px, py, particle.size * PARTICLE_DRAW.coreHighlightScale, COLORS.holoHot, 0x80 / 255)
      if (particle.label && t > PARTICLE_DRAW.labelMinT && t < PARTICLE_DRAW.labelMaxT) {
        batch.flush()
        ctx.save()
        ctx.fillStyle = particle.color + 'aa'
        ctx.font = `${PARTICLE_DRAW.labelFontSize}px monospace`
        ctx.textAlign = 'center'
        ctx.fillText(particle.label, px, py + PARTICLE_DRAW.labelYOffset)
        ctx.restore()
      }
      continue
    }

    ctx.save()

    // Comet trail — flip direction for return particles (progress goes 1→0)
    const isReturn = particle.type === 'return' || particle.type === 'tool_return'
    for (let i = FX.trailSegments; i >= 0; i--) {
      const offset = (i / FX.trailSegments) * BEAM.wobble.trailOffset
      const tt = isReturn
        ? Math.min(1, t + offset)
        : Math.max(0, t - offset)
      const wob = Math.sin(tt * BEAM.wobble.freq + time * BEAM.wobble.timeFreq + phase) * BEAM.wobble.amp * Math.sin(tt * Math.PI)
      const tx = bezierPoint(tt, fromX, cp1x, cp2x, toX) + normalX * wob
      const ty = bezierPoint(tt, fromY, cp1y, cp2y, toY) + normalY * wob
      const alpha = ((FX.trailSegments - i) / FX.trailSegments) * 0.6
      ctx.beginPath()
      ctx.fillStyle = particle.color + alphaHex(alpha)
      ctx.arc(tx, ty, particle.size * ((FX.trailSegments - i) / FX.trailSegments), 0, Math.PI * 2)
      ctx.fill()
    }

    // Glow (pre-rendered sprite instead of per-frame gradient)
    const glowR = PARTICLE_DRAW.glowRadius
    const glowSprite = getGlowSprite(particle.color, glowR, '60', '00')
    ctx.drawImage(glowSprite, px - glowR, py - glowR)

    // Particle core
    ctx.beginPath()
    ctx.fillStyle = particle.color
    ctx.arc(px, py, particle.size, 0, Math.PI * 2)
    ctx.fill()
    ctx.beginPath()
    ctx.fillStyle = COLORS.holoHot + '80'
    ctx.arc(px, py, particle.size * PARTICLE_DRAW.coreHighlightScale, 0, Math.PI * 2)
    ctx.fill()

    // Label near particle
    if (particle.label && t > PARTICLE_DRAW.labelMinT && t < PARTICLE_DRAW.labelMaxT) {
      ctx.fillStyle = particle.color + 'aa'
      ctx.font = `${PARTICLE_DRAW.labelFontSize}px monospace`
      ctx.textAlign = 'center'
      ctx.fillText(particle.label, px, py + PARTICLE_DRAW.labelYOffset)
    }

    ctx.restore()
  }
  batch.flush()
}
