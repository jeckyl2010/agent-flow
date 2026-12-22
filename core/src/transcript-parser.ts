/**
 * Transcript parsing logic extracted from SessionWatcher.
 *
 * Parses JSONL transcript lines and emits AgentEvents via a delegate,
 * keeping the parsing logic decoupled from file-watching concerns.
 */

import {
  AgentEvent, CompactionRecord, PendingToolCall, WatchedSession,
  TranscriptEntry, ToolUseBlock, ToolResultBlock,
  emitSubagentSpawn,
} from './protocol'
import { readFileChunk } from './fs-utils'
import {
  PREVIEW_MAX, ARGS_MAX, RESULT_MAX, MESSAGE_MAX,
  SESSION_LABEL_MAX, SESSION_LABEL_TRUNCATED,
  CHILD_NAME_MAX,
  HASH_PREFIX_MAX,
  ORCHESTRATOR_NAME,
  FAILED_RESULT_MAX,
  SYSTEM_CONTENT_PREFIXES,
  IDLE_COMPACT_AFTER_MS, IDLE_COMPACT_BEFORE_MS,
  generateSubagentFallbackName,
  resolveSubagentChildName,
} from './constants'
import { summarizeInput, summarizeResult, extractInputData, detectError, buildDiscovery } from './tool-summarizer'
import { estimateTokensFromContent, estimateTokensFromText } from './token-estimator'
import { createLogger } from './logger'
import { isModSession } from './mod-sessions'
import { answeringModel, recordTranscriptUsage, parseTranscriptStep, modelStepPayload } from './transcript-usage'
import { canIdleCompact, isCompactionDisabled } from './idle-compaction'
import { shellBackground } from './background-calls'

const log = createLogger('TranscriptParser')

export interface TranscriptParserDelegate {
  emit(event: AgentEvent, sessionId?: string): void
  elapsed(sessionId?: string): number
  getSession(sessionId: string): WatchedSession | undefined
  fireSessionLifecycle(event: { type: 'started' | 'ended' | 'updated'; sessionId: string; label: string }): void
  emitContextUpdate(agentName: string, session: WatchedSession, sessionId?: string): void
}

/** What ran the session and where, from the first transcript entry that says */
function noteSessionSource(line: Record<string, unknown>, session: WatchedSession): void {
  if (!session.entrypoint && typeof line.entrypoint === 'string') session.entrypoint = line.entrypoint
  if (!session.version && typeof line.version === 'string') session.version = line.version
  if (!session.cwd && typeof line.cwd === 'string') session.cwd = line.cwd
}

function titleOf(text: string): string {
  // A slash command is recorded in tags: its name and what followed it, as it was typed
  const command = /<command-name>(.*?)<\/command-name>/s.exec(text)?.[1].trim()
  if (command) {
    const args = /<command-args>(.*?)<\/command-args>/s.exec(text)?.[1] ?? ''
    return titleOf(`${command} ${args.trim()}`)
  }
  return text.split('\n')[0].trim().slice(0, PREVIEW_MAX)
}

/** Type guard: check if a value is a non-null object */
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object'
}

/** The compaction a transcript line records, or undefined for any other line. An `auto` one written
 *  50 to 60 minutes after the conversation's latest entry is idle compaction's (2.1.299+) */
function compactBoundary(line: Record<string, unknown>, lastEntryAt?: string): CompactionRecord | undefined {
  if (line.type !== 'system' || line.subtype !== 'compact_boundary') return undefined
  const meta = isRecord(line.compactMetadata) ? line.compactMetadata : {}
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined)
  const trigger = typeof meta.trigger === 'string' ? meta.trigger : undefined
  const idleFor = typeof line.timestamp === 'string' && lastEntryAt ? Date.parse(line.timestamp) - Date.parse(lastEntryAt) : NaN
  const isIdle = trigger === 'auto' && idleFor >= IDLE_COMPACT_AFTER_MS && idleFor < IDLE_COMPACT_BEFORE_MS
  return {
    trigger: isIdle ? 'idle' : trigger,
    tokensBefore: num(meta.preTokens),
    tokensAfter: num(meta.postTokens),
    durationMs: num(meta.durationMs),
    at: typeof line.timestamp === 'string' ? line.timestamp : undefined,
  }
}

/** A subagent's launch in the background: its Agent call answers at once, before the agent does
 *  anything, with this (and `toolUseResult.status: async_launched`) */
const ASYNC_LAUNCH = /^Async agent launched/

/** What an MCP call returns when it goes on in the background (2.1.319): still running after two
 *  minutes, or run by its server as an MCP task. The bridge mod reads the same (MCP_BACKGROUND) */
const MCP_BACKGROUND = /\b(?:moved to|running in) the background as task (\S+?)[.,;:]?(?:\s|$)/

/** The task an MCP call's result says it goes on in the background as, or undefined */
export function mcpBackgroundTask(toolName: string, text: string): string | undefined {
  return toolName.startsWith('mcp__') ? MCP_BACKGROUND.exec(text)?.[1] : undefined
}

/** A tool result's whole text: the string, or its text blocks joined */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(c => (typeof c === 'string' ? c : c && typeof c === 'object' && 'text' in c ? String(c.text) : '')).join('\n')
}

/** A background task's end, as the main conversation is told it: a `<task-notification>` user
 *  message naming the call that started it and its task, its status and a summary */
