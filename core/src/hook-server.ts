import * as http from 'http'
import { AgentEvent, emitSubagentSpawn, type ModelUsage, type UsageTotals } from './protocol'
import { addUsage, toModelUsage, totalsPayload } from './transcript-usage'
import {
  ORCHESTRATOR_NAME, PREVIEW_MAX, ARGS_MAX, RESULT_MAX, MESSAGE_MAX, resolveSubagentChildName, workflowAgentName,
  SESSION_ID_DISPLAY, FAILED_RESULT_MAX, HOOK_MAX_BODY_SIZE,
  SUBAGENT_ID_SUFFIX_LENGTH, HOOK_SERVER_HOST, HOOK_SERVER_NOT_STARTED,
  generateSubagentFallbackName,
} from './constants'
import { summarizeInput, summarizeResult, extractFilePath, buildDiscovery } from './tool-summarizer'
import { estimateTokenCost } from './token-estimator'
import { createLogger } from './logger'
import { TypedEventEmitter, type TypedDisposable } from './typed-event-emitter'
import { markModSession, forgetModSession, nameReportedAgent } from './mod-sessions'
import { permissionWhy } from './permission-why'
import { endedShellTasks, hookContextWindow, shellBackground } from './background-calls'

/** The command hooks that name the model and its context window (2.1.345) */
const WINDOW_HOOKS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Stop', 'SubagentStop'])

const log = createLogger('HookServer')

/**
 * Lightweight HTTP server that receives Claude Code hook events.
 *
 * Claude Code hooks POST JSON payloads for events like PreToolUse, PostToolUse,
 * SubagentStart, SubagentStop, SessionStart, Stop, etc.
 *
 * We transform these into AgentEvent format and emit them.
 */

/** Port 0 = let OS assign a random available port */

interface HookPayload {
  session_id: string
  transcript_path?: string
  cwd?: string
  hook_event_name: string
  // PreToolUse / PostToolUse
  tool_name?: string
  tool_input?: Record<string, unknown>
  tool_use_id?: string
  tool_response?: string | { content: string } | Array<{ text?: string }>
  // PostToolUseFailure: the failure is in `error`, not `tool_response`
  error?: string
  is_interrupt?: boolean
  // SubagentStart / SubagentStop
  agent_id?: string
  agent_type?: string
  agent_transcript_path?: string
  // PermissionRequest carries tool_name and tool_input, as PreToolUse does
  /** The most permissive verdict the organization lets the tool reach (mod only): `ask` when its
   *  administrators require an approval */
  ceiling?: string
  /** Why the check asked, and the settings rule that decided (mod only) */
  reason?: string
  rule?: string
  /** The classic hook event, or the setting, whose check asked; `person` where only a person may
   *  answer it, no classifier (mod only, 2.1.304+) */
  hook?: string
  setting?: string
  decider?: string
  /** PostToolUse / PostToolUseFailure (mod only): the tool held this input read-only (2.1.304+) */
  read_only?: boolean
  /** PostToolUseFailure (mod only): the call was refused before it ran, so it did nothing */
  blocked?: boolean
  /** PostToolUseFailure (mod only): refused at an ask no dialog showed for: nobody was asked
   *  (`permissions.denyInsteadOfPrompting`, 2.1.319, or a session nobody can be asked in) */
  unasked?: boolean
  /** PostToolUse (mod only): an MCP call that returned before its result, which goes on in the
   *  background as a task (2.1.319); BackgroundToolEnd brings the result */
  task_id?: string
  /** PreToolUse, PostToolUse and PostToolUseFailure (mod only): the Code Mode script, by its REPL
   *  call's tool_use_id, that made this call */
  script_tool_use_id?: string
  /** PreToolUse, PostToolUse and PostToolUseFailure (mod only): the skill or command whose inline
   *  shell command this is, run as it loads (PreSkillShellCommand, 2.1.332) */
  skill?: string
  /** PostToolUse of a REPL call (mod only): the tools its script called */
  tools_used?: string[]
  /** BackgroundTasks (mod only): what the main conversation left running as its turn ended,
   *  shells, monitors, MCP tasks, subagents and workflows, a workflow's with its run */
  background_tasks?: Array<{ id?: string; type?: string; status?: string; run_id?: string }>
  // BackgroundToolEnd and WorkflowStatus (mod only): how the background task ended, from its
  // notification; WorkflowStatus's run (stopped or paused, 2.1.321) is `workflow_run_id`
  summary?: string
  // Notification
  notification_type?: string
  message?: string
  title?: string
  // Sent by the agent-flow-bridge mod rather than a settings.json command hook
  agent_flow_source?: 'mod'
  // ModelStep (mod only): one model request's model and usage as the API reported them
  model?: string
  usage?: ModelUsage | null
  step?: number
  /** How hard the request asked the model to think: `low` … `max`, or a number */
  effort?: string | number
  /** Where the request ran (mod only): Anthropic's API, or Bedrock or Vertex and a region, and
   *  the gateway's host when it went through one */
  inference?: { platform: string; region?: string; gateway?: string }
  stop_reason?: string | null
  /** What the whole session has cost, as /cost totals it, when the request ended */
  session_cost_usd?: number
  // ModelOutput (mod only): a text or thinking block as it streams, sent again as it grows
  stream_id?: string
  role?: 'assistant' | 'thinking'
  content?: string
  is_final?: boolean
  // SubagentStart (mod only): the task as the Agent tool named it, and the agent whose call started it
  description?: string
  parent_agent_id?: string
  /** A teammate (agent teams), and its name in the team */
  is_teammate?: boolean
  agent_name?: string
  /** A workflow script's agent (2.1.292+): its run, and its place among the run's agents from 1 */
  workflow_run_id?: string
  workflow_agent_index?: number
  /** SubagentStart (mod only): the token count its agent file says it compacts at (2.1.296+) */
  auto_compact_window?: number
  /** SubagentStart (mod only): the agent run again, not a new one: a finished subagent resumed or a
   *  teammate brought back (2.1.299+) */
  resumed?: boolean
  /** SubagentStart (mod only): a fork, which inherits its parent's context and prompt cache, and an
   *  agent run in the background, which works on after the turn that started it ends */
  fork?: boolean
  background?: boolean
  /** SubagentStop (mod only): the report the subagent handed back */
  answer?: string
  /** SubagentStop (command hook): its last reply, or the report it handed back through a tool
   *  (2.1.353) */
  last_assistant_message?: string
  /** PostToolUse (mod only): why a shell command went on in the background (`started`, `timeout`...) */
  background_reason?: string
  /** AgentWindow (mod only): the context window of `model`, as a classic hook named it */
  context_window_size?: number
  // Stop (mod only): what the API said of a refusal that ended the turn
  refusal?: { category: string | null; explanation: string | null }
  // SessionMeasure (mod only): the main conversation's context window, the fill auto-compaction
  // runs at, and the rate-limit windows. On a command hook (2.1.345: tool, permission, Stop and
  // SubagentStop hooks) it is `{ context_window_size }`, the window of the hook's `model`
  context_window?: number | { context_window_size?: number }
  compact_threshold?: number
  /** The context idle compaction needs (CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS), where it isn't 200K */
  idle_compact_min_tokens?: number
  /** False where idle compaction won't run: outside the terminal, or turned off in settings.json */
  idle_compaction?: boolean
  /** False where auto-compaction won't run: turned off in the settings, or by DISABLE_COMPACT */
  auto_compact?: boolean
  rate_limits?: Array<{ kind: string; percentUsed: number; resetsAt?: string }>
  /** The main conversation's prompt cache as the engine keeps it (2.1.333): warm or not, its
   *  lifetime, the time left until it lapses, why it last missed and what a cold start writes */
  prompt_cache?: { is_warm?: boolean; ttl_s?: number; expires_in_s?: number; last_miss_causes?: string[]; recache_tokens?: number }
  // SessionState (mod only, 2.1.333): busy, waiting on the person (and on what) or idle
  waiting_for?: string
  // Interrupt (2.1.335): who stopped the turn (`source`), why (`reason`), and from where
  via?: string
  // SessionStart (a command hook's, on a resume or fork) and SessionResume (mod): how long the
  // conversation sat, its context, and Claude Code's estimate of re-caching it
  source?: string
  seconds_since_last_response?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
  // Compaction (mod only): as it starts, and as it ends or is skipped
  phase?: 'start' | 'end' | 'skipped'
  trigger?: string
  tokens_before?: number
  tokens_after?: number
  duration_ms?: number
  // (and usage, as ModelStep's: what the summary itself cost)
  // AgentMessage (mod only): a message the model sent another agent, and the recipient's agent id
  // (absent for the main agent)
  to_agent_id?: string
  text?: string
  // AgentStatus (mod only): an agent's state as `$.agent.list()` gives it: running, idle, waiting...
  status?: string
  // Generic
  [key: string]: unknown
}

