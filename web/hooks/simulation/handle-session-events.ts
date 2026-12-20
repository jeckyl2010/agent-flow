import { interruptionLabel, parseInterruption, waitingForOf, type Agent, type RateLimit, type SessionResume } from '@/lib/agent-types'
import { COLORS } from '@/lib/colors'
import { compactionLabel, foldCompaction } from '@/lib/compaction'
import { asString, asNumber, asBoolean } from './types'
import type { MutableEventState } from './process-event'

/** Compactions kept per agent for the wormhole log */
const MAX_COMPACTIONS = 50
/** Messages kept per agent: one in flight is drawn for a few seconds */
const MAX_SENT_MESSAGES = 8

const optNumber = (v: unknown) => (typeof v === 'number' ? v : undefined)
const optString = (v: unknown) => (typeof v === 'string' && v ? v : undefined)

export function findMain(agents: Map<string, Agent>): Agent | undefined {
  for (const a of agents.values()) if (a.isMain) return a
  return undefined
}

export function addMarker(state: MutableEventState, agent: Agent, time: number, label: string, color: string): void {
  const entry = state.timelineEntries.get(agent.id)
  if (entry) state.timelineEntries.set(agent.id, { ...entry, markers: [...(entry.markers ?? []), { time, label, color }] })
}

/**
 * A context compaction: from the bridge mod as it starts and as it ends (or is skipped), from a
 * transcript once it ended. The context drops to what it left; the wormhole is drawn from this.
 */
export function handleContextCompaction(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
): void {
  const agent = state.agents.get(asString(payload.agent))
  if (!agent) return
  const list = foldCompaction(agent.compactions ?? [], payload, currentTime)
  if (!list) return
  const isHistory = asBoolean(payload.isHistory)

  const latest = list.at(-1)!
  const updates: Partial<Agent> = { compactions: list.slice(-MAX_COMPACTIONS) }
  // What the next request starts from; a compaction from before keeps the fill read since
  if (latest.phase === 'done' && !isHistory && latest.tokensAfter !== undefined) updates.tokensUsed = latest.tokensAfter
  state.agents.set(agent.id, { ...agent, ...updates })

  if (!isHistory && latest.phase !== 'running') {
    addMarker(state, agent, currentTime, latest.phase === 'skipped' ? 'compaction skipped' : `⟲ ${compactionLabel(latest)}`, COLORS.wormholeGlow)
  }
}

/** The main conversation as Claude Code measured it: the real context window, where it compacts,
 *  and how much of each rate-limit window the account has used */
export function handleSessionMeasure(
  payload: Record<string, unknown>,
  state: MutableEventState,
): void {
  const main = findMain(state.agents)
  if (!main) return
  const window = asNumber(payload.contextWindow)
  const rateLimits = Array.isArray(payload.rateLimits)
    ? (payload.rateLimits as RateLimit[]).filter(r => typeof r?.kind === 'string' && typeof r.percentUsed === 'number')
    : main.rateLimits
  const autoCompact = typeof payload.autoCompact === 'boolean' ? payload.autoCompact : main.autoCompact
  state.agents.set(main.id, {
    ...main,
    ...(window > 0 ? { tokensMax: window, ...(main.model ? { measuredWindow: { model: main.model, size: window } } : {}) } : {}),
    // Where auto-compaction is off there is no point it compacts at
    compactThreshold: autoCompact === false ? undefined : optNumber(payload.compactThreshold) ?? main.compactThreshold,
    idleCompactMin: optNumber(payload.idleCompactMin) ?? main.idleCompactMin,
    idleCompaction: typeof payload.idleCompaction === 'boolean' ? payload.idleCompaction : main.idleCompaction,
    autoCompact,
    rateLimits,
  })
  // Nor does a subagent's own (autoCompactWindow): DISABLE_COMPACT holds for them too (2.1.311)
  if (autoCompact === false) {
    for (const a of state.agents.values()) {
      if (!a.isMain && a.compactThreshold) state.agents.set(a.id, { ...a, compactThreshold: undefined })
    }
  }
}

/** A conversation resumed (or forked) from an earlier one: how long it sat, and what its first
 *  request writes to the prompt cache again where it lapsed, as Claude Code estimated it */
export function handleSessionResume(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
): void {
  const main = findMain(state.agents)
  const idleSeconds = optNumber(payload.idleSeconds)
  if (!main || idleSeconds === undefined) return
  const resume: SessionResume = {
    time: currentTime,
    source: payload.source === 'fork' ? 'fork' : 'resume',
    idleSeconds,
    contextTokens: optNumber(payload.contextTokens),
    cacheExpired: typeof payload.cacheExpired === 'boolean' ? payload.cacheExpired : undefined,
    estimatedUsd: optNumber(payload.estimatedUsd),
  }
  state.agents.set(main.id, { ...main, resume })
  addMarker(state, main, currentTime, resume.source === 'fork' ? 'forked' : 'resumed', COLORS.complete)
}

/** An interrupt ended the main conversation's turn (2.1.335): who stopped it, why and from where */
export function handleTurnInterrupted(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
): void {
  const main = findMain(state.agents)
  if (!main) return
  const interruption = parseInterruption(payload, currentTime)
  state.agents.set(main.id, { ...main, interruption, waitingFor: undefined })
  addMarker(state, main, currentTime, interruptionLabel(interruption), COLORS.paused)
}

/** What the session is doing, as the engine records it (2.1.333): while it waits on you, on what */
export function handleSessionState(payload: Record<string, unknown>, state: MutableEventState): void {
  const main = findMain(state.agents)
  if (!main) return
  const waitingFor = waitingForOf(payload)
  if (waitingFor !== main.waitingFor) state.agents.set(main.id, { ...main, waitingFor })
}

/** A message one agent sent another (SendMessage): drawn from the sender to the recipient */
export function handleAgentMessage(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
): void {
  const from = state.agents.get(asString(payload.from))
  const to = asString(payload.to)
  if (!from || !state.agents.has(to) || to === from.id) return
  const sent = [...(from.sentMessages ?? []), { to, time: currentTime, text: asString(payload.text) }]
  state.agents.set(from.id, { ...from, sentMessages: sent.slice(-MAX_SENT_MESSAGES) })
}

/** A turn that ended without an answer: the model refused, or an API error ended it */
export function handleTurnFailed(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
): void {
  const agent = state.agents.get(asString(payload.agent))
  if (!agent) return
  const reason = payload.reason === 'refusal' ? 'refusal' : 'error'
  state.agents.set(agent.id, {
    ...agent,
    failure: { reason, time: currentTime, category: optString(payload.category), explanation: optString(payload.explanation) },
  })
  addMarker(state, agent, currentTime, reason === 'refusal' ? 'refused' : 'API error', COLORS.error)
}
