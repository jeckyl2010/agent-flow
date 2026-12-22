import type { InferenceSite } from './inference-zone'

// Agent Visualizer Types — Holographic Edition v2
// Now with actual information visibility

export type AgentState = 'idle' | 'thinking' | 'tool_calling' | 'complete' | 'error' | 'paused' | 'waiting_permission'

// Context window composition — the key insight
export interface ContextBreakdown {
  systemPrompt: number   // fixed cost, always there
  userMessages: number   // user input
  toolResults: number    // the expensive ones — file contents, search results
  reasoning: number      // the agent's own thinking
  subagentResults: number // results from child agents
}

/** Where a workflow script's agent stands: its run, and its place among the run's agents from 1 */
export interface WorkflowPlace {
  runId: string
  index: number
  /** How the run stands when it didn't simply run on: `paused` (to be resumed under the same run)
   *  or stopped (`killed`), `failed`, `completed`, from its task notification (2.1.321) */
  status?: string
}

export interface Agent {
  id: string
  name: string
  state: AgentState
  parentId: string | null
  tokensUsed: number
  /** tokensUsed is the API's own count (the agent-flow-bridge mod), not an estimate from the transcript */
  isTokensMeasured?: boolean
  tokensMax: number
  /** The context window Claude Code named for its model (a hook since 2.1.345, or the bridge mod),
   *  kept while the model stays: tokensMax is then not the family's guess */
  measuredWindow?: { model: string; size: number }
  contextBreakdown: ContextBreakdown
  toolCalls: number
  timeAlive: number
  x: number
  y: number
  vx: number
  vy: number
  pinned: boolean
  isMain: boolean
  /** A teammate in an agent team: long-lived, idle between the messages it's sent */
  isTeammate?: boolean
  /** An agent a workflow script started: its run, and its place among the run's agents from 1 */
  workflow?: WorkflowPlace
  /** A fork of its parent: it inherits the parent's context and prompt cache */
  isFork?: boolean
  /** A fork: the context it started with, nearly all of it its parent's */
  inheritedTokens?: number
  /** Run in the background: it works on after the turn that started it ends */
  isBackground?: boolean
  /** Its tool calls whose tool held the input read-only, as the bridge mod measured it (2.1.304+) */
  readOnlyCalls?: number
  /** Which agent runtime produced this agent — used to pick the brand logo.
   *  Optional for forward compat with events that don't carry it (defaults to 'claude'). */
  runtime?: 'claude' | 'codex'
  /** Model ID last reported for this agent (agent_spawn / model_detected).
   *  Drives context-window sizing and the per-family cost rate. */
  model?: string
  currentTool?: string
  /** While waiting for permission: what for, e.g. "Bash: rm -rf node_modules", when the hook said */
  pendingPermission?: string
  task?: string
  spawnTime: number
  completeTime?: number
  opacity: number
  scale: number
  /** Queued text bubbles shown on canvas — newest pushed to end */
  messageBubbles: MessageBubble[]
  /** What the API measured for this agent's model requests, summed (the agent-flow-bridge mod) */
  spend?: AgentSpend
  /** The agent's latest model requests, newest last: the heartbeat drawn around its node */
  recentSteps?: ModelStepPulse[]
  /** The main agent: what the whole session has cost, as Claude Code's /cost totals it */
  sessionCostUsd?: number
  /** The model and effort its latest request ran with, as the bridge mod measured it */
  modelTag?: ModelTag
  /** Its context's compactions, oldest first: those from before Agent Flow watched, and each since,
   *  running while Claude Code summarizes */
  compactions?: Compaction[]
  /** The fill at which Claude Code compacts its context: the main agent's as the engine measured
   *  it, a subagent's as its agent file's autoCompactWindow sets it (2.1.296+) */
  compactThreshold?: number
  /** The main agent: the context idle compaction needs, where CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS
   *  changed it from 200K, as the bridge mod read it */
  idleCompactMin?: number
  /** The main agent: false where idle compaction won't run (outside the terminal, or turned off in
   *  settings.json) */
  idleCompaction?: boolean
  /** The main agent: false where auto-compaction won't run (turned off in the settings, or all
   *  compaction by DISABLE_COMPACT): the context fills to the window's edge */
  autoCompact?: boolean
  /** The main agent: the earlier conversation it resumed, where Claude Code said */
  resume?: SessionResume
  /** The main agent: the account's rate-limit windows, as the latest response reported them */
  rateLimits?: RateLimit[]
  /** Messages it sent other agents lately (SendMessage), newest last */
  sentMessages?: AgentMessage[]
  /** While waiting for permission: why it asks, when the bridge mod said (a rule, the organization) */
  permissionWhy?: string
  /** Its latest turn that ended without an answer: a refusal or an API error */
  failure?: TurnFailure
  /** How it ended where it didn't run to its end (the bridge mod): `stopped`, such as one agent of a
   *  workflow Claude stopped while the run goes on (2.1.333), or `failed` */
  endReason?: 'stopped' | 'failed'
  /** The main agent: its latest turn an interrupt ended, and who stopped it (2.1.335) */
  interruption?: TurnInterruption
  /** The main agent: what the session waits on you for while it does, as the engine records it
   *  (`permission prompt`, `input needed`, `dialog open`...: the bridge mod, 2.1.333) */
  waitingFor?: string
}