export function parseTaskNotification(text: string): { toolUseId?: string; taskId?: string; status?: string; summary?: string } | undefined {
  if (!text.startsWith('<task-notification')) return undefined
  const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim()
  const toolUseId = tag('tool-use-id')
  const taskId = tag('task-id')
  if (!toolUseId && !taskId) return undefined
  return { ...(toolUseId ? { toolUseId } : {}), ...(taskId ? { taskId } : {}), status: tag('status'), summary: tag('summary') }
}

/** When a transcript entry was written, in ms, or undefined where it doesn't say */
function entryTime(entry: Record<string, unknown>): number | undefined {
  const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN
  return Number.isNaN(at) ? undefined : at
}

/** An image or document you sent with a message */
export interface MessageAttachment {
  type: 'image' | 'document'
  mediaType?: string
}

/** The images and documents a user message carries, or undefined where it has none. A tool's
 *  screenshot is inside its tool_result block, not one of these */
export function messageAttachments(content: unknown): MessageAttachment[] | undefined {
  if (!Array.isArray(content)) return undefined
  const found: MessageAttachment[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const { type, source } = block as { type?: unknown; source?: { media_type?: unknown } }
    if (type !== 'image' && type !== 'document') continue
    const mediaType = typeof source?.media_type === 'string' ? source.media_type : undefined
    found.push({ type, ...(mediaType ? { mediaType } : {}) })
  }
  return found.length ? found : undefined
}

/** A user message's text: the string, or its first text block's */
function userText(content: TranscriptEntry['message']['content']): string {
  if (typeof content === 'string') return content.trim()
  const block = content.find(b => b.type === 'text' && 'text' in b) as { text?: unknown } | undefined
  return typeof block?.text === 'string' ? block.text.trim() : ''
}

/** A compaction as the UI takes it: one that ended */
export function compactionPayload(agent: string, c: CompactionRecord, isHistory = false): Record<string, unknown> {
  return {
    agent, phase: 'end',
    ...(c.trigger ? { trigger: c.trigger } : {}),
    ...(c.tokensBefore !== undefined ? { tokensBefore: c.tokensBefore } : {}),
    ...(c.tokensAfter !== undefined ? { tokensAfter: c.tokensAfter } : {}),
    ...(c.durationMs !== undefined ? { durationMs: c.durationMs } : {}),
    at: c.at ?? new Date().toISOString(),
    // From before Agent Flow watched: listed, not shown happening
    ...(isHistory ? { isHistory: true } : {}),
  }
}

/**
 * A request record of a 2.1.300+ transcript. An `api-request-shape` line holds the system prompt and
 * tool definitions a request was sent with, kept by its hash; an `api-request` line names the shape
 * it used. The main thread's request makes the context's system-prompt share the measured one, where
 * it was a guess. Undefined for any other line; for one of these, whether it changed that share
 */
function readRequestRecord(line: Record<string, unknown>, session: WatchedSession | undefined): { measured: boolean } | undefined {
  if (line.type === 'api-request-shape') {
    const shape = isRecord(line.shape) ? line.shape : undefined
    if (session && shape && typeof line.shapeHash === 'string') {
      session.requestShapes.set(line.shapeHash, estimateTokensFromText(JSON.stringify(shape.system ?? '') + JSON.stringify(shape.tools ?? [])))
    }
    return { measured: false }
  }
  if (line.type !== 'api-request') return line.type === 'api-request-blob' ? { measured: false } : undefined
  // `repl_main_thread`, or `repl_main_thread:outputStyle:<name>`; a subagent's is `agent:...`
  const isMain = typeof line.querySource === 'string' && line.querySource.startsWith('repl_main_thread')
  const tokens = isMain && session && typeof line.shapeHash === 'string' ? session.requestShapes.get(line.shapeHash) : undefined
  if (!session || tokens === undefined || session.contextBreakdown.systemPrompt === tokens) return { measured: false }
  session.contextBreakdown.systemPrompt = tokens
  return { measured: true }
}

/** What the context holds after a compaction: the system prompt, and the summary that follows it */
function resetBreakdown(session: WatchedSession): void {
  const bd = session.contextBreakdown
  bd.userMessages = bd.toolResults = bd.reasoning = bd.subagentResults = 0
}

/** Safely extract trimmed text from a text block */
function safeText(block: unknown): string {
  if (!isRecord(block)) return ''
  return String(block.text || '').trim()
}

/** Safely extract trimmed thinking content from a thinking block */
function safeThinking(block: unknown): string {
  if (!isRecord(block)) return ''
  return String(block.thinking || '').trim()
}

/** Returns the signature string if a thinking block is redacted
 *  (plaintext stripped but signature present, as Opus 4.7+ does), else null. */
function redactedThinkingSignature(block: unknown): string | null {
  if (!isRecord(block)) return null
  if (String(block.thinking || '').trim()) return null
  const sig = block.signature
  return typeof sig === 'string' && sig.length > 0 ? sig : null
}

/** Build the dedup hash key for a thinking block. Prefers the transcript entry
 *  UUID; falls back to a prefix of the content (or signature, for redacted blocks). */
function thinkingHashKey(entryUuid: string | undefined, fallbackSource: string): string {
  return entryUuid
    ? `thinking:${entryUuid}`
    : `thinking:${fallbackSource.slice(0, HASH_PREFIX_MAX)}`
}

