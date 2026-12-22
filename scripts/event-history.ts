/** What each session has sent so far, for a page that opens (or reconnects) later. */
import type { AgentEvent } from '../core/src/protocol'

/** Events kept per session */
const MAX_EVENTS = 5000
/** Trimmed this many past the limit at a time, not one by one */
const TRIM_SLACK = 500

/** How far back a streamed block's earlier text is looked for: little comes between */
const STREAM_LOOKBACK = 200

/** What the rest is read against: which agents there are, which ended, and on what model and window.
 *  Kept when a long session's older events go, or its agents would be missing from a replay */
const LASTING = new Set(['agent_spawn', 'agent_complete', 'model_detected', 'session_measure'])

export function trimEvents(events: AgentEvent[], max: number): AgentEvent[] {
  let excess = events.length - max
  if (excess <= 0) return events
  const kept = events.filter(e => LASTING.has(e.type) || excess-- <= 0)
  // Nothing but lasting ones: the oldest go after all
  return kept.length > max ? kept.slice(-max) : kept
}

export interface EventHistory {
  /** Keeps the event, stamped with when it happened. Each of a session's is later than the one
   *  before it, if by a fraction of a millisecond: a page that reconnects knows by it what it has */
  add(event: AgentEvent, at: number): AgentEvent
  of(sessionId: string): readonly AgentEvent[]
  forget(sessionId: string): void
  /** Forgets the sessions not followed that nothing has come from since */
  prune(isFollowed: (sessionId: string) => boolean, before: number): void
}

export function createEventHistory(max = MAX_EVENTS): EventHistory {
  const bySession = new Map<string, AgentEvent[]>()
  return {
    add(event, at) {
      if (!event.sessionId) return { ...event, at }
      const events = bySession.get(event.sessionId) ?? []
      const last = events.at(-1)?.at ?? 0
      const stamped = { ...event, at: at > last ? at : last + 0.001 }
      // A block arrives again as it grows, whole each time: only its latest text is worth keeping
      const { streamId } = event.payload
      if (typeof streamId === 'string') {
        const from = Math.max(0, events.length - STREAM_LOOKBACK)
        const earlier = events.slice(from).findLastIndex(e => e.payload.streamId === streamId)
        if (earlier >= 0) events.splice(from + earlier, 1)
      }
      events.push(stamped)
      bySession.set(event.sessionId, events.length > max + TRIM_SLACK ? trimEvents(events, max) : events)
      return stamped
    },
    of: sessionId => bySession.get(sessionId) ?? [],
    forget(sessionId) { bySession.delete(sessionId) },
    prune(isFollowed, before) {
      for (const [id, events] of bySession) if (!isFollowed(id) && (events.at(-1)?.at ?? 0) < before) bySession.delete(id)
    },
  }
}