/** What the engine says the session waits on while a permission dialog shows (2.1.333) */
export const PERMISSION_PROMPT = 'permission prompt'

/** What the session waits on you for, from a `session_state` event: undefined unless it waits */
export function waitingForOf(payload: Record<string, unknown>): string | undefined {
  if (payload.status !== 'waiting') return undefined
  return typeof payload.waitingFor === 'string' && payload.waitingFor ? payload.waitingFor : 'input needed'
}

/** A `turn_interrupted` event's interruption, its values narrowed to the ones Claude Code sends */
export function parseInterruption(payload: Record<string, unknown>, time: number): TurnInterruption {
  const { source, reason, via } = payload
  return {
    time,
    source: source === 'session' || source === 'system' ? source : 'user',
    reason: reason === 'stop' || reason === 'permission_denied' || reason === 'rewind' ? reason : 'other',
    ...(via === 'terminal' || via === 'client' ? { via } : {}),
  }
}

/** What an interruption's marker says: who stopped the turn, or what did */
export function interruptionLabel(i: { source: string; reason: string }): string {
  if (i.reason === 'rewind') return 'rewound'
  if (i.reason === 'permission_denied') return 'stopped: permission denied'
  return i.source === 'session' ? 'stopped by another session' : i.source === 'system' ? 'stopped by the system' : 'stopped by you'
}

/** A turn an interrupt ended, as Claude Code's Interrupt hook says (2.1.335) */
export interface TurnInterruption {
  time: number
  /** Who stopped it: you, another session's Claude, or the system (a hook, a plugin, a check) */
  source: 'user' | 'session' | 'system'
  /** What ended it: a Stop, a denied permission, a rewind, or something else */
  reason: 'stop' | 'permission_denied' | 'rewind' | 'other'
  /** At this terminal, or a request from an app, a phone, an SDK program or a service */
  via?: 'terminal' | 'client'
}

/** A context compaction: the conversation summarized, and what it is now */
export interface Compaction {
  phase: 'running' | 'done' | 'skipped'
  /** Simulation time it started; a transcript records only its end, so there, when it ended */
  startTime: number
  endTime?: number
  /** `auto` at the threshold, `manual` (/compact), `idle` (a conversation left idle before its cache
   *  lapsed, 2.1.299+) or a plugin's */
  trigger?: string
  tokensBefore?: number
  tokensAfter?: number
  durationMs?: number
  /** When it happened, ISO 8601 */
  at?: string
  /** From before Agent Flow watched: listed, never shown happening */
  isHistory?: boolean
  /** Why it was skipped */
  reason?: string
  /** What the summary itself cost, as the API measured it (the bridge mod), and the model it ran on */
  usage?: StepUsageLike
  model?: string
}