/** Placeholder shown for redacted thinking blocks (matches Claude Code's UI label). */
const REDACTED_THINKING_LABEL = 'Thinking...'

export class TranscriptParser {
  /** Per-subagent dedup state for inline progress events, keyed by parentToolUseID */
  private inlineSubagentState = new Map<string, {
    agentName: string
    pending: Map<string, PendingToolCall>
    seen: Set<string>
    seenMessages: Set<string>
  }>()
  /** Maps Agent tool_use ID → resolved child agent name (set in handleToolUse) */
  private subagentChildNames = new Map<string, string>()
  /** Agent tool_use ID → the subagent it launched in the background, and the agent that did, until
   *  the task notification that it ended */
  private backgroundChildren = new Map<string, { child: string; parent: string }>()
  /** tool_use ID → an MCP call or a shell command that went on in the background, until the task
   *  notification that brings its result, or its agent's return where it ends with it */
  private backgroundCalls = new Map<string, { agent: string; tool: string; taskId: string; endsWithAgent?: boolean }>()
  /** A synchronous subagent's name → when its parent got its report (ms): a command of its that
   *  ends with it, read only after that from its own transcript, has ended already */
  private returnedAt = new Map<string, number>()

  constructor(private delegate: TranscriptParserDelegate) {}

  /** Clean up state associated with a completed session to prevent unbounded Map growth.
   *  Pass the session's pending tool_use_ids so we can remove orphaned entries. */
  clearSessionState(pendingToolUseIds: Iterable<string>): void {
    for (const toolUseId of pendingToolUseIds) {
      this.inlineSubagentState.delete(toolUseId)
      this.subagentChildNames.delete(toolUseId)
      this.backgroundChildren.delete(toolUseId)
      this.backgroundCalls.delete(toolUseId)
    }
  }

