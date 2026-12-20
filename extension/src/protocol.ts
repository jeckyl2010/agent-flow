/**
 * Message protocol between VS Code extension host and webview.
 *
 * Extension → Webview: agent events, state updates, connection status
 * Webview → Extension: user commands (inject, connect/disconnect)
 */

// ─── Agent Event Types (from real agent sessions) ────────────────────────────

export type AgentEventType =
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
  | 'error'

export interface AgentEvent {
  time: number
  type: AgentEventType
  payload: Record<string, unknown>
  sessionId?: string
}

export interface SessionInfo {
  id: string
  label: string
  status: 'active' | 'completed'
  startTime: number
  lastActivityTime: number
}

// ─── Extension → Webview Messages ────────────────────────────────────────────

export type ExtensionToWebviewMessage =
  | { type: 'connection-status'; status: 'connected' | 'disconnected' | 'watching'; source: string }
  | { type: 'agent-event'; event: AgentEvent }
  | { type: 'agent-event-batch'; events: AgentEvent[] }
  | { type: 'reset'; reason: string }
  | { type: 'config'; config: Partial<VisualizerConfig> }
  | { type: 'session-list'; sessions: SessionInfo[] }
  | { type: 'session-started'; session: SessionInfo }
  | { type: 'session-ended'; sessionId: string }
  | { type: 'session-updated'; sessionId: string; label: string }

export interface VisualizerConfig {
  mode: 'live' | 'replay'
  autoPlay: boolean
  showMockData: boolean
  disable1MContext: boolean
  /** CLAUDE_CODE_MAX_CONTEXT_TOKENS: the window of a `claude-` model ID Claude Code doesn't recognize */
  maxContextTokens?: number
}

// ─── Webview → Extension Messages ────────────────────────────────────────────

export type WebviewToExtensionMessage =
  | { type: 'ready' }
  | { type: 'request-connect' }
  | { type: 'request-disconnect' }
  | { type: 'open-file'; filePath: string; line?: number }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }

// ─── Transcript Types (from Claude Code JSONL files) ─────────────────────────

export interface TranscriptEntry {
  sessionId: string
  type: string
  uuid?: string
  message: {
    role: string
    model?: string
    content: Array<TranscriptContentBlock> | string
  }
}

export interface ToolUseBlock {
  type: 'tool_use'
  name: string
  id: string
  input: Record<string, unknown>
}

export interface ToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: string | Array<{ text?: string; type?: string }>
}

export interface ThinkingBlock {
  type: 'thinking'
  thinking: string
}

export interface TextBlock {
  type: 'text'
  text: string
}

export type TranscriptContentBlock =
  | ToolUseBlock
  | ToolResultBlock
  | ThinkingBlock
  | TextBlock
  | { type: string; [key: string]: unknown }

// ─── Shared Helpers ─────────────────────────────────────────────────────────

/** Where a workflow script's agent stands: its run, and its place among the run's agents from 1 */
export interface WorkflowPlace {
  runId: string
  index: number
}

/** Minimal emitter interface used by {@link emitSubagentSpawn}. */
export interface AgentEventEmitter {
  emit(event: AgentEvent, sessionId?: string): void
  elapsed(sessionId?: string): number
}

/**
 * Emit the paired subagent_dispatch + agent_spawn events.
 *
 * This two-event sequence is required every time a subagent is spawned and was
 * previously duplicated in SessionWatcher and TranscriptParser.
 */
export function emitSubagentSpawn(
  emitter: AgentEventEmitter,
  parent: string,
  child: string,
  task: string,
  sessionId?: string,
  { isTeammate = false, workflow, autoCompactWindow, resumed = false, fork = false, background = false }: {
    isTeammate?: boolean; workflow?: WorkflowPlace; autoCompactWindow?: number; resumed?: boolean; fork?: boolean; background?: boolean
  } = {},
): void {
  emitter.emit({
    time: emitter.elapsed(sessionId),
    type: 'subagent_dispatch',
    payload: { parent, child, task },
  }, sessionId)
  emitter.emit({
    time: emitter.elapsed(sessionId),
    type: 'agent_spawn',
    payload: {
      name: child, parent, task, ...(isTeammate ? { isTeammate: true } : {}), ...(workflow ? { workflow } : {}),
      ...(autoCompactWindow ? { autoCompactWindow } : {}),
      // The same agent run again (2.1.299+): a finished subagent resumed, a teammate brought back
      ...(resumed ? { resumed: true } : {}),
      // A fork inherits its parent's context and prompt cache; a background agent works on after
      // the turn that started it ends
      ...(fork ? { fork: true } : {}),
      ...(background ? { background: true } : {}),
    },
  }, sessionId)
}

// ─── Shared Internal Types ───────────────────────────────────────────────────

/** A tool call that has started but not yet received its result */
export interface PendingToolCall {
  name: string
  args: string
  filePath?: string
  /** Asked to run in the background (`run_in_background`), as a dev server or a watch is */
  inBackground?: boolean
  startTime: number
}

// ─── Session Types ──────────────────────────────────────────────────────────

