/**
 * Shared relay module — receives agent events and streams them to SSE clients.
 * Used by both the dev relay server and the standalone app.
 */
import * as http from 'http'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

import { HookServer } from '../core/src/hook-server'
import { AgentEvent, SessionInfo, SessionLifecycleEvent, WatchedSession } from '../core/src/protocol'
import { projectName } from '../core/src/project'
import { TranscriptParser } from '../core/src/transcript-parser'
import { readNewFileLines, foldPathCase } from '../core/src/fs-utils'
import { scanSubagentsDir, readSubagentNewLines } from '../core/src/subagent-watcher'
import { handlePermissionDetection } from '../core/src/permission-detection'
import { CodexSessionWatcher } from '../core/src/codex-session-watcher'
import {
  INACTIVITY_TIMEOUT_MS, RETIRE_SESSION_MS, SCAN_INTERVAL_MS, ACTIVE_SESSION_AGE_S, POLL_FALLBACK_MS,
  SESSION_ID_DISPLAY, ORCHESTRATOR_NAME,
  HOOK_SERVER_NOT_STARTED, WORKSPACE_HASH_LENGTH,
} from '../core/src/constants'
import { createWatchedSession } from '../core/src/watched-session'
import { setLogLevel } from '../core/src/logger'
import { createEventHistory } from './event-history'
import { turnEndEvent } from './catch-up'

const DISCOVERY_DIR = path.join(os.homedir(), '.claude', 'agent-flow')
const CLAUDE_DIR = path.join(os.homedir(), '.claude', 'projects')

let relayCreated = false
let verbose = false

function log(...args: unknown[]) {
  if (verbose) console.log(...args)
}

// ─── SSE client management ──────────────────────────────────────────────────

const sseClients = new Set<http.ServerResponse>()

function sendSSE(res: http.ServerResponse, data: unknown) {
  try { res.write(`data: ${JSON.stringify(data)}\n\n`) } catch {
    sseClients.delete(res)
  }
}

function broadcast(data: string) {
  for (const res of sseClients) {
    try { res.write(`data: ${data}\n\n`) } catch {
      sseClients.delete(res)
    }
  }
}

// ─── Event buffering ────────────────────────────────────────────────────────

const history = createEventHistory()

/** While a transcript is first read: when it was last written, which is when what it holds happened */
let catchingUpAt: number | undefined
const happenedAt = () => catchingUpAt ?? Date.now()

function broadcastEvent(event: AgentEvent) {
  const sid = event.sessionId?.slice(0, SESSION_ID_DISPLAY) || '?'
  log(`[event] ${event.type} (session ${sid})`)

  broadcast(JSON.stringify({ type: 'agent-event', event: history.add(event, event.at ?? happenedAt()) }))
}

function broadcastSessionLifecycle(type: SessionLifecycleEvent['type'], sessionId: string, label: string) {
  if (type === 'started') {
    broadcast(JSON.stringify({
      type: 'session-started',
      session: {
        id: sessionId, label, startTime: happenedAt(), lastActivityTime: happenedAt(),
        ...sessionInfo(sessionId), status: 'active',
      } satisfies SessionInfo,
    }))
  } else if (type === 'ended') {
    broadcast(JSON.stringify({ type: 'session-ended', sessionId }))
  } else if (type === 'updated') {
    const { title, cwd, project } = sessionInfo(sessionId) ?? {}
    broadcast(JSON.stringify({ type: 'session-updated', sessionId, label, title, cwd, project }))
  }
}

/** What the web is told of a session, whichever runtime it is */
function sessionInfo(sessionId: string): SessionInfo | undefined {
  const session = sessions.get(sessionId)
  return session ? claudeSessionInfo(session) : codexWatcher?.getActiveSessions().find(s => s.id === sessionId)
}

function claudeSessionInfo(session: WatchedSession): SessionInfo {
  return {
    id: session.sessionId, label: session.label,
    status: session.sessionCompleted ? 'completed' : 'active',
    startTime: session.sessionStartTime, lastActivityTime: session.lastActivityTime,
    ...(session.title ? { title: session.title } : {}),
    ...(session.cwd ? { cwd: session.cwd, project: projectName(session.cwd) } : {}),
  }
}

