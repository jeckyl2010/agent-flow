/**
 * Every session at a glance: what each is doing, and whether it needs you. A small summary per
 * session, folded from the same events the canvas plays in full for the one you look at.
 */
import type { Agent } from './agent-types'
import type { AgentEvent, SessionInfo } from './bridge-types'
import { asUsage, spendAfter } from './agent-spend'
import { cacheHitRatio } from './model-pricing'
import { agentWindow, contextWindowSize } from './context-window'
import { sessionCosts, type CostFigure } from './session-costs'

/**
 * How much a session wants from you, most first:
 * - `needs`: it waits on your answer or your permission
 * - `done`: its turn ended: your move, when you like
 * - `maybe`: a tool went quiet, which a permission dialog and a slow command both look like
 * - `working`: it is busy by itself
 * - `idle`: nothing has happened for a while
 */
export type SkyStatus = 'needs' | 'done' | 'maybe' | 'working' | 'idle'

type SkyAgent = Pick<Agent, 'id' | 'isMain' | 'tokensUsed' | 'isTokensMeasured' | 'tokensMax' | 'measuredWindow' | 'model' | 'spend' | 'sessionCostUsd' | 'isBackground' | 'isTeammate'> & {
  isBusy: boolean
  /** The call it is on: `Bash: pnpm test` */
  tool?: string
}

interface Wait {
  agent: string
  /** What for: `Bash: git push`, `A question for you` */
  what: string
  tool?: string
  since: number
  isGuess: boolean
}

export interface SkySession {
  id: string
  /** As the relay describes it. Without, it isn't shown: known from a hook alone, or closed by you */
  info?: SessionInfo
  agents: Map<string, SkyAgent>
  wait?: Wait
  turn: 'working' | 'done' | 'idle'
  /** When the turn got there, ms since 1970 */
  turnAt: number
  /** Why the turn ended, where not with an answer */
  note?: string
  lastAt: number
  /** Events lately, fading with time: `energyNow` reads it */
  energy: number
  /** Files it changed, by full path, and when last */
  edits: Map<string, number>
}

/** Tools that are a question to you: the session waits until you answer */
const ASKS: Record<string, string> = { AskUserQuestion: 'A question for you', ExitPlanMode: 'A plan to approve' }
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch'])

/** A turn's last lines can reach us from the transcript just after the hook that ended it */
const TURN_END_GRACE_MS = 4000
/** What an agent does this long after it asked shows it was answered; sooner, it may be what led up to it */
const ANSWERED_AFTER_MS = 3000
const ENERGY_FADE_MS = 15_000
/** Two sessions changing one file within this time of each other may undo each other's work */
const CLASH_WINDOW_MS = 30 * 60_000

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown) => (typeof v === 'number' ? v : undefined)

export function createSkySession(id: string, at: number): SkySession {
  return { id, agents: new Map(), turn: 'idle', turnAt: at, lastAt: at, energy: 0, edits: new Map() }
}

/** What it certainly waits on you for, a guess left out */
export const realWait = (s: SkySession): Wait | undefined => (s.wait && !s.wait.isGuess ? s.wait : undefined)

