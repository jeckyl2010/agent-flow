/** Where a session stood when its transcript was first read. */
import type { AgentEvent, TranscriptEntry } from '../core/src/protocol'
import { ORCHESTRATOR_NAME } from '../core/src/constants'

/** Tools that are a question to you: the session waits until you answer */
const ASKS: Record<string, string> = { AskUserQuestion: 'A question for you', ExitPlanMode: 'A plan to approve' }

/** The turn's end, or the question it stopped at, as the transcript's last entry shows it: undefined
 *  while the turn goes on. The hooks said so at the time, to no one; the transcript has no event for it */
export function turnEndEvent(entries: readonly TranscriptEntry[]): AgentEvent | undefined {
  const last = entries.findLast(e => (e.type === 'user' || e.type === 'assistant') && e.message)
  if (!last) return undefined
  const content = last.message?.content
  const blocks = Array.isArray(content) ? content as { type: string; name?: string; text?: string }[] : []

  if (last.type === 'user') {
    const text = typeof content === 'string' ? content : blocks.find(b => b.type === 'text')?.text
    return text?.startsWith('[Request interrupted by user') ? idle() : undefined
  }
  const asked = blocks.find(b => b.type === 'tool_use' && b.name && b.name in ASKS)?.name
  if (asked) {
    return { time: 0, type: 'permission_requested', payload: { agent: ORCHESTRATOR_NAME, tool: asked, message: ASKS[asked], title: ASKS[asked] } }
  }
  return (last.message as { stop_reason?: unknown }).stop_reason === 'end_turn' ? idle() : undefined
}

const idle = (): AgentEvent => ({ time: 0, type: 'agent_idle', payload: { name: ORCHESTRATOR_NAME } })