// ─── Session watcher ────────────────────────────────────────────────────────

const sessions = new Map<string, WatchedSession>()
let codexWatcher: CodexSessionWatcher | null = null

function elapsed(sessionId?: string): number {
  if (sessionId) {
    const session = sessions.get(sessionId)
    if (session) return (Date.now() - session.sessionStartTime) / 1000
  }
  return 0
}

function emitContextUpdate(agentName: string, session: WatchedSession, sessionId?: string) {
  const bd = session.contextBreakdown
  const total = bd.systemPrompt + bd.userMessages + bd.toolResults + bd.reasoning + bd.subagentResults
  broadcastEvent({
    time: elapsed(sessionId),
    type: 'context_update',
    payload: { agent: agentName, tokens: total, breakdown: { ...bd } },
    sessionId,
  })
}

function emitEvent(event: AgentEvent, sessionId?: string) {
  broadcastEvent(sessionId ? { ...event, sessionId } : event)
}

const parser = new TranscriptParser({
  emit: emitEvent,
  elapsed,
  getSession: (sessionId: string) => sessions.get(sessionId),
  fireSessionLifecycle: (event) => broadcastSessionLifecycle(event.type, event.sessionId, event.label),
  emitContextUpdate,
})

const watcherDelegate = {
  emit: emitEvent,
  elapsed,
  getSession: (sessionId: string) => sessions.get(sessionId),
  getLastActivityTime: (sessionId: string) => sessions.get(sessionId)?.lastActivityTime,
  resetInactivityTimer: (sessionId: string) => resetInactivityTimer(sessionId),
}

function resetInactivityTimer(sessionId: string) {
  const session = sessions.get(sessionId)
  if (!session) return

  const wasCompleted = session.sessionCompleted
  session.lastActivityTime = happenedAt()
  session.sessionCompleted = false

  if (wasCompleted) {
    broadcastEvent({
      time: elapsed(sessionId),
      type: 'agent_spawn',
      payload: { name: ORCHESTRATOR_NAME, isMain: true, task: session.label, ...(session.model ? { model: session.model } : {}) },
      sessionId,
    })
    broadcastSessionLifecycle('started', sessionId, session.label)
  }

  if (session.inactivityTimer) clearTimeout(session.inactivityTimer)
  session.inactivityTimer = setTimeout(() => {
    if (!session.sessionCompleted && session.sessionDetected) {
      log(`[session] ${sessionId.slice(0, SESSION_ID_DISPLAY)} inactive`)
      session.sessionCompleted = true
      broadcastEvent({
        time: elapsed(sessionId),
        type: 'agent_complete',
        // Gone quiet, which is not a turn's end: a wait for you can outlast it
        payload: { name: ORCHESTRATOR_NAME, inactive: true },
        sessionId,
      })
      broadcastSessionLifecycle('ended', sessionId, session.label)
    }
  }, Math.max(0, INACTIVITY_TIMEOUT_MS - (Date.now() - session.lastActivityTime)))
}

/** Lets go of a session nothing has happened in for hours: with every project followed, they add up.
 *  Written to again, the next scan takes it up afresh */
function retireSession(session: WatchedSession) {
  sessions.delete(session.sessionId)
  closeSession(session)
  history.forget(session.sessionId)
  broadcast(JSON.stringify({ type: 'session-removed', sessionId: session.sessionId }))
}

function closeSession(session: WatchedSession) {
  session.fileWatcher?.close()
  session.subagentsDirWatcher?.close()
  for (const sub of session.subagentWatchers.values()) {
    sub.watcher?.close()
    if (sub.permissionTimer) clearTimeout(sub.permissionTimer)
  }
  if (session.pollTimer) clearInterval(session.pollTimer)
  if (session.inactivityTimer) clearTimeout(session.inactivityTimer)
  if (session.permissionTimer) clearTimeout(session.permissionTimer)
}

function watchSession(sessionId: string, filePath: string, writtenAt: number) {
  catchingUpAt = writtenAt
  try { startWatching(sessionId, filePath) } finally { catchingUpAt = undefined }
}