/** A model request's usage, as a compaction's summary reports it */
export interface StepUsageLike {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  /** `fast` when the summary ran in fast mode */
  speed?: 'fast'
}

/** A conversation resumed (or forked) from an earlier one, as Claude Code's SessionStart hook said */
export interface SessionResume {
  /** Simulation time it was resumed */
  time: number
  source: 'resume' | 'fork'
  /** How long it sat, s, since the earlier conversation's last response */
  idleSeconds: number
  /** The context its first request sends again */
  contextTokens?: number
  /** The prompt cache lapsed meanwhile: the first request writes the context to it again */
  cacheExpired?: boolean
  /** Claude Code's estimate of that write, $ */
  estimatedUsd?: number
}

export interface RateLimit {
  /** `five_hour`, `seven_day`, or a gateway's `spend_limit` */
  kind: string
  percentUsed: number
  /** ISO 8601 */
  resetsAt?: string
}

export interface AgentMessage {
  /** The recipient's name */
  to: string
  time: number
  text: string
}

export interface TurnFailure {
  reason: 'refusal' | 'error'
  time: number
  category?: string
  explanation?: string
}

export interface ModelTag {
  model: string
  /** `low` … `max`, or a number */
  effort?: string
  /** Simulation time the tag last changed (or first appeared): its decode animation runs from here */
  changedAt: number
  /** What the tag read before the change; absent when it first appeared */
  previousLabel?: string
}

export interface AgentSpend {
  /** $, priced per model from each request's usage */
  cost: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  steps: number
  /** Output and requests per model: an agent can switch models, and each model's requests cost
   *  their own energy. Absent where usage arrived without the breakdown */
  byModel?: ModelOutput[]
  /** The share of the latest request's input the prompt cache served, 0 to 1 */
  lastCacheHit?: number
  /** Every request the agent made is counted: it was watched from its start */
  isComplete: boolean
  /** Where its requests ran (Anthropic's API, or Bedrock or Vertex and a region), as the bridge
   *  mod reads Claude Code's setup: the grid its footprint is figured at */
  inference?: InferenceSite
}

export interface ModelOutput {
  model: string
  output: number
  requests: number
}

/** One model request, as the heartbeat shows it */
export interface ModelStepPulse {
  /** Simulation time it was reported */
  time: number
  outputTokens: number
  /** Why the model stopped: `tool_use`, `end_turn`, `max_tokens`, `compaction`, `refusal`, … */
  stopReason: string
  cost: number
  /** The request's effort, `low` … `max`: higher effort sends more echo rings */
  effort?: string
}

export interface MessageBubble {
  text: string
  time: number
  role: 'assistant' | 'thinking' | 'user'
  /** The streamed block this bubble shows, while its text still grows in place */
  streamId?: string
  /** While streaming: more text is coming; the bubble types out what arrived and shows a cursor */
  isStreaming?: boolean
  /** Characters already shown when the latest text arrived, and when (simulation time): the
   *  typing animation runs from there to the full text */
  revealFrom?: number
  revealAt?: number
  /** Cached bubble dimensions (set during draw, used by hit-detection) */
  _cachedW?: number
  _cachedH?: number
  _cachedLines?: number
  /** Cached word-wrapped lines (avoids re-wrapping every frame) */
  _cachedWrappedLines?: string[]
  _cachedWrappedFont?: string
}