/** Folds one event into the session it belongs to (in place: there are many, and one reader) */
export function applySkyEvent(s: SkySession, event: AgentEvent): void {
  const p = event.payload
  const at = event.at ?? Date.now()
  const name = str(p.agent) ?? str(p.name) ?? str(p.child)
  const agent = name === undefined ? undefined : s.agents.get(name)

  switch (event.type) {
    // Figures, not activity
    case 'context_update': {
      const tokens = num(p.tokens)
      if (!agent || tokens === undefined || (agent.isTokensMeasured && p.isMeasured !== true)) return
      agent.tokensUsed = tokens
      agent.isTokensMeasured ||= p.isMeasured === true
      agent.tokensMax = num(p.tokensMax) || agent.tokensMax
      return
    }
    case 'model_detected':
      if (agent && str(p.model)) setModel(agent, str(p.model)!, num(p.contextWindow))
      return
    case 'session_measure': {
      const main = mainAgent(s)
      const size = num(p.contextWindow)
      if (main && size) {
        main.tokensMax = size
        if (main.model) main.measuredWindow = { model: main.model, size }
      }
      return
    }

    case 'agent_spawn': {
      if (!name) return
      const isMain = p.isMain === true
      const known = agent ?? { id: name, isMain, tokensUsed: 0, tokensMax: contextWindowSize(undefined), isBusy: false }
      if (str(p.model)) setModel(known, str(p.model)!)
      if (p.background === true) known.isBackground = true
      if (p.isTeammate === true) known.isTeammate = true
      // The main agent is there from the start; its first request or your prompt sets it to work
      known.isBusy = !isMain
      s.agents.set(name, known)
      if (!isMain) touch(s, at)
      return
    }
    case 'subagent_return':
      endAgent(s, str(p.child))
      return
    case 'agent_complete':
      if (agent?.isMain === false) { endAgent(s, name); return }
      if (p.inactive === true) goQuiet(s, at)
      else if (p.sessionEnd === true) {
        goQuiet(s, at)
        s.wait = s.note = undefined
        s.turn = 'idle'
      }
      else endTurn(s, at)
      return
    case 'agent_idle':
      // Only takes a guessed wait back
      if (p.isGuess === true) {
        if (s.wait?.isGuess && s.wait.agent === name) s.wait = undefined
      } else if (agent?.isMain === false) agent.isBusy = false
      else endTurn(s, at)
      return
    case 'turn_interrupted':
      endTurn(s, at, 'Interrupted')
      return
    case 'turn_failed':
      if (agent?.isMain !== false) endTurn(s, at, p.reason === 'refusal' ? 'Refused' : 'API error')
      return
    case 'session_state':
      if (p.status === 'waiting') {
        // The request itself, where it came first, says more than the engine's `permission prompt`
        if (!realWait(s)) s.wait = { agent: mainAgent(s)?.id ?? '', what: capitalized(str(p.waitingFor) ?? 'input needed'), since: at, isGuess: false }
        touch(s, at)
      } else {
        s.wait = undefined
        if (p.status === 'busy') { startTurn(s, at); touch(s, at) } else if (s.turn === 'working') endTurn(s, at)
      }
      return

    case 'permission_requested': {
      const isGuess = p.isGuess === true
      const known = realWait(s)
      if (isGuess && known) return
      s.wait = {
        agent: name ?? '', tool: str(p.tool), isGuess,
        what: isGuess ? agent?.tool ?? 'A tool gone quiet' : str(p.message) ?? 'Permission needed',
        since: known?.since ?? at,
      }
      touch(s, at)
      return
    }
    case 'context_compaction':
      if (agent && p.phase !== 'start' && p.isHistory !== true && num(p.tokensAfter) !== undefined) agent.tokensUsed = num(p.tokensAfter)!
      if (p.isHistory !== true) touch(s, at)
      return

    case 'message':
      if (p.role === 'user' && agent?.isMain !== false) {
        s.wait = undefined
        s.turnAt = at
        s.turn = 'working'
        s.note = undefined
      } else progress(s, agent, at)
      touch(s, at)
      return
    case 'model_step': {
      const usage = asUsage(p.usage)
      if (agent && usage) {
        const model = str(p.model) ?? agent.model
        agent.spend = { ...spendAfter(agent.spend, p, usage, model), lastCacheHit: cacheHitRatio(usage) }
        const main = mainAgent(s)
        if (main && num(p.sessionCostUsd) !== undefined) main.sessionCostUsd = num(p.sessionCostUsd)
      }
      progress(s, agent, at)
      touch(s, at)
      return
    }
    case 'tool_call_start': {
      const tool = str(p.tool)
      if (!tool) return
      progress(s, agent, at)
      if (agent) agent.tool = str(p.args) ? `${tool}: ${str(p.args)}` : tool
      if (ASKS[tool] && !realWait(s)) s.wait = { agent: name ?? '', tool, what: ASKS[tool], since: at, isGuess: false }
      const path = str(p.filePath) ?? str((p.inputData as Record<string, unknown> | undefined)?.file_path)
      if (path && EDIT_TOOLS.has(tool)) s.edits.set(path, at)
      touch(s, at)
      return
    }
    case 'tool_call_end':
      if (agent) agent.tool = undefined
      // Its own call's end answers a wait; another's, run beside it, doesn't
      if (s.wait?.agent === name && s.wait?.tool === p.tool) s.wait = undefined
      touch(s, at)
      return
    case 'agent_message':
      touch(s, at)
      return
  }
}

function setModel(agent: SkyAgent, model: string, window?: number): void {
  Object.assign(agent, { model, ...agentWindow(model, window, agent.measuredWindow, contextWindowSize(model)) })
}

function touch(s: SkySession, at: number): void {
  s.energy = energyNow(s, at) + 1
  s.lastAt = Math.max(s.lastAt, at)
}

/** An agent got on with it: whatever it waited on is answered, and its turn runs */
function progress(s: SkySession, agent: SkyAgent | undefined, at: number): void {
  if (s.wait && s.wait.agent === agent?.id && (s.wait.isGuess || at - s.wait.since > ANSWERED_AFTER_MS)) s.wait = undefined
  if (agent && !agent.isMain) { agent.isBusy = true; return }
  startTurn(s, at)
}

function startTurn(s: SkySession, at: number): void {
  if (s.turn === 'working' || (s.turn === 'done' && at - s.turnAt < TURN_END_GRACE_MS)) return
  s.turn = 'working'
  s.turnAt = at
  s.note = undefined
}

