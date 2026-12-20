import { ToolCallNode } from '@/lib/agent-types'
import { toolCardLabel } from '@/lib/code-mode'
import { COLORS, withAlpha } from '@/lib/colors'
import { TOOL_MAX_CARD_W, TOOL_DRAW } from '@/lib/canvas-constants'
import { truncateText } from './draw-misc'
import { measureTextCached } from './render-cache'
import { rgba } from '../gl/painter'
import type { Cards } from '../gl/context2d'

/** A card's look this frame */
interface CardFrame {
  id: string; tool: ToolCallNode; toolLabel: string
  isRunning: boolean; isError: boolean; isSelected: boolean; pulse: number
  cardW: number; cardH: number; cardX: number; cardY: number; time: number
}

/** The cards' instances, reused from frame to frame */
let cardData = new Float64Array(0)

function cardFrame(ctx: CanvasRenderingContext2D, id: string, tool: ToolCallNode, time: number, selectedToolCallId?: string | null): CardFrame {
  const isRunning = tool.state === 'running'
  const isError = tool.state === 'error'
  const pulse = isRunning ? Math.sin(time * 4) * 0.2 + 0.8 : isError ? Math.sin(time * 6) * 0.15 + 0.85 : 0.5
  const toolLabel = toolCardLabel(tool)
  const label = truncateText(ctx, toolLabel, TOOL_MAX_CARD_W - 12)
  const textWidth = Math.min(measureTextCached(ctx, label) + 12, TOOL_MAX_CARD_W)
  const cardW = Math.max(60, textWidth)
  const cardH = (!isRunning && (tool.tokenCost || isError)) ? TOOL_DRAW.expandedHeight : TOOL_DRAW.collapsedHeight
  return { id, tool, toolLabel, isRunning, isError, isSelected: id === selectedToolCallId, pulse, cardW, cardH, cardX: tool.x - cardW / 2, cardY: tool.y - cardH / 2, time }
}

/** The spinning ring's radius */
const ringRadius = (f: CardFrame) => Math.max(f.cardW, f.cardH) / 2 + TOOL_DRAW.spinRingPadding

/** Whether card b, drawn after card a, touches a's text box: its own box, or its ring's band */
function covers(a: CardFrame, b: CardFrame): boolean {
  const ax0 = a.cardX - 2, ay0 = a.cardY - 2, ax1 = a.cardX + a.cardW + 2, ay1 = a.cardY + a.cardH + 2
  if (b.cardX - 2 < ax1 && ax0 < b.cardX + b.cardW + 2 && b.cardY - 2 < ay1 && ay0 < b.cardY + b.cardH + 2) return true
  if (!b.isRunning) return false
  // The ring's band against the box: it meets it unless the box is wholly inside or outside it
  const R = ringRadius(b), cx = b.tool.x, cy = b.tool.y
  const nx = Math.max(ax0, Math.min(cx, ax1)) - cx, ny = Math.max(ay0, Math.min(cy, ay1)) - cy
  const far = Math.hypot(Math.max(Math.abs(ax0 - cx), Math.abs(ax1 - cx)), Math.max(Math.abs(ay0 - cy), Math.abs(ay1 - cy)))
  return Math.hypot(nx, ny) < R + 2 && far > R - 2
}

/** A card's text: its label, and the second line when it has one */
function drawCardText(ctx: CanvasRenderingContext2D, f: CardFrame) {
  const { tool, toolLabel, isRunning, isError, cardW } = f
  ctx.font = `${TOOL_DRAW.fontSize}px monospace`
  const truncatedLabel = truncateText(ctx, toolLabel, cardW - 8)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (isRunning) {
    ctx.fillStyle = COLORS.tool
    ctx.fillText(tool.background ? truncateText(ctx, `⧗ ${toolLabel}`, cardW - 8) : truncatedLabel, tool.x, tool.y)
  } else if (isError) {
    ctx.fillStyle = COLORS.error
    ctx.fillText(truncateText(ctx, `${tool.toolName}: ${tool.unasked ? 'REFUSED UNASKED' : 'FAILED'}`, cardW - 8), tool.x, tool.y - TOOL_DRAW.twoLineOffset)
    ctx.font = `${TOOL_DRAW.errorFontSize}px monospace`
    ctx.fillStyle = COLORS.error + 'aa'
    ctx.fillText(truncateText(ctx, tool.errorMessage || tool.result || '', cardW - 8), tool.x, tool.y + TOOL_DRAW.twoLineOffset + 2)
  } else {
    // Completed card: show action + file path (most useful info at a glance)
    ctx.fillStyle = COLORS.return
    ctx.fillText(truncatedLabel, tool.x, tool.y - TOOL_DRAW.twoLineOffset)
    if (tool.tokenCost) {
      // Token cost as dim text below
      ctx.fillStyle = COLORS.tool + '90'
      ctx.font = `${TOOL_DRAW.tokenFontSize}px monospace`
      ctx.fillText(`${tool.tokenCost} tok`, tool.x, tool.y + TOOL_DRAW.twoLineOffset + 2)
    }
  }
}