/** What the hook server remembers per session — cleaned up on SessionEnd to prevent unbounded growth */
interface SessionHookState {
  startTime: number
  agentNames: Map<string, string> // agent_id → friendly name
  /** agent_id → the name of the agent that started it, where the mod said */
  agentParents: Map<string, string>
  /** Hooks run async, so a fast tool's PostToolUse can arrive before its PreToolUse. Tracked by
   *  tool_use_id: 'started' once its start is shown, 'ended' once an early end was shown with a
   *  start made up for it, so the late PreToolUse is dropped. Matched pairs are removed. */
  toolUses: Map<string, 'started' | 'ended'>
  /** Once PermissionRequest is seen, the generic permission Notification is redundant — and it
   *  always names the orchestrator, even when a subagent is the one asking. */
  sawPermissionRequest: boolean
  /** The agent-flow-bridge mod reports this session: the command hooks' copies of its events are dropped */
  isModFed: boolean
  /** Each agent's model as last reported (by name), so a change is shown once */
  models: Map<string, string>
  /** Each agent's model and context window as a hook last named them (by name), so a change is
   *  shown once */
  windows: Map<string, string>
  /** Shell commands a command hook saw go on in the background, by task: no task notification
   *  reaches the command hooks, so the Stop hook's list of what still runs ends them, or their
   *  subagent's stop where they end with it */
  shellTasks: Map<string, { agent: string; tool: string; endsWithAgent: boolean }>
  /** Each agent's measured usage so far (by name), per model: sent whole with every request, so
   *  a page that connects late still shows it all */
  usageTotals: Map<string, UsageTotals>
  /** A resume was shown: the command hook and the mod both report it */
  isResumeShown: boolean
}

/** The prompt cache as the web reads it, in the mod's own units: its lifetime and the time left
 *  until it lapses, which the web places on its own clock */