function endTurn(s: SkySession, at: number, note?: string): void {
  s.wait = undefined
  // Hook and transcript both say so: the first one's time stands
  if (s.turn !== 'done') s.turnAt = at
  s.turn = 'done'
  s.note = note ?? s.note
  s.lastAt = Math.max(s.lastAt, at)
  for (const a of s.agents.values()) {
    a.tool = undefined
    if (!a.isBackground && !a.isTeammate) a.isBusy = false
  }
}

/** Nothing heard for minutes, or the session closed. A real wait for you outlasts the quiet */
function goQuiet(s: SkySession, at: number): void {
  if (s.wait?.isGuess) s.wait = undefined
  if (s.turn === 'working') { s.turn = 'idle'; s.turnAt = at }
  for (const a of s.agents.values()) a.isBusy = false
}

function endAgent(s: SkySession, name: string | undefined): void {
  const agent = name === undefined ? undefined : s.agents.get(name)
  if (!agent) return
  agent.isBusy = false
  agent.tool = undefined
  if (s.wait?.agent === name) s.wait = undefined
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

function mainAgent(s: SkySession): SkyAgent | undefined {
  for (const a of s.agents.values()) if (a.isMain) return a
  return undefined
}

// ─── Reading it ──────────────────────────────────────────────────────────────

/** A turn that ended this long ago is no news any more */
export const DONE_FADES_MS = 20 * 60_000

export function skyStatus(s: SkySession, now: number): SkyStatus {
  if (s.wait) return s.wait.isGuess ? 'maybe' : 'needs'
  if (s.turn === 'working') return 'working'
  for (const a of s.agents.values()) if (!a.isMain && a.isBusy) return 'working'
  return s.turn === 'done' && now - s.turnAt < DONE_FADES_MS ? 'done' : 'idle'
}

export function energyNow(s: Pick<SkySession, 'energy' | 'lastAt'>, now: number): number {
  return s.energy * Math.exp(-Math.max(0, now - s.lastAt) / ENERGY_FADE_MS)
}

/** One session as the sky shows it */
export interface Star {
  id: string
  title: string
  project: string
  status: SkyStatus
  /** Since when it has that status, ms since 1970 */
  since: number
  /** What it is on, or waits on you for */
  detail: string
  /** The subagents at work */
  moons: string[]
  /** How full the main agent's context is, 0 to 1 */
  context: number
  cost: CostFigure
  energy: number
  lastAt: number
}

export function toStar(s: SkySession, now: number): Star {
  const main = mainAgent(s)
  const status = skyStatus(s, now)
  const moons = [...s.agents.values()].filter(a => !a.isMain && a.isBusy)
  const working = main?.tool ?? moons.find(a => a.tool)?.tool ?? 'Thinking'
  return {
    id: s.id,
    title: s.info?.title ?? s.info?.label ?? `Session ${s.id.slice(0, 8)}`,
    project: s.info?.project ?? 'elsewhere',
    status,
    since: s.wait?.since ?? (status === 'idle' ? s.lastAt : s.turnAt),
    detail: s.wait?.what ?? (status === 'working' ? working : s.note ?? (status === 'done' ? 'Your turn' : 'Quiet')),
    moons: moons.map(a => a.id),
    context: main && main.tokensMax > 0 ? Math.min(1, main.tokensUsed / main.tokensMax) : 0,
    cost: sessionCosts(s.agents).total,
    energy: s.energy,
    lastAt: s.lastAt,
  }
}

const URGENCY: SkyStatus[] = ['needs', 'done', 'maybe', 'working', 'idle']

/** The most in need of you first; among those waiting, the longest wait, else the latest news */
export function byUrgency(a: Star, b: Star): number {
  return URGENCY.indexOf(a.status) - URGENCY.indexOf(b.status)
    || (a.status === 'needs' || a.status === 'maybe' ? a.since - b.since : b.since - a.since)
    || a.id.localeCompare(b.id)
}

/** Two sessions at work on the same files */
export interface Clash { a: string; b: string; files: string[] }

export function findClashes(sessions: Iterable<SkySession>, now: number): Clash[] {
  const editors = new Map<string, string[]>()
  for (const s of sessions) {
    for (const [path, at] of s.edits) {
      if (now - at <= CLASH_WINDOW_MS) editors.set(path, [...(editors.get(path) ?? []), s.id])
    }
  }
  const pairs = new Map<string, Clash>()
  for (const [path, ids] of editors) {
    ids.sort()
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const key = `${ids[i]} ${ids[j]}`
      const clash = pairs.get(key) ?? { a: ids[i], b: ids[j], files: [] }
      clash.files.push(path)
      pairs.set(key, clash)
    }
  }
  return [...pairs.values()]
}