/**
 * A run of cards on the GPU, then their text: the same picture as card by card, as no card in it
 * touches an earlier one's text. False (nothing drawn) when the context can't
 */
function drawRun(ctx: CanvasRenderingContext2D, run: CardFrame[]): boolean {
  const gpu = ctx as unknown as Partial<Cards>
  if (!gpu.cardsLayer) return false
  if (cardData.length < run.length * 20) cardData = new Float64Array(run.length * 20)
  for (let i = 0; i < run.length; i++) {
    const f = run[i], o = i * 20
    const [fr, fg, fb] = rgba((f.isSelected ? COLORS.toolCardSelectedBase : COLORS.toolCardBase) + ' 1)')
    const fa = f.isSelected ? 0.15 * f.pulse : 0.7 * f.pulse
    const [sr, sg, sb, sa] = rgba(f.isSelected ? COLORS.holoBase + 'aa' : f.isRunning ? COLORS.tool + '60' : COLORS.return + '40')
    cardData[o] = f.tool.x; cardData[o + 1] = f.tool.y; cardData[o + 2] = f.cardW / 2; cardData[o + 3] = f.cardH / 2
    cardData[o + 4] = fr * fa; cardData[o + 5] = fg * fa; cardData[o + 6] = fb * fa; cardData[o + 7] = fa
    cardData[o + 8] = sr * sa; cardData[o + 9] = sg * sa; cardData[o + 10] = sb * sa; cardData[o + 11] = sa
    cardData[o + 12] = TOOL_DRAW.borderRadius; cardData[o + 13] = f.isSelected ? 1.5 : 1; cardData[o + 14] = ringRadius(f); cardData[o + 15] = f.tool.opacity
    if (f.isRunning) {
      const spin = f.time * TOOL_DRAW.spinSpeed * (f.tool.background ? 0.25 : 1)
      cardData[o + 16] = ((spin % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)
      cardData[o + 17] = f.tool.background ? Math.PI * 2 : TOOL_DRAW.spinArc
      cardData[o + 18] = f.tool.background ? 3 : 0; cardData[o + 19] = f.tool.background ? 4 : 0
    } else { cardData[o + 16] = 0; cardData[o + 17] = 0; cardData[o + 18] = 0; cardData[o + 19] = 0 }
  }
  if (!gpu.cardsLayer(cardData, run.length, COLORS.tool + '50')) return false
  for (const f of run) {
    ctx.save()
    ctx.globalAlpha = f.tool.opacity
    drawCardText(ctx, f)
    ctx.restore()
  }
  return true
}

export function drawToolCalls(
  ctx: CanvasRenderingContext2D,
  toolCalls: Map<string, ToolCallNode>,
  time: number,
  selectedToolCallId?: string | null,
) {
  ctx.save()
  ctx.font = `${TOOL_DRAW.fontSize}px monospace`
  const frames: CardFrame[] = []
  for (const [id, tool] of toolCalls) frames.push(cardFrame(ctx, id, tool, time, selectedToolCallId))
  ctx.restore()
  // In runs: a card that can't join the run (an error's glow, or over a card's text in it) ends it
  const layered = !!(ctx as unknown as Partial<Cards>).cardsLayer
  let run: CardFrame[] = []
  const flush = () => { if (run.length && !drawRun(ctx, run)) for (const f of run) drawCard(ctx, f); run = [] }
  for (const f of frames) {
    if (!layered || f.isError) { flush(); drawCard(ctx, f); continue }
    if (run.some(a => covers(a, f))) flush()
    run.push(f)
  }
  flush()
}

/** A card as it always was drawn, all its steps at once */
function drawCard(ctx: CanvasRenderingContext2D, f: CardFrame) {
  const { tool, isRunning, isError, isSelected, pulse, cardW, cardH, cardX, cardY, time } = f
  {
    ctx.save()
    ctx.globalAlpha = tool.opacity
    ctx.font = `${TOOL_DRAW.fontSize}px monospace`
    const toolLabel = f.toolLabel

    // Error glow
    if (isError) {
      ctx.shadowColor = COLORS.error
      ctx.shadowBlur = TOOL_DRAW.errorGlowBase + Math.sin(time * 6) * TOOL_DRAW.errorGlowPulse
    }

    ctx.beginPath()
    ctx.roundRect(cardX, cardY, cardW, cardH, TOOL_DRAW.borderRadius)
    ctx.fillStyle = isError
      ? withAlpha(COLORS.toolCardErrorBase, 0.8 * pulse)
      : isSelected ? withAlpha(COLORS.toolCardSelectedBase, 0.15 * pulse) : withAlpha(COLORS.toolCardBase, 0.7 * pulse)
    ctx.fill()
    ctx.strokeStyle = isError
      ? COLORS.error + '90'
      : isSelected ? COLORS.holoBase + 'aa' : isRunning ? COLORS.tool + '60' : COLORS.return + '40'
    ctx.lineWidth = isError ? 2 : isSelected ? 1.5 : 1
    ctx.stroke()

    ctx.shadowBlur = 0

    // Spinning ring; a call in the background turns slowly on a dashed ring
    if (isRunning) {
      const spin = time * TOOL_DRAW.spinSpeed * (tool.background ? 0.25 : 1)
      ctx.beginPath()
      ctx.arc(tool.x, tool.y, Math.max(cardW, cardH) / 2 + TOOL_DRAW.spinRingPadding, spin, spin + (tool.background ? Math.PI * 2 : TOOL_DRAW.spinArc))
      ctx.strokeStyle = COLORS.tool + '50'
      ctx.lineWidth = 1.5
      if (tool.background) ctx.setLineDash([3, 4])
      ctx.stroke()
      ctx.setLineDash([])
    }

    // Crack lines for errors
    if (isError) {
      ctx.save()
      ctx.strokeStyle = COLORS.error + '40'
      ctx.lineWidth = 0.8
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2 + 0.5
        ctx.beginPath()
        ctx.moveTo(tool.x, tool.y)
        ctx.lineTo(tool.x + Math.cos(a) * cardW * 0.5, tool.y + Math.sin(a) * cardH * 0.6)
        ctx.stroke()
      }
      ctx.restore()
    }

    const truncatedLabel = truncateText(ctx, toolLabel, cardW - 8)

    ctx.font = `${TOOL_DRAW.fontSize}px monospace`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'

    if (isRunning) {
      ctx.fillStyle = COLORS.tool
      ctx.fillText(tool.background ? truncateText(ctx, `⧗ ${toolLabel}`, cardW - 8) : truncatedLabel, tool.x, tool.y)
    } else if (isError) {
      ctx.fillStyle = COLORS.error
      ctx.fillText(truncateText(ctx, `${tool.toolName}: ${tool.unasked ? 'REFUSED UNASKED' : 'FAILED'}`, cardW - 8), tool.x, tool.y - TOOL_DRAW.twoLineOffset)
      ctx.font = `${TOOL_DRAW.errorFontSize}px monospace`
      ctx.fillStyle = COLORS.error + 'aa'
      ctx.fillText(truncateText(ctx, tool.errorMessage || tool.result || '', cardW - 8), tool.x, tool.y + TOOL_DRAW.twoLineOffset + 2)
    } else {
      // Completed card: show action + file path (most useful info at a glance)
      ctx.fillStyle = COLORS.return
      ctx.fillText(truncatedLabel, tool.x, tool.y - TOOL_DRAW.twoLineOffset)
      if (tool.tokenCost) {
        // Token cost as dim text below
        ctx.fillStyle = COLORS.tool + '90'
        ctx.font = `${TOOL_DRAW.tokenFontSize}px monospace`
        ctx.fillText(`${tool.tokenCost} tok`, tool.x, tool.y + TOOL_DRAW.twoLineOffset + 2)
      }
    }

    ctx.restore()
  }
}