export interface SubagentState {
  watcher: import('fs').FSWatcher | null
  fileSize: number
  /** From the transcript's file name, `agent-<id>.jsonl`, the id the mod knows the agent by */
  agentId?: string
  agentName: string
  pendingToolCalls: Map<string, PendingToolCall>
  seenToolUseIds: Set<string>
  permissionTimer: NodeJS.Timeout | null
  permissionEmitted: boolean
  spawnEmitted: boolean
}

/** State tracked for a single watched Claude Code session */
/** One model request's token usage, as the API reports it */
export interface ModelUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  /** The part of cache_creation_input_tokens written with the 1-hour TTL, which costs more than
   *  the default 5 minutes; absent when the source doesn't break writes down by TTL */
  cache_creation_1h_input_tokens?: number
  /** `fast` for a request that ran in fast mode, billed at a premium (Opus 5.5, Opus 5 and
   *  Opus 4.8, on Anthropic's API); absent at the standard speed */
  speed?: 'fast'
}

/** Whether the API's usage says the request ran in fast mode (`usage.speed`) */
export function isFastUsage(usage: unknown): boolean {
  return usage !== null && typeof usage === 'object' && (usage as { speed?: unknown }).speed === 'fast'
}

/** A prompt (a request's whole input, cache included) longer than this is billed at a model's
 *  long-prompt rate card where it has one (Haiku 5.5); the web's model-pricing.ts has the cards */
export const LONG_PROMPT_TOKENS = 100_000

/** An agent's model requests so far: how many, and their usage summed per model */
export interface UsageTotals {
  steps: number
  /** Usage summed per model, with how many requests each made: the environmental impacts count
   *  a start-up cost per request. `long_prompt` is the part of it whose prompts were longer than
   *  LONG_PROMPT_TOKENS, absent until one is; `fast` the part that ran in fast mode, absent until
   *  one does (transcript-usage.ts pricedPart puts a request in one part at most) */
  byModel: Map<string, ModelUsage & { requests: number; long_prompt?: ModelUsage; fast?: ModelUsage }>
}

export interface WatchedSession {
  sessionId: string
  filePath: string
  fileWatcher: import('fs').FSWatcher | null
  pollTimer: NodeJS.Timeout | null
  fileSize: number
  sessionStartTime: number
  pendingToolCalls: Map<string, PendingToolCall>
  seenToolUseIds: Set<string>
  seenMessageHashes: Set<string>
  sessionDetected: boolean
  sessionCompleted: boolean
  lastActivityTime: number
  inactivityTimer: NodeJS.Timeout | null
  subagentWatchers: Map<string, SubagentState>
  /** Names of subagents already spawned (by transcript parser or file watcher) — prevents duplicate spawns */
  spawnedSubagents: Set<string>
  /** Subagent names currently receiving inline progress events — file watcher skips these */
  inlineProgressAgents: Set<string>
  subagentsDirWatcher: import('fs').FSWatcher | null
  subagentsDir: string | null
  label: string
  labelSet: boolean
  model: string | null
  /** Maps agent names to their last emitted model ID — re-emits on model change */
  modelDetectedAgents: Map<string, string>
  permissionTimer: NodeJS.Timeout | null
  permissionEmitted: boolean
  /** The model requests whose usage the transcript has reported, each counted once: id → the
   *  output tokens counted for it */
  usageOutputs: Map<string, number>
  /** Each agent's model usage as its transcript records it, summed */
  usageTotals: Map<string, UsageTotals>
  contextBreakdown: {
    systemPrompt: number
    userMessages: number
    toolResults: number
    reasoning: number
    subagentResults: number
  }
  /** The main conversation's compactions from before it was watched, oldest first */
  pastCompactions: CompactionRecord[]
  /** The system prompt and tool definitions a request was sent with, in tokens, by the shape's hash:
   *  the `api-request-shape` lines 2.1.300+ transcripts carry */
  requestShapes: Map<string, number>
  /** When the main conversation's latest user or assistant entry was written, ISO 8601 */
  lastEntryAt?: string
  /** What ran the session (`cli` in the terminal, `sdk-ts`, `claude-vscode`...), on which Claude
   *  Code and in which directory, as its transcript's entries say: whether idle compaction can run
   *  there */
  entrypoint?: string
  version?: string
  cwd?: string
  /** The web was told idle compaction won't run, or that it can: told once */
  isIdleCompactionTold?: boolean
}

/** A compaction as the transcript records it (a `compact_boundary` entry) */
export interface CompactionRecord {
  trigger?: string
  tokensBefore?: number
  tokensAfter?: number
  durationMs?: number
  /** When it happened, ISO 8601 */
  at?: string
}

// ─── Claude Settings Types ──────────────────────────────────────────────────

export interface ClaudeHookDef {
  type?: string
  url?: string
  command?: string
  timeout?: number
  /** Command hooks only: Claude Code runs it without waiting for it to finish */
  async?: boolean
}

export interface ClaudeHookEntry {
  hooks?: ClaudeHookDef[]
}