// Rich tool call with actual content
export interface ToolCallNode {
  id: string
  agentId: string
  toolName: string
  state: 'running' | 'complete' | 'error'
  args: string          // human-readable argument summary
  result?: string       // human-readable result summary
  tokenCost?: number    // how many tokens this result consumed
  inputData?: Record<string, unknown>  // rich tool input (diffs, todos, commands)
  errorMessage?: string // error description when state === 'error'
  /** The tool held this input read-only (the bridge mod, 2.1.304+); absent: it couldn't say, or wrote */
  readOnly?: boolean
  /** Refused before it ran (a deny rule, auto mode, a hook, a dialog's No), so it did nothing (the
   *  bridge mod) */
  blocked?: boolean
  /** Refused at an ask no dialog showed for, so nobody was asked (`permissions.denyInsteadOfPrompting`,
   *  2.1.319, or a session nobody can be asked in) */
  unasked?: boolean
  /** A call that returned before its result and goes on in the background as a task: an MCP call
   *  (2.1.319), or a shell command started there or moved there while it ran. It stays `running`
   *  until its task notification ends it, while its agent works on */
  background?: boolean
  taskId?: string
  /** Why a shell command went on in the background: `started` there, `timeout`, `you`... */
  backgroundReason?: string
  /** The call's tool_use_id, where the canvas tells calls apart by it: a Code Mode script and the
   *  calls it made (the bridge mod) */
  toolUseId?: string
  /** A call a Code Mode script made: its REPL call's tool_use_id. It flies out of the script's card */
  script?: string
  /** A Code Mode script's REPL call: how many calls it has made so far */
  scriptCalls?: number
  /** A Code Mode script's REPL call: the tools it called, as its result lists them */
  toolsUsed?: string[]
  x: number
  y: number
  startTime: number
  completeTime?: number // when the tool call completed (for minimum display duration)
  opacity: number
}

// Discovery — something the agent found and "pinned"
export interface Discovery {
  id: string
  agentId: string
  type: 'file' | 'pattern' | 'finding' | 'code'
  label: string
  content: string       // short preview
  x: number
  y: number
  targetX: number       // final resting position (discovery animates from tool call → target)
  targetY: number
  opacity: number
  timestamp: number
}

// File attention tracking
export interface FileAttention {
  path: string
  reads: number
  edits: number
  totalTokens: number   // how much context this file consumed
  lastAccessed: number
  agents: string[]      // which agents touched this file
}

// Timeline entry for Gantt view
export interface TimelineEntry {
  id: string
  agentId: string
  agentName: string
  startTime: number
  endTime?: number
  blocks: TimelineBlock[]
  /** Moments the agent's model or effort changed */
  markers?: TimelineMarker[]
}

export interface TimelineMarker {
  time: number
  label: string
  color: string
}

export interface TimelineBlock {
  id: string
  type: 'thinking' | 'tool_call' | 'idle' | 'complete'
  startTime: number
  endTime?: number
  label: string
  color: string
}

export interface TimelineEvent {
  id: string
  type: 'thinking' | 'tool_call' | 'tool_result' | 'message' | 'error' | 'branch'
  label: string
  timestamp: number
  duration?: number
  nodeId?: string
}

export interface Edge {
  id: string
  from: string
  to: string
  type: 'parent-child' | 'tool'
  opacity: number
}

export interface Particle {
  id: string
  edgeId: string
  progress: number
  type: 'dispatch' | 'return' | 'tool_call' | 'tool_return' | 'message'
  color: string
  size: number
  trailLength: number
  label?: string        // what's flowing (e.g., "auth.ts 142 lines")
}

/** Claude Code's own plumbing, not the agent's work: a subagent handing its answer back */
export const HIDDEN_TOOLS = new Set(['SubagentHandback'])

export interface SimulationEvent {
  time: number
  type:
    | 'agent_spawn'
    | 'agent_complete'
    | 'agent_idle'
    | 'agent_status'
    | 'message'
    | 'context_update'
    | 'model_detected'
    | 'model_step'
    | 'tool_call_start'
    | 'tool_call_end'
    | 'subagent_dispatch'
    | 'subagent_return'
    | 'permission_requested'
    | 'context_compaction'
    | 'session_measure'
    | 'session_resume'
    | 'agent_message'
    | 'turn_failed'
    | 'tool_background_end'
    | 'workflow_status'
    | 'background_tasks'
    | 'turn_interrupted'
    | 'session_state'
  payload: Record<string, unknown>
  sessionId?: string
}

