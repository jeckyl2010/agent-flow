/**
 * What the relay sends the web app over SSE (scripts/relay.ts).
 *
 * AgentEvent and SessionInfo mirror core/src/protocol.ts and are kept separate to avoid
 * cross-project imports. When updating these, also update the definitions there.
 */

export interface AgentEvent {
  time: number
  type: string
  payload: Record<string, unknown>
  sessionId?: string
  /** When it happened, ms since 1970: each of a session's is later than the one before it */
  at?: number
}

export interface SessionInfo {
  id: string
  label: string
  status: 'active' | 'completed'
  startTime: number
  lastActivityTime: number
  /** What it was asked first, longer than the label */
  title?: string
  /** The folder it runs in, and the project that folder belongs to */
  cwd?: string
  project?: string
}

export type RelayMessage =
  | { type: 'agent-event'; event: AgentEvent }
  | { type: 'agent-event-batch'; events: AgentEvent[] }
  | { type: 'session-list'; sessions: SessionInfo[] }
  | { type: 'session-started'; session: SessionInfo }
  | { type: 'session-ended'; sessionId: string }
  | ({ type: 'session-updated'; sessionId: string; label: string } & Pick<SessionInfo, 'title' | 'cwd' | 'project'>)
  /** Nothing has happened in it for hours: the relay let go of it */
  | { type: 'session-removed'; sessionId: string }