function promptCachePayload(cache: NonNullable<HookPayload['prompt_cache']>): Record<string, unknown> {
  return {
    ttl: cache.ttl_s, isWarm: cache.is_warm, expiresInS: cache.expires_in_s,
    lastMissCauses: cache.last_miss_causes?.slice(0, 8), recacheTokens: cache.recache_tokens,
  }
}

/** The tools a Code Mode script used, as its end lists them (mod only) */
function toolsUsedFields(payload: HookPayload): { toolsUsed?: string[] } {
  return Array.isArray(payload.tools_used) ? { toolsUsed: payload.tools_used.slice(0, TOOLS_USED_MAX) } : {}
}

/** The most tools a Code Mode script's end lists */
const TOOLS_USED_MAX = 20

/** A call's own id and the Code Mode script that made it, for the calls the canvas tells apart by
 *  them: a script's REPL call and the calls it made, which can be many of one tool at once, and a
 *  skill's inline shell command, which runs beside the model's own shell calls. From the mod only:
 *  without it the transcript watcher reports the same calls with no id, and the two must dedup */
function scriptFields(payload: HookPayload): { toolUseId?: string; script?: string } {
  if (payload.agent_flow_source !== 'mod') return {}
  const isOwnCall = payload.tool_name === 'REPL' || !!payload.script_tool_use_id || !!payload.skill
  if (!isOwnCall) return {}
  return {
    ...(payload.tool_use_id ? { toolUseId: payload.tool_use_id } : {}),
    ...(payload.script_tool_use_id ? { script: payload.script_tool_use_id } : {}),
  }
}

export class HookServer implements TypedDisposable {
  private server: http.Server | null = null
  private port: number
  /** Per-session state — cleaned up on SessionEnd/Stop to prevent unbounded growth */
  private sessionState = new Map<string, SessionHookState>()

  private readonly _onEvent = new TypedEventEmitter<AgentEvent>()

  readonly onEvent = this._onEvent.event