  processTranscriptLine(
    line: string,
    agentName = ORCHESTRATOR_NAME,
    ctxPending: Map<string, PendingToolCall>,
    ctxSeen: Set<string>,
    sessionId?: string,
    ctxSeenMessages?: Set<string>,
  ): void {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line.trim()) as Record<string, unknown>
    } catch (err) {
      log.debug('Skipping unparseable line:', err)
      return
    }

    const session = sessionId ? this.delegate.getSession(sessionId) : undefined
    const isMainFile = agentName === ORCHESTRATOR_NAME
    const compaction = compactBoundary(parsed, isMainFile ? session?.lastEntryAt : undefined)
    if (compaction) {
      this.handleCompaction(compaction, agentName, sessionId)
      return
    }

    const request = readRequestRecord(parsed, isMainFile ? session : undefined)
    if (request) {
      if (request.measured && session) this.delegate.emitContextUpdate(agentName, session, sessionId)
      return
    }

    // Handle inline subagent progress events (newer Claude Code versions)
    if (parsed.type === 'progress') {
      this.handleProgressEvent(parsed, sessionId)
      return
    }

    // Only process actual conversation entries (user/assistant turns)
    if (parsed.type !== 'user' && parsed.type !== 'assistant') {
      return
    }

    const msg = parsed.message as TranscriptEntry['message'] | undefined
    if (!msg) { return }
    if (session && isMainFile && typeof parsed.timestamp === 'string') session.lastEntryAt = parsed.timestamp
    if (session && isMainFile && sessionId) {
      noteSessionSource(parsed, session)
      this.tellIdleCompaction(session, sessionId)
    }

    // Now we know this is a valid transcript entry
    const entry: TranscriptEntry = {
      sessionId: parsed.sessionId as string,
      type: parsed.type as string,
      uuid: parsed.uuid as string | undefined,
      message: msg,
    }

    // Try to set session label from first user message (for live events after session start)
    if (sessionId) {
      this.maybeSetSessionLabel(entry, sessionId)
    }

    const role = msg.role // 'assistant', 'user', 'human'

    // A background task ended: a subagent's (told the main conversation), or a call's that went on
    // in the background (told the agent that made it)
    if (role === 'user') {
      const notice = parseTaskNotification(userText(msg.content))
      if (notice) this.handleTaskNotification(notice, sessionId, isMainFile)
    }

    // Extract model from assistant messages (updates tokensMax on the frontend).
    // Per-agent tracking: re-emit when the model changes (e.g. /model switch).
    const model = entry.type === 'assistant' ? answeringModel(msg.model) : undefined
    if (session && model && session.modelDetectedAgents.get(agentName) !== model) {
      session.modelDetectedAgents.set(agentName, model)
      if (!session.model) session.model = model
      this.delegate.emit({
        time: this.delegate.elapsed(sessionId),
        type: 'model_detected',
        payload: { agent: agentName, model },
      }, sessionId)
    }

    // The request's usage, for a session the bridge mod doesn't report (it sends its own)
    if (session && !(sessionId && isModSession(sessionId))) {
      const step = recordTranscriptUsage(parsed, agentName, session)
      const totals = session.usageTotals.get(agentName)
      if (step && totals) {
        this.delegate.emit({
          time: this.delegate.elapsed(sessionId),
          type: 'model_step',
          payload: modelStepPayload(agentName, step, totals),
        }, sessionId)
      }
    }

    // Dedup set for messages (context compression replays old messages)
    const seenMsgs = ctxSeenMessages ?? session?.seenMessageHashes

    // Handle string content (user messages are often just strings)
    if (typeof msg.content === 'string' && msg.content.trim()) {
      if (role === 'user' || role === 'human') {
        const text = msg.content.trim()
        // Skip system-injected context (continuation summaries, IDE context, etc.)
        if (!this.isSystemInjectedContent(text)) {
          const hash = entry.uuid ? `user:${entry.uuid}` : `user:${text.slice(0, HASH_PREFIX_MAX)}`
          if (seenMsgs && seenMsgs.has(hash)) { /* skip duplicate */ }
          else {
            seenMsgs?.add(hash)
            if (session) { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
            this.delegate.emit({
              time: this.delegate.elapsed(sessionId),
              type: 'message',
              payload: { agent: agentName, role: 'user', content: text.slice(0, MESSAGE_MAX) },
            }, sessionId)
          }
        }
      }
      if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
      return
    }

    if (!Array.isArray(msg.content)) { return }

    // Determine the emitted role from the JSONL entry role
    const emitRole = (role === 'user' || role === 'human') ? 'user' : 'assistant'
    // What you attached to this message: images and documents, not a tool's screenshots
    let attachments = emitRole === 'user' ? messageAttachments(msg.content) : undefined

    for (const block of msg.content) {
      if (block.type === 'tool_use') {
        const toolBlock = block as ToolUseBlock
        if (ctxSeen.has(toolBlock.id)) { continue }
        ctxSeen.add(toolBlock.id)
        this.handleToolUse(toolBlock, agentName, ctxPending, sessionId)
      } else if (block.type === 'tool_result') {
        this.handleToolResult(block as ToolResultBlock, agentName, ctxPending, sessionId, parsed.toolUseResult, entryTime(parsed))
      } else if (block.type === 'text' && 'text' in block) {
        // The images and documents you sent go with the message's first text
        const sent = this.handleTextBlock(block, emitRole, entry.uuid, agentName, seenMsgs, session, sessionId, attachments)
        if (sent) attachments = undefined
      } else if (block.type === 'thinking' && 'thinking' in block) {
        this.handleThinkingBlock(block, entry.uuid, agentName, seenMsgs, session, sessionId)
      }
    }

    if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
  }

  /** Process a text block — dedup, track tokens, emit message event */
  private handleTextBlock(
    block: unknown,
    emitRole: 'user' | 'assistant',
    entryUuid: string | undefined,
    agentName: string,
    seenMsgs: Set<string> | undefined,
    session: WatchedSession | undefined,
    sessionId?: string,
    attachments?: MessageAttachment[],
  ): boolean {
    const text = safeText(block)
    if (!text) return false
    // Skip system/IDE context injected into user turns
    if (emitRole === 'user' && this.isSystemInjectedContent(text)) return false

    const hash = entryUuid ? `${emitRole}:${entryUuid}` : `${emitRole}:${text.slice(0, HASH_PREFIX_MAX)}`
    if (seenMsgs?.has(hash)) return false
    seenMsgs?.add(hash)

    if (session) {
      if (emitRole === 'user') { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
      else { session.contextBreakdown.reasoning += estimateTokensFromText(text) }
    }
    // The agent-flow-bridge mod streams a reported session's answers as they are written
    if (emitRole === 'assistant' && sessionId && isModSession(sessionId)) return false
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'message',
      payload: {
        agent: agentName, role: emitRole, content: text.slice(0, MESSAGE_MAX),
        ...(attachments?.length ? { attachments } : {}),
      },
    }, sessionId)
    return true
  }

  /** Process a thinking block — dedup, track tokens, emit message event.
   *  Redacted thinking (Opus 4.7+) is shown as a "Thinking..." placeholder. */
  private handleThinkingBlock(
    block: unknown,
    entryUuid: string | undefined,
    agentName: string,
    seenMsgs: Set<string> | undefined,
    session: WatchedSession | undefined,
    sessionId?: string,
  ): void {
    const thinking = safeThinking(block)
    const redactedSig = thinking ? null : redactedThinkingSignature(block)
    if (!thinking && !redactedSig) return

    const hash = thinkingHashKey(entryUuid, thinking || redactedSig || '')
    if (seenMsgs?.has(hash)) return
    seenMsgs?.add(hash)

    // Reasoning tokens are unknown for redacted blocks — skip breakdown update
    if (session && thinking) { session.contextBreakdown.reasoning += estimateTokensFromText(thinking) }
    // The mod streams thinking that has text; a redacted block's placeholder still comes from here
    if (thinking && sessionId && isModSession(sessionId)) return
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'message',
      payload: {
        agent: agentName,
        role: 'thinking',
        content: thinking ? thinking.slice(0, MESSAGE_MAX) : REDACTED_THINKING_LABEL,
      },
    }, sessionId)
  }

  handleToolUse(
    block: ToolUseBlock,
    agentName: string,
    ctxPending: Map<string, PendingToolCall>,
    sessionId?: string,
  ): void {
    const toolName = block.name
    const args = summarizeInput(toolName, block.input)

    const rawPath = block.input.file_path || block.input.path
    const filePath = typeof rawPath === 'string' ? rawPath : undefined
    ctxPending.set(block.id, {
      name: toolName,
      args,
      filePath,
      startTime: Date.now(),
      ...(block.input.run_in_background === true ? { inBackground: true } : {}),
    })

    // The agent-flow-bridge mod reports this session's tool calls and subagents live: the
    // transcript only keeps the names its subagents' progress is filed under
    const isReported = !!sessionId && isModSession(sessionId)

    // Check if this is a subagent call (Task in older Claude Code, Agent in newer versions)
    if (toolName === 'Task' || toolName === 'Agent') {
      const childName = resolveSubagentChildName(block.input)
      this.subagentChildNames.set(block.id, childName)
      // Only emit spawn once per subagent name (file watcher may have already spawned it)
      const session = sessionId ? this.delegate.getSession(sessionId) : undefined
      if (!isReported && !session?.spawnedSubagents.has(childName)) {
        session?.spawnedSubagents.add(childName)
        emitSubagentSpawn(this.delegate, agentName, childName, args, sessionId, {
          fork: block.input.subagent_type === 'fork',
          background: block.input.run_in_background === true,
        })
      }
    }

    if (isReported) return
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'tool_call_start',
      payload: {
        agent: agentName,
        tool: toolName,
        args,
        preview: `${toolName}: ${args}`.slice(0, PREVIEW_MAX),
        inputData: extractInputData(toolName, block.input),
      },
    }, sessionId)
  }

  handleToolResult(
    block: ToolResultBlock,
    agentName: string,
    ctxPending: Map<string, PendingToolCall>,
    sessionId?: string,
    /** The entry's `toolUseResult`: the tool's own result, where a shell's says it went on in the
     *  background */
    toolUseResult?: unknown,
    /** When the entry was written (ms), where it says */
    at?: number,
  ): void {
    const pending = ctxPending.get(block.tool_use_id)
    // Skip orphaned tool_results (their tool_use was deduped during catch-up)
    if (!pending) { return }
    const toolName = pending.name
    const result = summarizeResult(block.content)
    const tokenCost = estimateTokensFromContent(block.content)

    // Update context breakdown
    if (sessionId) {
      const session = this.delegate.getSession(sessionId)
      if (session) {
        if (toolName === 'Task' || toolName === 'Agent') {
          session.contextBreakdown.subagentResults += tokenCost
        } else {
          session.contextBreakdown.toolResults += tokenCost
        }
      }
    }

    ctxPending.delete(block.tool_use_id)

    // Build discovery for file-related tools
    const discovery = buildDiscovery(toolName, pending?.filePath || '', result)

    const isReported = !!sessionId && isModSession(sessionId)

    // If it was a subagent call completing, emit subagent return
    if (toolName === 'Task' || toolName === 'Agent') {
      const childName = this.subagentChildNames.get(block.tool_use_id) || pending?.args?.slice(0, CHILD_NAME_MAX) || 'subagent'
      // Clean up inline subagent tracking state
      this.subagentChildNames.delete(block.tool_use_id)
      this.inlineSubagentState.delete(block.tool_use_id)
      if (ASYNC_LAUNCH.test(result)) {
        // Launched in the background (the default in interactive sessions): it works on, and its
        // task notification says when it ends
        this.backgroundChildren.set(block.tool_use_id, { child: childName, parent: agentName })
        if (!isReported) this.delegate.emit({
          time: this.delegate.elapsed(sessionId),
          type: 'agent_status',
          payload: { name: childName, status: 'running', background: true },
        }, sessionId)
      } else {
        // A synchronous subagent's commands in the background end with its final response
        this.endCommandsOf(childName, sessionId)
        if (at !== undefined) this.returnedAt.set(childName, at)
        if (!isReported) this.delegate.emit({
          time: this.delegate.elapsed(sessionId),
          type: 'subagent_return',
          payload: { child: childName, parent: agentName, summary: result.slice(0, ARGS_MAX) },
        }, sessionId)
      }
      if (!isReported && !this.backgroundChildren.has(block.tool_use_id)) this.delegate.emit({
        time: this.delegate.elapsed(sessionId),
        type: 'agent_complete',
        payload: { name: childName },
      }, sessionId)
    }

    // An MCP call that returned before its result, or a shell command started in or moved to the
    // background: it goes on there as a task
    const shell = shellBackground(toolName, toolUseResult, pending.inBackground === true)
    const taskId = mcpBackgroundTask(toolName, contentText(block.content)) ?? shell?.taskId
    if (taskId) {
      this.backgroundCalls.set(block.tool_use_id, {
        agent: agentName, tool: toolName, taskId, ...(shell?.endsWithAgent ? { endsWithAgent: true } : {}),
      })
    }

    // Detect errors in tool output
    const isError = !taskId && detectError(result)
    const errorMessage = isError ? result.slice(0, FAILED_RESULT_MAX) : undefined

    if (!isReported) this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'tool_call_end',
      payload: {
        agent: agentName,
        tool: toolName,
        result: result.slice(0, RESULT_MAX),
        tokenCost,
        ...(discovery ? { discovery } : {}),
        ...(isError ? { isError, errorMessage } : {}),
        ...(taskId ? { background: true, taskId, ...(shell ? { backgroundReason: shell.reason } : {}) } : {}),
      },
    }, sessionId)

    // A command that ends with its subagent, read after the subagent's report (its transcript and
    // its parent's are read apart): it ended with that report
    const returned = this.returnedAt.get(agentName)
    if (taskId && shell?.endsWithAgent && returned !== undefined && at !== undefined && at <= returned) {
      this.backgroundCalls.delete(block.tool_use_id)
      this.emitBackgroundEnd({ agent: agentName, tool: toolName, taskId }, 'killed', 'Ended with its agent', sessionId)
    }

    // Emit updated context breakdown
    if (sessionId) {
      const session = this.delegate.getSession(sessionId)
      if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
    }
  }

  /**
   * Handle inline progress events from newer Claude Code versions.
   * These carry subagent transcript entries directly in the main JSONL,
   * keyed by parentToolUseID (the Agent tool_use that spawned the subagent).
   */
  private handleProgressEvent(
    parsed: Record<string, unknown>,
    sessionId?: string,
  ): void {
    const data = parsed.data
    if (!isRecord(data) || data.type !== 'agent_progress') { return }

    const innerEntry = data.message as TranscriptEntry | undefined
    if (!innerEntry?.message) { return }

    const parentToolUseID = typeof parsed.parentToolUseID === 'string' ? parsed.parentToolUseID : undefined
    if (!parentToolUseID) { return }

    // Get or create per-subagent dedup state
    let subState = this.inlineSubagentState.get(parentToolUseID)
    if (!subState) {
      // Resolve agent name from the stored child name (set when the Agent tool_use was parsed)
      const childName = this.subagentChildNames.get(parentToolUseID) || generateSubagentFallbackName('', this.inlineSubagentState.size + 1)
      subState = {
        agentName: childName,
        pending: new Map(),
        seen: new Set(),
        seenMessages: new Set(),
      }
      this.inlineSubagentState.set(parentToolUseID, subState)

      // Mark this subagent as receiving inline progress — file watcher should skip events
      if (sessionId) {
        const session = this.delegate.getSession(sessionId)
        session?.inlineProgressAgents.add(childName)
      }
    }

    // Re-wrap as a JSONL line and process through the normal pipeline
    const innerLine = JSON.stringify(innerEntry)
    this.processTranscriptLine(innerLine, subState.agentName, subState.pending, subState.seen, sessionId, subState.seenMessages)
  }

  /**
   * Pre-scan existing file content:
   * 1. Build seenToolUseIds dedup set (prevents re-emitting old tool calls)
   * 2. Return all entries for catch-up emission
   */
  /** A compaction as it is written: the context estimate starts over from the summary, which the
   *  next line brings. The bridge mod reports a session's own, as it starts and ends */
  /** A background subagent's end, from the task notification the main conversation got */
  private handleTaskNotification(
    notice: { toolUseId?: string; taskId?: string; status?: string; summary?: string }, sessionId?: string, isMainFile = true,
  ): void {
    // A call's background task, by its call or else its task
    const callId = notice.toolUseId && this.backgroundCalls.has(notice.toolUseId) ? notice.toolUseId
      : [...this.backgroundCalls].find(([, c]) => c.taskId === notice.taskId)?.[0]
    if (callId) {
      const call = this.backgroundCalls.get(callId)!
      this.backgroundCalls.delete(callId)
      this.emitBackgroundEnd(call, notice.status || 'completed', notice.summary, sessionId)
      return
    }
    // A background subagent's end is told the main conversation
    if (!notice.toolUseId || !isMainFile) return
    const launched = this.backgroundChildren.get(notice.toolUseId)
    if (!launched) return
    this.backgroundChildren.delete(notice.toolUseId)
    if (sessionId && isModSession(sessionId)) return // the mod reports its end
    const time = this.delegate.elapsed(sessionId)
    this.delegate.emit({
      time,
      type: 'subagent_return',
      payload: {
        child: launched.child, parent: launched.parent,
        summary: (notice.summary || `${launched.child} ${notice.status ?? 'finished'}`).slice(0, ARGS_MAX),
      },
    }, sessionId)
    this.delegate.emit({ time, type: 'agent_complete', payload: { name: launched.child } }, sessionId)
  }

  /** A call that went on in the background has ended: its result, as the notification sums it up */
  private emitBackgroundEnd(call: { agent: string; tool: string; taskId: string }, status: string, summary: string | undefined, sessionId?: string): void {
    if (sessionId && isModSession(sessionId)) return // the mod reports its end
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'tool_background_end',
      payload: {
        agent: call.agent, tool: call.tool, taskId: call.taskId, status,
        result: (summary || status).slice(0, RESULT_MAX), isError: status === 'failed',
      },
    }, sessionId)
  }

  /** Ends the background commands of an agent that end with its final response: no notification
   *  follows them */
  private endCommandsOf(agent: string, sessionId?: string): void {
    for (const [id, call] of this.backgroundCalls) {
      if (call.agent !== agent || !call.endsWithAgent) continue
      this.backgroundCalls.delete(id)
      this.emitBackgroundEnd(call, 'killed', 'Ended with its agent', sessionId)
    }
  }

  /** Tells the web, once, whether idle compaction can run in this session, and auto-compaction where
   *  a settings file turns all compaction off: their forecasts are dropped where they won't. Nothing
   *  for a session the bridge mod reports (it reads the engine's own) */
  tellIdleCompaction(session: WatchedSession, sessionId: string): void {
    if (session.isIdleCompactionTold || !session.entrypoint || isModSession(sessionId)) return
    session.isIdleCompactionTold = true
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'session_measure',
      payload: {
        agent: ORCHESTRATOR_NAME,
        idleCompaction: canIdleCompact(session.entrypoint, session.version, session.cwd),
        ...(isCompactionDisabled(session.cwd) ? { autoCompact: false } : {}),
      },
    }, sessionId)
  }

  private handleCompaction(compaction: CompactionRecord, agentName: string, sessionId?: string): void {
    const session = sessionId ? this.delegate.getSession(sessionId) : undefined
    if (session && agentName === ORCHESTRATOR_NAME) {
      resetBreakdown(session)
      this.delegate.emitContextUpdate(agentName, session, sessionId)
    }
    if (sessionId && isModSession(sessionId)) return
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'context_compaction',
      payload: compactionPayload(agentName, compaction),
    }, sessionId)
  }

  prescanExistingContent(filePath: string, size: number, session: WatchedSession): TranscriptEntry[] {
    if (size === 0) { return [] }
    const catchUpEntries: TranscriptEntry[] = []
    try {
      // Read only up to `size` bytes — the file may have grown since stat.
      // Reading beyond would add tool_use IDs to the dedup set that haven't
      // been accounted for in fileSize, causing readNewLines to silently skip them.
      const content = readFileChunk(filePath, 0, size)
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) { continue }
        try {
          const entry = JSON.parse(line.trim()) as TranscriptEntry
          // Everything before a compaction left the context: its estimate starts over
          const record = entry as unknown as Record<string, unknown>
          const compaction = compactBoundary(record, session.lastEntryAt)
          if (compaction) {
            resetBreakdown(session)
            session.pastCompactions.push(compaction)
            continue
          }
          if (readRequestRecord(record, session)) continue
          if ((entry.type === 'user' || entry.type === 'assistant') && typeof record.timestamp === 'string') {
            session.lastEntryAt = record.timestamp
          }
          noteSessionSource(record, session)
          // Build dedup sets for tool_use blocks and messages + accumulate token counts
          const isUser = entry.message?.role === 'user' || entry.message?.role === 'human'
          if (entry.message && Array.isArray(entry.message.content)) {
            for (const block of entry.message.content) {
              if (block.type === 'tool_use' && (block as ToolUseBlock).id) {
                const toolBlock = block as ToolUseBlock
                session.seenToolUseIds.add(toolBlock.id)
                // Track subagent names so startWatchingSubagentFile assigns correct names
                // and handleToolResult can resolve the child name on completion
                if (toolBlock.name === 'Agent' || toolBlock.name === 'Task') {
                  const childName = resolveSubagentChildName(toolBlock.input)
                  session.spawnedSubagents.add(childName)
                  this.subagentChildNames.set(toolBlock.id, childName)
                }
                // Track pending tool calls so handleToolResult works after reconnect
                const args = summarizeInput(toolBlock.name, toolBlock.input)
                const rawPath = toolBlock.input.file_path || toolBlock.input.path
                const filePath = typeof rawPath === 'string' ? rawPath : undefined
                session.pendingToolCalls.set(toolBlock.id, {
                  name: toolBlock.name, args, filePath, startTime: Date.now(),
                  ...(toolBlock.input?.run_in_background === true ? { inBackground: true } : {}),
                })
              } else if (block.type === 'tool_result') {
                const resultBlock = block as ToolResultBlock
                // Clear matched pending tool call
                if (resultBlock.tool_use_id) {
                  session.pendingToolCalls.delete(resultBlock.tool_use_id)
                }
                // Accumulate tool result tokens
                session.contextBreakdown.toolResults += estimateTokensFromContent(resultBlock.content)
              } else if (block.type === 'text' && 'text' in block) {
                const text = safeText(block)
                if (text) {
                  const emitRole = isUser ? 'user' : 'assistant'
                  const hashKey = entry.uuid ? `${emitRole}:${entry.uuid}` : `${emitRole}:${text.slice(0, HASH_PREFIX_MAX)}`
                  session.seenMessageHashes.add(hashKey)
                  // Accumulate text tokens
                  if (isUser) { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
                  else { session.contextBreakdown.reasoning += estimateTokensFromText(text) }
                }
              } else if (block.type === 'thinking' && 'thinking' in block) {
                const thinking = safeThinking(block)
                const redactedSig = thinking ? null : redactedThinkingSignature(block)
                if (thinking || redactedSig) {
                  session.seenMessageHashes.add(thinkingHashKey(entry.uuid, thinking || redactedSig || ''))
                  if (thinking) { session.contextBreakdown.reasoning += estimateTokensFromText(thinking) }
                }
              }
            }
          } else if (entry.type === 'user' && typeof entry.message?.content === 'string') {
            const text = entry.message.content.trim()
            if (text) {
              const hashKey = entry.uuid ? `user:${entry.uuid}` : `user:${text.slice(0, HASH_PREFIX_MAX)}`
              session.seenMessageHashes.add(hashKey)
              session.contextBreakdown.userMessages += estimateTokensFromText(text)
            }
          }
          recordTranscriptUsage(entry, ORCHESTRATOR_NAME, session)
          // Extract model from first assistant message
          if (entry.type === 'assistant' && !session.model) {
            session.model = answeringModel(entry.message?.model) ?? session.model
          }
          // Collect emittable entries (user and assistant turns)
          if (entry.type === 'user' || entry.type === 'assistant') {
            catchUpEntries.push(entry)
          }
        } catch (err) { log.debug('Skipping unparseable transcript line:', err) }
      }
      log.info(`Pre-scanned ${session.seenToolUseIds.size} existing tool_use IDs, ${catchUpEntries.length} entries total`)

      return catchUpEntries
    } catch (err) {
      log.error('Pre-scan failed:', err)
      return []
    }
  }

  /** An agent's usage from before it was watched, as one step carrying its totals: the request
   *  shown is the latest of `entries`. Nothing for a session the bridge mod reports. */
  emitUsageCatchUp(agentName: string, entries: readonly unknown[], session: WatchedSession, sessionId: string): void {
    const totals = session.usageTotals.get(agentName)
    if (!totals || isModSession(sessionId)) return
    for (let i = entries.length - 1; i >= 0; i--) {
      const found = parseTranscriptStep(entries[i])
      if (!found) continue
      this.delegate.emit({
        time: this.delegate.elapsed(sessionId),
        type: 'model_step',
        payload: modelStepPayload(agentName, found.step, totals),
      }, sessionId)
      return
    }
  }

  /** Emit message events for pre-existing transcript entries (catch-up on session detection).
   *  Only emits the last user message (the current turn), not the full history. */
  emitCatchUpEntries(entries: TranscriptEntry[], session: WatchedSession, sessionId: string): void {
    this.tellIdleCompaction(session, sessionId)
    // The compactions before it was watched, for the wormhole log
    for (const compaction of session.pastCompactions) {
      this.delegate.emit({
        time: 0,
        type: 'context_compaction',
        payload: compactionPayload(ORCHESTRATOR_NAME, compaction, true),
      }, sessionId)
    }

    // Find the last user entry — that's the current turn
    let lastUserIndex = -1
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].type === 'user') { lastUserIndex = i; break }
    }
    if (lastUserIndex === -1) { return }
    const recentEntries = entries.slice(lastUserIndex)

    for (const entry of recentEntries) {
      const role = entry.type === 'user' ? 'user' : 'assistant'
      const msg = entry.message
      if (!msg) { continue }

      // String content (common for user messages)
      if (typeof msg.content === 'string' && msg.content.trim()) {
        const text = msg.content.trim()
        if (this.isSystemInjectedContent(text)) { continue }
        this.delegate.emit({
          time: 0,
          type: 'message',
          payload: { agent: ORCHESTRATOR_NAME, role, content: text.slice(0, MESSAGE_MAX) },
        }, sessionId)
        continue
      }

      // Array content (text blocks, thinking blocks, tool_use blocks)
      if (!Array.isArray(msg.content)) { continue }
      for (const block of msg.content) {
        if (block.type === 'text' && 'text' in block) {
          const text = safeText(block)
          if (text && !this.isSystemInjectedContent(text)) {
            this.delegate.emit({
              time: 0,
              type: 'message',
              payload: { agent: ORCHESTRATOR_NAME, role, content: text.slice(0, MESSAGE_MAX) },
            }, sessionId)
          }
        }
      }
    }
  }

  /** Extract a human-readable label from the first user message in transcript entries */
  extractSessionLabel(entries: TranscriptEntry[], session: WatchedSession): void {
    if (session.labelSet) return
    for (const entry of entries) {
      if (entry.type !== 'user') continue
      const text = this.extractUserMessageText(entry)
      if (text) {
        this.nameSession(session, text)
        return
      }
    }
  }

  private nameSession(session: WatchedSession, prompt: string): void {
    session.title = titleOf(prompt)
    session.label = this.truncateLabel(session.title)
    session.labelSet = true
  }

  /** Extract text content from a user transcript entry, skipping system-injected tags */
  extractUserMessageText(entry: TranscriptEntry): string | null {
    const msg = entry.message
    if (!msg) return null
    if (typeof msg.content === 'string' && msg.content.trim()) {
      const text = msg.content.trim()
      if (!this.isSystemInjectedContent(text)) return text
      return null
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text' && 'text' in block) {
          const text = safeText(block)
          if (text && !this.isSystemInjectedContent(text)) return text
        }
      }
    }
    return null
  }

  /** Check if text is system-injected context (not a real user/assistant message) */
  isSystemInjectedContent(text: string): boolean {
    return SYSTEM_CONTENT_PREFIXES.some(prefix => text.startsWith(prefix))
  }

  /** Truncate to first line, max chars — fits in a tab */
  truncateLabel(text: string): string {
    const firstLine = text.split('\n')[0].trim()
    if (firstLine.length <= SESSION_LABEL_MAX) return firstLine
    return firstLine.slice(0, SESSION_LABEL_TRUNCATED) + '..'
  }

  /** Update session label on first user message and notify the web app */
  maybeSetSessionLabel(entry: TranscriptEntry, sessionId: string): void {
    const session = this.delegate.getSession(sessionId)
    if (!session || session.labelSet) return
    if (entry.type !== 'user') return
    const text = this.extractUserMessageText(entry)
    if (!text) return
    this.nameSession(session, text)
    this.delegate.fireSessionLifecycle({ type: 'updated', sessionId, label: session.label })
  }
}