export interface DepthParticle {
  x: number
  y: number
  size: number
  brightness: number
  speed: number
  depth: number
}

// ─── Layout Constants ────────────────────────────────────────────────────────

export const NODE = {
  radiusMain: 28,
  radiusSub: 20,
} as const

export const CARD = {
  detail: { width: 240, height: 200 },

  chat: { width: 300, maxHeight: 360, messagesMinHeight: 100, messagesMaxHeight: 240 },
  transcript: { width: 380 },
  margin: 8,
  offsetX: 40,     // horizontal offset from agent to detail card
  offsetY: -80,    // vertical offset from agent to detail card
} as const

export const Z = {
  info: 10,
  /** The time horizon view: over the canvas, under the bars and panels */
  horizon: 30,
  sidePanel: 40,
  topBar: 45,
  controlBar: 50,
  chatPanel: 50,
  transcriptPanel: 60,
  detailCard: 100,
  contextMenu: 200,
} as const

// ─── Animation Constants ─────────────────────────────────────────────────────

export const TIMING = {
  controlBarHideMs: 3000,
  glassAnimMs: 200,
  contextMenuDelayMs: 50,
  chatFocusDelayMs: 300,
  autoPlayDelayMs: 500,
  resumeLiveDelayMs: 20,
  seekCompleteDelayMs: 50,
  livePulseMs: 1000,
} as const

/** The share of the way to go in this long, at a pace set as a share per frame of 60 a second */
export const easeOver = (perFrame: number, seconds: number): number => 1 - (1 - perFrame) ** (seconds * 60)

export const ANIM = {
  inertiaDecay: 0.94,
  inertiaThreshold: 0.5,
  dragLerp: 0.25,
  autoFitLerp: 0.06,
  dragThresholdPx: 5,
  viewportPadding: 120,
  breathe: {
    thinkingSpeed: 2, thinkingAmp: 0.03,
    idleSpeed: 0.7, idleAmp: 0.015,
  },
  scanline: { thinking: 40, normal: 15 },
  orbitSpeed: 1.5,
  pulseSpeed: 4,
} as const

export const FX = {
  spawnDuration: 0.8,
  completeDuration: 1.0,
  shatterDuration: 0.8,
  shatterCount: 12,
  shatterSpeed: { min: 30, range: 60 },
  shatterSize: { min: 1, range: 2 },
  trailSegments: 8,
} as const

export const BEAM = {
  curvature: 0.15,
  cp1: 0.33,
  cp2: 0.66,
  segments: 16,
  parentChild: { startW: 3, endW: 1 },
  tool: { startW: 1.5, endW: 0.5 },
  glowExtra: { startW: 3, endW: 1, alpha: 0.08 },
  idleAlpha: 0.08,
  activeAlpha: 0.3,
  wobble: { amp: 3, freq: 10, timeFreq: 3, trailOffset: 0.15 },
} as const

export const TETHER = {
  alpha: 0.7,
  strokeAlpha: '80',
  lineWidth: 1,
  dash: [6, 4] as number[],
  dotRadius: 3,
  curveOffset: 20,
} as const

// ─── Popup Dimensions ───────────────────────────────────────────────────────

export const POPUP = {
  tool: { width: 320, estimatedHeight: 200 },
  discovery: { width: 300, estimatedHeight: 160 },
  controlBarMaxWidth: 680,
} as const

/** Whether a subagent finishes with its parent: a main turn's end isn't its background agents',
 *  which work on and say when they end. The session's end is everyone's */
export function endsWithParent(child: Pick<Agent, 'isBackground'>, isSessionEnd: boolean): boolean {
  return isSessionEnd || !child.isBackground
}

// Default empty context breakdown
export function emptyContextBreakdown(): ContextBreakdown {
  return { systemPrompt: 0, userMessages: 0, toolResults: 0, reasoning: 0, subagentResults: 0 }
}