function startWatching(sessionId: string, filePath: string) {
  const defaultLabel = `Session ${sessionId.slice(0, SESSION_ID_DISPLAY)}`
  const session = createWatchedSession(sessionId, filePath, { label: defaultLabel, lastActivityTime: happenedAt() })
  sessions.set(sessionId, session)

  const stat = fs.statSync(filePath)
  const catchUpEntries = parser.prescanExistingContent(filePath, stat.size, session)
  session.fileSize = stat.size
  parser.extractSessionLabel(catchUpEntries, session)

  broadcastSessionLifecycle('started', sessionId, session.label)
  broadcastEvent({
    time: 0, type: 'agent_spawn',
    payload: { name: ORCHESTRATOR_NAME, isMain: true, task: session.label, ...(session.model ? { model: session.model } : {}) },
    sessionId,
  })
  session.sessionDetected = true

  emitContextUpdate(ORCHESTRATOR_NAME, session, sessionId)
  parser.emitUsageCatchUp(ORCHESTRATOR_NAME, catchUpEntries, session, sessionId)
  parser.emitCatchUpEntries(catchUpEntries, session, sessionId)
  const turnEnd = turnEndEvent(catchUpEntries)
  if (turnEnd) emitEvent(turnEnd, sessionId)

  session.fileWatcher = fs.watch(filePath, (eventType) => {
    if (eventType === 'change') readNewLines(sessionId)
  })

  session.pollTimer = setInterval(() => {
    readNewLines(sessionId)
    for (const [subPath] of session.subagentWatchers) {
      readSubagentNewLines(watcherDelegate, parser, subPath, sessionId)
    }
    scanSubagentsDir(watcherDelegate, parser, sessionId)
  }, POLL_FALLBACK_MS)

  session.subagentsDir = path.join(path.dirname(filePath), sessionId, 'subagents')
  scanSubagentsDir(watcherDelegate, parser, sessionId)
  resetInactivityTimer(sessionId)

  log(`[session] Watching ${sessionId.slice(0, SESSION_ID_DISPLAY)} — "${session.label}"`)
}

function readNewLines(sessionId: string) {
  const session = sessions.get(sessionId)
  if (!session) return

  const result = readNewFileLines(session.filePath, session.fileSize)
  if (!result) return
  session.fileSize = result.newSize
  const { cwd } = session
  for (const line of result.lines) {
    parser.processTranscriptLine(line, ORCHESTRATOR_NAME, session.pendingToolCalls, session.seenToolUseIds, sessionId, session.seenMessageHashes)
  }

  // A transcript started empty says where it runs only now
  if (session.cwd !== cwd) broadcastSessionLifecycle('updated', sessionId, session.label)

  handlePermissionDetection(watcherDelegate, ORCHESTRATOR_NAME, session.pendingToolCalls, session, sessionId, session.sessionCompleted, true)
  scanSubagentsDir(watcherDelegate, parser, sessionId)
  resetInactivityTimer(sessionId)
}

// ─── Session scanner ────────────────────────────────────────────────────────

/** The folder's name among Claude Code's project directories */
function encodeWorkspace(workspace: string): string {
  return normalizePath(workspace).replace(/[^a-zA-Z0-9]/g, '-')
}

/** Whether a project directory is the workspace's (its name, encoded and case-folded) or one below it:
 *  every one is without a workspace */
function isFollowed(dirName: string, encoded: string | undefined): boolean {
  if (!encoded) return true
  const name = foldPathCase(dirName)
  return name === encoded || name.startsWith(encoded + '-')
}