  constructor(port?: number) {
    this.port = port ?? 0
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        if (req.method === 'POST') {
          let body = ''
          let oversized = false
          req.on('data', (chunk: Buffer) => {
            if (oversized) return
            body += chunk.toString()
            if (body.length > HOOK_MAX_BODY_SIZE) {
              oversized = true
              body = ''
              log.warn('Request body exceeded size limit, discarding')
            }
          })
          req.on('end', () => {
            if (!oversized) {
              try {
                const parsed: unknown = JSON.parse(body)
                if (!parsed || typeof parsed !== 'object' || !('session_id' in parsed) || !('hook_event_name' in parsed)
                    || typeof (parsed as HookPayload).session_id !== 'string'
                    || typeof (parsed as HookPayload).hook_event_name !== 'string') {
                  log.warn('Invalid hook payload: missing session_id or hook_event_name')
                } else {
                  this.handleHook(parsed as HookPayload)
                }
              } catch (e) {
                log.error('Failed to parse payload:', e)
              }
            }
            // Always return 200 with empty body — we're observing, not blocking.
            // Empty body = "success, no output" per Claude Code docs.
            // Returning JSON (even '{}') triggers schema parsing which can cause issues.
            res.writeHead(200)
            res.end()
          })
        } else {
          res.writeHead(200, { 'Content-Type': 'text/plain' })
          res.end('Agent Visualizer Hook Server')
        }
      })

      this.server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          // Another instance already owns this port — skip instead of incrementing
          // to a port nobody sends to. The session watcher handles all events via JSONL.
          log.info(`Port ${this.port} in use (another instance owns it) — skipping hook server`)
          this.server?.close()
          this.server = null
          resolve(HOOK_SERVER_NOT_STARTED)
        } else {
          reject(err)
        }
      })

      this.server.listen(this.port, HOOK_SERVER_HOST, () => {
        const addr = this.server!.address() as { port: number }
        this.port = addr.port
        log.info(`Listening on http://127.0.0.1:${this.port}`)
        resolve(this.port)
      })
    })
  }

  getPort(): number {
    return this.port
  }

  private getOrCreateSession(sessionId: string): SessionHookState {
    let state = this.sessionState.get(sessionId)
    if (!state) {
      state = { startTime: Date.now(), agentNames: new Map(), agentParents: new Map(), toolUses: new Map(), sawPermissionRequest: false, isModFed: false, models: new Map(), windows: new Map(), shellTasks: new Map(), usageTotals: new Map(), isResumeShown: false }
      this.sessionState.set(sessionId, state)
    }
    return state
  }

  private elapsedSeconds(sessionId?: string): number {
    const startTime = sessionId ? (this.sessionState.get(sessionId)?.startTime ?? Date.now()) : Date.now()
    return (Date.now() - startTime) / 1000
  }

  private handleHook(payload: HookPayload): void {
    const eventName = payload.hook_event_name
    log.debug(eventName, payload.tool_name || payload.agent_type || '')

    if (payload.agent_flow_source === 'mod') {
      this.getOrCreateSession(payload.session_id).isModFed = true
      markModSession(payload.session_id)
    } else if (this.sessionState.get(payload.session_id)?.isModFed) {
      return
    }

    switch (eventName) {
      case 'SessionStart':
        // A subagent's, after it compacted (2.1.326 names it): no session starts
        if (payload.agent_id) break
        this.handleSessionStart(payload)
        this.handleSessionResume(payload)
        break
      case 'SessionResume':
        this.handleSessionResume(payload)
        break
      case 'PreToolUse':
        this.startToolUse(payload)
        break
      case 'PostToolUse':
        this.endsToolUse(payload)
        this.handlePostToolUse(payload)
        break
      case 'PostToolUseFailure':
        this.endsToolUse(payload)
        this.handlePostToolUseFailure(payload)
        break
      case 'PermissionRequest':
        this.handlePermissionRequest(payload)
        break
      case 'SubagentStart':
        this.handleSubagentStart(payload)
        break
      case 'SubagentStop':
        this.handleSubagentStop(payload)
        break
      case 'Notification':
        this.handleNotification(payload)
        break
      case 'Stop':
        this.handleStop(payload)
        break
      case 'SessionEnd':
        this.handleSessionEnd(payload)
        break
      case 'BridgeUnload':
        this.handleBridgeUnload(payload)
        break
      case 'Interrupt':
        this.handleInterrupt(payload)
        break
      case 'SessionState':
        this.handleSessionState(payload)
        break
      case 'ModelStep':
        this.handleModelStep(payload)
        break
      case 'ModelOutput':
        this.handleModelOutput(payload)
        break
      case 'AgentStatus':
        this.handleAgentStatus(payload)
        break
      case 'SessionMeasure':
        this.handleSessionMeasure(payload)
        break
      case 'Compaction':
        this.handleCompaction(payload)
        break
      case 'AgentMessage':
        this.handleAgentMessage(payload)
        break
      case 'BackgroundToolEnd':
        this.handleBackgroundToolEnd(payload)
        break
      case 'BackgroundTasks':
        this.handleBackgroundTasks(payload)
        break
      case 'WorkflowStatus':
        this.handleWorkflowStatus(payload)
        break
      case 'AgentWindow':
        this.handleAgentWindow(payload, payload.context_window_size)
        break
    }
    // A command hook names the model and its context window (2.1.345), a subagent's its own
    if (payload.agent_flow_source !== 'mod' && WINDOW_HOOKS.has(eventName)) {
      this.handleAgentWindow(payload, hookContextWindow(payload.context_window))
    }
  }

  private handleSessionStart(payload: HookPayload): void {
    this.getOrCreateSession(payload.session_id)

    this.emit({
      time: 0,
      type: 'agent_spawn',
      payload: {
        name: ORCHESTRATOR_NAME,
        isMain: true,
        task: `Session ${payload.session_id.slice(0, SESSION_ID_DISPLAY)}`,
      },
    }, payload.session_id)
  }

  /** A conversation resumed (or forked) from an earlier one: how long it sat, the context its first
   *  request sends again, and, where the prompt cache lapsed meanwhile, what Claude Code estimates
   *  re-caching it costs. The command hook's SessionStart says so, and the mod's copy of it */
  private handleSessionResume(payload: HookPayload): void {
    if (payload.source !== 'resume' && payload.source !== 'fork') return
    if (typeof payload.seconds_since_last_response !== 'number') return
    const state = this.getOrCreateSession(payload.session_id)
    if (state.isResumeShown) return
    state.isResumeShown = true
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'session_resume',
      payload: {
        agent: ORCHESTRATOR_NAME,
        source: payload.source,
        idleSeconds: payload.seconds_since_last_response,
        ...(typeof payload.context_tokens === 'number' ? { contextTokens: payload.context_tokens } : {}),
        ...(typeof payload.prompt_cache_likely_expired === 'boolean' ? { cacheExpired: payload.prompt_cache_likely_expired } : {}),
        ...(typeof payload.estimated_cache_write_usd === 'number' ? { estimatedUsd: payload.estimated_cache_write_usd } : {}),
      },
    }, payload.session_id)
  }

  /** A tool's start, unless its end arrived first and was already shown with a start made up for it. */
  private startToolUse(payload: HookPayload): void {
    const id = payload.tool_use_id
    const uses = this.sessionState.get(payload.session_id)?.toolUses
    if (id && uses?.get(id) === 'ended') {
      uses.delete(id)
      return
    }
    this.handlePreToolUse(payload) // creates the session when this is its first event
    if (id) this.getOrCreateSession(payload.session_id).toolUses.set(id, 'started')
  }

  /** Before a tool's end is shown: if its start hasn't arrived yet, show one now, so the call
   *  doesn't stay running once the late PreToolUse comes and is dropped. */
  private endsToolUse(payload: HookPayload): void {
    const id = payload.tool_use_id
    if (!id) return
    const uses = this.sessionState.get(payload.session_id)?.toolUses
    if (uses?.get(id) === 'started') {
      uses.delete(id)
      return
    }
    this.handlePreToolUse(payload) // PostToolUse carries the same tool_name and tool_input
    this.getOrCreateSession(payload.session_id).toolUses.set(id, 'ended')
  }

  private handlePreToolUse(payload: HookPayload): void {
    const agentName = this.resolveAgentName(payload)
    const toolName = payload.tool_name || 'unknown'
    const args = summarizeInput(toolName, payload.tool_input)
    // Whole, where `args` shortens it: two sessions at work on one file are told by it
    const filePath = extractFilePath(payload.tool_input)

    // If this is the first event and no session start was received, auto-spawn
    if (!this.sessionState.has(payload.session_id)) {
      this.handleSessionStart(payload)
    }

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'tool_call_start',
      payload: {
        agent: agentName,
        tool: toolName,
        args,
        preview: `${toolName}: ${args}`.slice(0, PREVIEW_MAX),
        ...(filePath ? { filePath } : {}),
        ...scriptFields(payload),
      },
    }, payload.session_id)
  }

  private handlePostToolUse(payload: HookPayload): void {
    const agentName = this.resolveAgentName(payload)
    const toolName = payload.tool_name || 'unknown'
    const result = payload.tool_response ? summarizeResult(payload.tool_response) : ''
    const tokenCost = estimateTokenCost(toolName, result)

    // Build discovery for file-related tools
    const discovery = buildDiscovery(toolName, extractFilePath(payload.tool_input), result)

    // Gone on in the background: as the mod says, or as a shell command's result says (a command
    // hook's `tool_response` is the tool's own result), its end brought by a task notification
    const shell = payload.background === true ? undefined : shellBackground(toolName, payload.tool_response, (payload.tool_input as { run_in_background?: unknown } | undefined)?.run_in_background === true)
    const background = payload.background === true
      ? { background: true, ...(payload.task_id ? { taskId: payload.task_id } : {}), ...(payload.background_reason ? { backgroundReason: payload.background_reason } : {}) }
      : shell ? { background: true, taskId: shell.taskId, backgroundReason: shell.reason } : {}
    if (shell) {
      this.getOrCreateSession(payload.session_id).shellTasks.set(shell.taskId, { agent: agentName, tool: toolName, endsWithAgent: shell.endsWithAgent })
    }

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'tool_call_end',
      payload: {
        agent: agentName,
        tool: toolName,
        result: result.slice(0, RESULT_MAX),
        tokenCost,
        ...(discovery ? { discovery } : {}),
        ...(payload.read_only === true ? { readOnly: true } : {}),
        ...background,
        ...scriptFields(payload),
        ...toolsUsedFields(payload),
      },
    }, payload.session_id)
  }

  /** An MCP call that went on in the background has ended: its result, from the task notification */
  private handleBackgroundToolEnd(payload: HookPayload): void {
    const status = payload.status || 'completed'
    const result = payload.tool_response ? summarizeResult(payload.tool_response) : payload.summary || status
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'tool_background_end',
      payload: {
        agent: this.resolveAgentName(payload),
        tool: payload.tool_name || 'unknown',
        ...(payload.task_id ? { taskId: payload.task_id } : {}),
        status,
        result: result.slice(0, RESULT_MAX),
        isError: status === 'failed',
        // A Code Mode script that ran on past its receipt: its card, and the tools it used
        ...scriptFields(payload),
        ...toolsUsedFields(payload),
      },
    }, payload.session_id)
  }

  /** A workflow run ended, was stopped, or was paused to be resumed later */
  private handleWorkflowStatus(payload: HookPayload): void {
    if (!payload.workflow_run_id || !payload.status) return
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'workflow_status',
      payload: { runId: payload.workflow_run_id, status: payload.status, ...(payload.summary ? { summary: payload.summary.slice(0, ARGS_MAX) } : {}) },
    }, payload.session_id)
  }

  /** The bridge mod was turned off or uninstalled while the session goes on (2.1.333): the command
   *  hooks and the transcript report it again */
  private handleBridgeUnload(payload: HookPayload): void {
    const state = this.sessionState.get(payload.session_id)
    if (state) state.isModFed = false
    forgetModSession(payload.session_id)
    // No session.state comes after it: what it waited on is no longer known
    this.emit({
      time: this.elapsedSeconds(payload.session_id), type: 'session_state', payload: { status: 'idle' },
    }, payload.session_id)
  }

  /** An interrupt ended the main conversation's turn (2.1.335): who stopped it, why and from where */
  private handleInterrupt(payload: HookPayload): void {
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'turn_interrupted',
      payload: {
        agent: ORCHESTRATOR_NAME,
        source: payload.source || 'user',
        reason: typeof payload.reason === 'string' ? payload.reason : 'other',
        ...(payload.via ? { via: payload.via } : {}),
      },
    }, payload.session_id)
  }

  /** What the session is doing, as the engine records it (mod only, 2.1.333) */
  private handleSessionState(payload: HookPayload): void {
    if (payload.status !== 'busy' && payload.status !== 'waiting' && payload.status !== 'idle') return
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'session_state',
      payload: {
        agent: ORCHESTRATOR_NAME, status: payload.status,
        ...(payload.status === 'waiting' && payload.waiting_for ? { waitingFor: payload.waiting_for } : {}),
      },
    }, payload.session_id)
  }

  private handlePostToolUseFailure(payload: HookPayload): void {
    const agentName = this.resolveAgentName(payload)
    const toolName = payload.tool_name || 'unknown'
    // Claude Code sends the failure as `error`; `tool_response` is kept for older versions that sent it there.
    const reason = typeof payload.error === 'string' ? payload.error
      : payload.tool_response ? summarizeResult(payload.tool_response) : ''
    const label = payload.is_interrupt ? '[INTERRUPTED]' : payload.blocked ? '[BLOCKED]' : '[FAILED]'

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'tool_call_end',
      payload: {
        agent: agentName,
        tool: toolName,
        result: `${label} ${reason.slice(0, FAILED_RESULT_MAX)}`,
        tokenCost: 0,
        // The UI shows a failure in its error state; an interrupt was the user's choice, not a failure.
        isError: !payload.is_interrupt,
        errorMessage: reason.slice(0, FAILED_RESULT_MAX) || undefined,
        ...(payload.read_only === true ? { readOnly: true } : {}),
        ...(payload.blocked === true ? { blocked: true } : {}),
        ...(payload.unasked === true ? { unasked: true } : {}),
        ...scriptFields(payload),
      },
    }, payload.session_id)
  }

  private handleSubagentStart(payload: HookPayload): void {
    if (payload.agent_flow_source === 'mod') {
      this.spawnReportedSubagent(payload)
      return
    }

    // Track agent_id → name mapping for SubagentStop resolution, but do not
    // emit agent_spawn here.  The transcript parser independently spawns the
    // subagent using its description field (via resolveSubagentChildName),
    // which produces the user-facing name.  Emitting a second spawn from the
    // hook creates a duplicate node with a generic name like
    // "general-purpose-ab75a" alongside the correctly-named node.
    const agentType = payload.agent_type || 'subagent'
    const agentId = payload.agent_id || ''
    const sessionAgents = this.getOrCreateSession(payload.session_id).agentNames
    const childName = agentId ? `${agentType}-${agentId.slice(-SUBAGENT_ID_SUFFIX_LENGTH)}` : generateSubagentFallbackName(String(Date.now()), sessionAgents.size + 1)

    sessionAgents.set(agentId, childName)
  }

  /** The mod's subagent, named as the transcript parser names it (by its task), so the rest of the
   *  pipeline agrees, and spawned now: the transcript side leaves a reported session's subagents to us. */
  private spawnReportedSubagent(payload: HookPayload): void {
    const agentId = payload.agent_id
    if (!agentId) return
    const state = this.getOrCreateSession(payload.session_id)
    // As the web reads it (web/lib/workflow.ts asWorkflow): a place it would drop names no agent
    const index = payload.workflow_agent_index
    const workflow = typeof payload.workflow_run_id === 'string' && payload.workflow_run_id
      && typeof index === 'number' && Number.isInteger(index) && index >= 1
      ? { runId: payload.workflow_run_id, index }
      : undefined
    // A resumed agent goes by the name and parent it had: the web wakes that node, not a new one.
    // A teammate goes by its name in the team: what the others address it by. A workflow's agents
    // often share a task, so each goes by its place in the run as well
    const known = payload.resumed ? state.agentNames.get(agentId) : undefined
    const task = resolveSubagentChildName({ description: payload.description, subagent_type: payload.agent_type })
    const childName = known
      || (payload.is_teammate && payload.agent_name)
      || (workflow ? workflowAgentName(task, workflow, state.agentNames.values()) : task)
    const parentName = (known && state.agentParents.get(agentId))
      || (payload.parent_agent_id && state.agentNames.get(payload.parent_agent_id)) || ORCHESTRATOR_NAME
    state.agentNames.set(agentId, childName)
    state.agentParents.set(agentId, parentName)
    nameReportedAgent(payload.session_id, agentId, childName) // what its transcript's lines go under
    emitSubagentSpawn({
      emit: (event, sessionId) => this.emit(event, sessionId),
      elapsed: sessionId => this.elapsedSeconds(sessionId),
    }, parentName, childName, payload.description || childName, payload.session_id, {
      isTeammate: payload.is_teammate === true, workflow,
      ...(typeof payload.auto_compact_window === 'number' ? { autoCompactWindow: payload.auto_compact_window } : {}),
      resumed: payload.resumed === true,
      fork: payload.fork === true,
      background: payload.background === true,
    })
    if (payload.model) {
      state.models.set(childName, payload.model)
      this.emit({
        time: this.elapsedSeconds(payload.session_id),
        type: 'model_detected',
        payload: { agent: childName, model: payload.model },
      }, payload.session_id)
    }
  }

  /** A subagent's or teammate's state as the engine has it: waiting on its work or idle between
   *  messages, where the transcript could only guess. Running is shown by what it does */
  private handleAgentStatus(payload: HookPayload): void {
    const name = payload.agent_id && this.sessionState.get(payload.session_id)?.agentNames.get(payload.agent_id)
    if (!name || !payload.status) return
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'agent_status',
      payload: { name, status: payload.status },
    }, payload.session_id)
  }

  private handleSubagentStop(payload: HookPayload): void {
    const agentId = payload.agent_id || ''
    const sessionAgents = this.sessionState.get(payload.session_id)?.agentNames
    const childName = sessionAgents?.get(agentId) || 'subagent'
    // Its commands that end with its final response have ended (no notification follows them)
    const shells = this.sessionState.get(payload.session_id)?.shellTasks
    for (const [taskId, task] of shells ?? []) {
      if (task.agent !== childName || !task.endsWithAgent) continue
      shells!.delete(taskId)
      this.emitShellEnd(payload.session_id, taskId, task, 'killed', 'Ended with its agent')
    }
    // agent_id names the subagent stopping, not its parent
    const parentName = this.sessionState.get(payload.session_id)?.agentParents.get(agentId) || ORCHESTRATOR_NAME

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'subagent_return',
      // The report it handed back, as the transcript parser shows a subagent's result
      payload: { child: childName, parent: parentName, summary: (payload.answer || payload.last_assistant_message)?.slice(0, ARGS_MAX) || `${payload.agent_type} complete` },
    }, payload.session_id)

    // Stopped (a workflow's agent Claude stopped while the run goes on, 2.1.333) or failed, where
    // the mod said: not the same as done
    const endReason = payload.reason === 'aborted' ? 'stopped' : payload.reason === 'error' ? 'failed' : undefined
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'agent_complete',
      payload: { name: childName, ...(endReason ? { endReason } : {}) },
    }, payload.session_id)
  }

  /** What is waiting for the user's approval, by the agent that asked: the tool and its input. */
  private handlePermissionRequest(payload: HookPayload): void {
    this.getOrCreateSession(payload.session_id).sawPermissionRequest = true
    const toolName = payload.tool_name || 'unknown'
    const args = summarizeInput(toolName, payload.tool_input)

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'permission_requested',
      payload: {
        agent: this.resolveAgentName(payload),
        tool: toolName,
        args,
        message: `${toolName}: ${args}`.slice(0, PREVIEW_MAX),
        title: 'Permission needed',
        ...(permissionWhy(payload) ? { why: permissionWhy(payload) } : {}),
      },
    }, payload.session_id)
  }

  private handleNotification(payload: HookPayload): void {
    if (payload.notification_type !== 'permission_prompt') return
    // Claude Code without PermissionRequest (older versions) still says so here, if less precisely
    if (this.sessionState.get(payload.session_id)?.sawPermissionRequest) return

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'permission_requested',
      payload: {
        agent: ORCHESTRATOR_NAME,
        message: payload.message || 'Permission needed',
        title: payload.title || 'Permission needed',
      },
    }, payload.session_id)
  }

  private handleStop(payload: HookPayload): void {
    this.endShellTasks(payload)
    // A turn that ended on a refusal or an API error, not with an answer (mod only)
    if (payload.reason === 'refusal' || payload.reason === 'error') {
      this.emit({
        time: this.elapsedSeconds(payload.session_id),
        type: 'turn_failed',
        payload: {
          agent: ORCHESTRATOR_NAME, reason: payload.reason,
          ...(payload.refusal?.category ? { category: payload.refusal.category } : {}),
          ...(payload.refusal?.explanation ? { explanation: payload.refusal.explanation.slice(0, MESSAGE_MAX) } : {}),
        },
      }, payload.session_id)
    }
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'agent_complete',
      payload: { name: ORCHESTRATOR_NAME },
    }, payload.session_id)
  }

  /** The main conversation's shell commands in the background that its Stop hook no longer lists
   *  as running (2.1.329 lists them): they have ended, the transcript's notification saying how
   *  where a watcher reads it. An engine whose Stop lists nothing leaves them to the session's end */
  private endShellTasks(payload: HookPayload): void {
    const shells = this.sessionState.get(payload.session_id)?.shellTasks
    if (!shells?.size) return
    // The list holds the main conversation's tasks alone
    const mains = [...shells].filter(([, task]) => task.agent === ORCHESTRATOR_NAME).map(([taskId]) => taskId)
    for (const { taskId, status } of endedShellTasks(mains, payload.background_tasks) ?? []) {
      const task = shells.get(taskId)!
      shells.delete(taskId)
      this.emitShellEnd(payload.session_id, taskId, task, status || 'completed', `No longer running as the turn ended${status ? ` (${status})` : ''}`)
    }
  }

  private emitShellEnd(sessionId: string, taskId: string, task: { agent: string; tool: string }, status: string, result: string): void {
    this.emit({
      time: this.elapsedSeconds(sessionId),
      type: 'tool_background_end',
      payload: { agent: task.agent, tool: task.tool, taskId, status, result, isError: status === 'failed' },
    }, sessionId)
  }

  /** What the main conversation left running as its turn ended, as Claude Code listed it (mod
   *  only: the time horizon takes a workflow from it until the workflow's status, which only the
   *  mod sends, ends it; a workflow's task comes with its run) */
  private handleBackgroundTasks(payload: HookPayload): void {
    if (!Array.isArray(payload.background_tasks)) return
    const tasks = payload.background_tasks
      .filter(t => t && typeof t.type === 'string')
      .map(t => ({
        type: t.type, ...(t.status ? { status: t.status } : {}), ...(t.id ? { id: t.id } : {}),
        ...(t.run_id ? { runId: t.run_id } : {}),
      }))
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'background_tasks',
      payload: { agent: ORCHESTRATOR_NAME, tasks },
    }, payload.session_id)
  }

  /** A text or thinking block as it streams; the UI updates the message with its streamId in place. */
  private handleModelOutput(payload: HookPayload): void {
    if (!payload.stream_id || !payload.content) return
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'message',
      payload: {
        agent: this.resolveAgentName(payload),
        role: payload.role === 'thinking' ? 'thinking' : 'assistant',
        content: payload.content.slice(0, MESSAGE_MAX),
        streamId: payload.stream_id,
        isPartial: !payload.is_final,
      },
    }, payload.session_id)
  }

  /** An agent's model and context fill, from the usage the API reported for its latest request. */
  private handleModelStep(payload: HookPayload): void {
    const state = this.getOrCreateSession(payload.session_id)
    // A subagent that started before this server did has no node of its own: left out, rather
    // than counted as the main agent's
    if (payload.agent_id && !state.agentNames.has(payload.agent_id)) return
    const time = this.elapsedSeconds(payload.session_id)
    const agent = this.resolveAgentName(payload)

    if (payload.model && payload.model !== state.models.get(agent)) {
      state.models.set(agent, payload.model)
      this.emit({ time, type: 'model_detected', payload: { agent, model: payload.model } }, payload.session_id)
    }

    const usage = payload.usage
    if (!usage) return
    const step = toModelUsage(usage)
    const totals = totalsPayload(addUsage(state.usageTotals, agent, payload.model || 'unknown', step))
    // One model request as the API reported it: the UI draws its heartbeat and prices the totals
    this.emit({
      time,
      type: 'model_step',
      payload: {
        agent,
        model: payload.model,
        ...(payload.effort !== undefined ? { effort: String(payload.effort) } : {}),
        step: payload.step,
        stopReason: payload.stop_reason,
        usage: step,
        totals,
        // A subagent's totals are whole when this server saw it start; the main agent's never are
        // known to be, so its exact figure comes from the session's cost less its subagents'
        isComplete: !!payload.agent_id,
        // Where it ran: the grid the UI figures its footprint at
        ...(payload.inference ? { inference: payload.inference } : {}),
        ...(typeof payload.session_cost_usd === 'number' ? { sessionCostUsd: payload.session_cost_usd } : {}),
      },
    }, payload.session_id)
    // Everything the request read, plus what it wrote: the context the next request starts from
    const tokens = usage.input_tokens + usage.cache_read_input_tokens
      + usage.cache_creation_input_tokens + usage.output_tokens
    this.emit({
      time,
      type: 'context_update',
      payload: { agent, tokens, isMeasured: true },
    }, payload.session_id)
  }

  /** The main conversation's context window as the engine has it, where the UI would guess it from
   *  the model's family; the fill auto-compaction runs at; and how much of each rate-limit window
   *  is used. */
  private handleSessionMeasure(payload: HookPayload): void {
    if (typeof payload.context_window !== 'number' || !payload.context_window) return
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'session_measure',
      payload: {
        agent: ORCHESTRATOR_NAME,
        contextWindow: payload.context_window,
        ...(payload.compact_threshold ? { compactThreshold: payload.compact_threshold } : {}),
        ...(payload.idle_compact_min_tokens ? { idleCompactMin: payload.idle_compact_min_tokens } : {}),
        idleCompaction: payload.idle_compaction !== false,
        autoCompact: payload.auto_compact !== false,
        rateLimits: (payload.rate_limits ?? []).map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt })),
        ...(payload.prompt_cache ? { promptCache: promptCachePayload(payload.prompt_cache) } : {}),
      },
    }, payload.session_id)
  }

  /** A conversation compacted: as it starts, and as it ends, with the context it left. */
  private handleCompaction(payload: HookPayload): void {
    if (payload.agent_id && !this.sessionState.get(payload.session_id)?.agentNames.has(payload.agent_id)) return
    const agent = this.resolveAgentName(payload)
    // The model its summary ran on, which prices it: the agent's, as last reported
    const model = this.sessionState.get(payload.session_id)?.models.get(agent)
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'context_compaction',
      payload: {
        agent,
        phase: payload.phase ?? 'end',
        ...(payload.trigger ? { trigger: payload.trigger } : {}),
        ...(payload.tokens_before !== undefined ? { tokensBefore: payload.tokens_before } : {}),
        ...(payload.tokens_after !== undefined ? { tokensAfter: payload.tokens_after } : {}),
        ...(payload.duration_ms !== undefined ? { durationMs: payload.duration_ms } : {}),
        ...(payload.reason ? { reason: payload.reason } : {}),
        ...(payload.usage ? { usage: payload.usage, ...(model ? { model } : {}) } : {}),
        at: new Date().toISOString(),
      },
    }, payload.session_id)
  }

  /** A message one agent sent another (SendMessage) */
  private handleAgentMessage(payload: HookPayload): void {
    if (!payload.text) return
    const to = payload.to_agent_id
      ? this.sessionState.get(payload.session_id)?.agentNames.get(payload.to_agent_id)
      : ORCHESTRATOR_NAME
    if (!to) return
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'agent_message',
      payload: { from: this.resolveAgentName(payload), to, text: payload.text.slice(0, MESSAGE_MAX) },
    }, payload.session_id)
  }

  private handleSessionEnd(payload: HookPayload): void {
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'agent_complete',
      payload: { name: ORCHESTRATOR_NAME, sessionEnd: true },
    }, payload.session_id)
    // Clean up per-session state to prevent unbounded Map growth
    this.sessionState.delete(payload.session_id)
    forgetModSession(payload.session_id)
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  /** An agent's model and the context window Claude Code gives it, where the web would guess the
   *  window from the model's family. Left out for an agent this server has no node for */
  private handleAgentWindow(payload: HookPayload, size: number | undefined): void {
    if (!payload.model || !size) return
    const state = this.sessionState.get(payload.session_id)
    if (!state || (payload.agent_id && !state.agentNames.has(payload.agent_id))) return
    const agent = this.resolveAgentName(payload)
    // A hook's model carries its `[1m]` tag, which the transcript's and the API's don't
    const model = payload.model.replace(/\[[^\]]*\]$/, '')
    const seen = `${model} ${size}`
    if (state.windows.get(agent) === seen) return
    state.windows.set(agent, seen)
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'model_detected',
      payload: { agent, model, contextWindow: size },
    }, payload.session_id)
  }

  private resolveAgentName(payload: HookPayload): string {
    // If this event has an agent_id, look it up in the session's agent names.
    if (payload.agent_id) {
      const name = this.sessionState.get(payload.session_id)?.agentNames.get(payload.agent_id)
      if (name) return name
    }
    return ORCHESTRATOR_NAME
  }

  private emit(event: AgentEvent, sessionId?: string): void {
    this._onEvent.fire(sessionId ? { ...event, sessionId } : event)
  }

  dispose(): void {
    if (this.server) {
      this.server.close()
      this.server = null
    }
    this.sessionState.clear()
    this._onEvent.dispose()
  }
}