function scanForActiveSessions(workspace: string | undefined) {
  if (!fs.existsSync(CLAUDE_DIR)) return

  // Case-folded on Windows — some shells report `c:\...` while Claude Code
  // encodes `C--...`, so exact string matching never found the project dir there.
  const encoded = workspace && foldPathCase(encodeWorkspace(workspace))
  const dirsToScan: string[] = []
  try {
    for (const dir of fs.readdirSync(CLAUDE_DIR, { withFileTypes: true })) {
      if (dir.isDirectory() && isFollowed(dir.name, encoded)) dirsToScan.push(path.join(CLAUDE_DIR, dir.name))
    }
  } catch {
    // readdir failed — fall back to the exact-match dir if it exists
    const projectDir = workspace && path.join(CLAUDE_DIR, encodeWorkspace(workspace))
    if (projectDir && fs.existsSync(projectDir)) dirsToScan.push(projectDir)
  }

  for (const dirPath of dirsToScan) {
    try {
      const files = fs.readdirSync(dirPath)
      const names = new Set(files)
      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue
        const sessionId = path.basename(file, '.jsonl')
        if (sessions.has(sessionId)) continue
        const filePath = path.join(dirPath, file)
        const stat = fs.statSync(filePath)

        let newestMtime = stat.mtimeMs
        const subagentsDir = path.join(dirPath, sessionId, 'subagents')
        try {
          if (names.has(sessionId) && fs.existsSync(subagentsDir)) {
            for (const subFile of fs.readdirSync(subagentsDir)) {
              if (!subFile.endsWith('.jsonl')) continue
              const subStat = fs.statSync(path.join(subagentsDir, subFile))
              if (subStat.mtimeMs > newestMtime) newestMtime = subStat.mtimeMs
            }
          }
        } catch {}

        const ageSeconds = (Date.now() - newestMtime) / 1000
        if (ageSeconds <= ACTIVE_SESSION_AGE_S) {
          watchSession(sessionId, filePath, newestMtime)
        }
      }
    } catch {}
  }

  for (const session of [...sessions.values()]) {
    if (Date.now() - session.lastActivityTime > RETIRE_SESSION_MS) retireSession(session)
  }
  // Known from a hook alone: opened and closed without a prompt, or closed long after it was retired
  history.prune(id => !!sessionInfo(id), Date.now() - INACTIVITY_TIMEOUT_MS)
}

// ─── Discovery file ─────────────────────────────────────────────────────────

function normalizePath(p: string): string {
  let resolved = path.resolve(p)
  try { resolved = fs.realpathSync(resolved) } catch {}
  return resolved
}

function hashWorkspace(workspace: string): string {
  return crypto.createHash('sha256').update(normalizePath(workspace)).digest('hex').slice(0, WORKSPACE_HASH_LENGTH)
}

let discoveryFilePath: string | null = null

function writeDiscoveryFile(port: number, workspace: string) {
  if (!fs.existsSync(DISCOVERY_DIR)) fs.mkdirSync(DISCOVERY_DIR, { recursive: true })
  const hash = hashWorkspace(workspace)
  discoveryFilePath = path.join(DISCOVERY_DIR, `${hash}-${process.pid}.json`)
  fs.writeFileSync(discoveryFilePath, JSON.stringify({ port, pid: process.pid, workspace: normalizePath(workspace) }, null, 2) + '\n')
}

function removeDiscoveryFile() {
  if (discoveryFilePath) {
    try { fs.unlinkSync(discoveryFilePath) } catch {}
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

export interface Relay {
  /** Handle an incoming SSE connection */
  handleSSE: (req: http.IncomingMessage, res: http.ServerResponse) => void
  /** Clean up all resources */
  dispose: () => void
}

export type RelayRuntimeMode = 'claude' | 'codex' | 'auto'

export interface RelayOptions {
  /** Follow only the sessions in this folder and below it: every one on the machine when left out */
  workspace?: string
  verbose?: boolean
  /** Which runtimes to watch. Defaults to AGENT_FLOW_RUNTIME env var, or 'auto'. */
  runtime?: RelayRuntimeMode
}

function resolveRuntimeMode(explicit?: RelayRuntimeMode): RelayRuntimeMode {
  if (explicit === 'claude' || explicit === 'codex' || explicit === 'auto') return explicit
  const raw = process.env.AGENT_FLOW_RUNTIME
  return raw === 'claude' || raw === 'codex' ? raw : 'auto'
}

export async function createRelay(options: RelayOptions): Promise<Relay> {
  const { workspace } = options
  verbose = options.verbose ?? false
  // Keep warnings visible without --verbose — actionable hints (e.g. "Codex
  // sessions exist but none match this workspace") must reach the user.
  if (!verbose) setLogLevel('warn')
  if (relayCreated) {
    throw new Error('createRelay() can only be called once per process')
  }
  relayCreated = true

  const mode = resolveRuntimeMode(options.runtime)
  const wantClaude = mode === 'claude' || mode === 'auto'
  const wantCodex = mode === 'codex' || mode === 'auto'
  log(`[relay] Runtime mode: ${mode} (watching: ${[wantClaude && 'claude', wantCodex && 'codex'].filter(Boolean).join(', ')})`)

  let hookServer: HookServer | null = null
  let scanInterval: NodeJS.Timeout | null = null
  let projectDirWatcher: fs.FSWatcher | null = null

  if (wantClaude) {
    hookServer = new HookServer()
    const hookPort = await hookServer.start()
    if (hookPort === HOOK_SERVER_NOT_STARTED) {
      throw new Error('Failed to start hook server (port in use)')
    }

    hookServer.onEvent((event: AgentEvent) => {
      broadcastEvent(event)
    })

    // The hooks and the mod look for a host whose folder contains theirs. Following everything, that
    // is the home folder: a session outside it is read from its transcript alone
    writeDiscoveryFile(hookPort, workspace ?? os.homedir())

    scanForActiveSessions(workspace)
    scanInterval = setInterval(() => scanForActiveSessions(workspace), SCAN_INTERVAL_MS)

    // One folder's sessions show up at once; for all of them, the scan each second is enough
    const projectDir = workspace && path.join(CLAUDE_DIR, encodeWorkspace(workspace))
    if (projectDir && fs.existsSync(projectDir)) {
      try {
        projectDirWatcher = fs.watch(projectDir, (_eventType, filename) => {
          if (filename?.endsWith('.jsonl')) scanForActiveSessions(workspace)
        })
      } catch {}
    }
  }

  // ─── Codex runtime ────────────────────────────────────────────────────────
  // Watch Codex rollouts in parallel. No-op if ~/.codex/sessions doesn't
  // exist or no sessions match the workspace.
  if (wantCodex) {
    codexWatcher = new CodexSessionWatcher(workspace)
    codexWatcher.onEvent((event) => broadcastEvent(event))
    codexWatcher.onSessionLifecycle((lifecycle) => {
      broadcastSessionLifecycle(lifecycle.type, lifecycle.sessionId, lifecycle.label)
    })
    codexWatcher.start()
  }

  let relayDisposed = false

  return {
    handleSSE(req: http.IncomingMessage, res: http.ServerResponse) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      })

      sseClients.add(res)
      log(`[sse] Client connected (${sseClients.size} total)`)

      req.on('close', () => {
        sseClients.delete(res)
        log(`[sse] Client disconnected (${sseClients.size} total)`)
      })

      // Send current session list (Claude + Codex)
      const sessionList: SessionInfo[] = []
      for (const session of sessions.values()) {
        if (!session.sessionDetected) continue
        sessionList.push(claudeSessionInfo(session))
      }
      if (codexWatcher) sessionList.push(...codexWatcher.getActiveSessions())
      // None is news too: a page that reconnects may still show some
      sendSSE(res, { type: 'session-list', sessions: sessionList })

      // Replay every session's history, the most recent active one's first
      const sorted = sessionList.toSorted((a, b) => {
        const aActive = a.status === 'active' ? 1 : 0
        const bActive = b.status === 'active' ? 1 : 0
        if (aActive !== bActive) return bActive - aActive
        return b.lastActivityTime - a.lastActivityTime
      })
      for (const { id } of sorted) {
        const events = history.of(id)
        if (events.length > 0) sendSSE(res, { type: 'agent-event-batch', events })
      }
    },

    dispose() {
      // Defense in depth — server.ts already guards cleanup(), but direct
      // callers or hot-reload could call this twice.
      if (relayDisposed) return
      relayDisposed = true
      if (wantClaude) {
        removeDiscoveryFile()
        hookServer?.dispose()
        if (scanInterval) clearInterval(scanInterval)
        projectDirWatcher?.close()
        for (const session of sessions.values()) closeSession(session)
      }
      codexWatcher?.dispose()
    },
  }
}
