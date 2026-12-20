import {
  type Agent,
  type TimelineEntry,
  emptyContextBreakdown,
  endsWithParent,
} from '@/lib/agent-types'
import { COLORS, endReasonStyle } from '@/lib/colors'
import { AGENT_SPAWN_DISTANCE } from '@/lib/canvas-constants'
import { asWorkflow, latestOfRun, WORKFLOW_STEP_ANGLE } from '@/lib/workflow'
import { pushTimelineBlock, type ProcessEventContext, type MutableEventState } from './process-event'
import { edgeId, asString, asBoolean, asNumber } from './types'
import { agentWindow } from '@/lib/context-window'
import { addMarker, findMain } from './handle-session-events'

export function handleAgentSpawn(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const name = asString(payload.name)
  const parentId = typeof payload.parent === 'string' ? payload.parent : undefined
  const isMain = asBoolean(payload.isMain)
  const task = typeof payload.task === 'string' ? payload.task : undefined
  const model = typeof payload.model === 'string' ? payload.model : undefined
  const runtime = payload.runtime === 'codex' ? 'codex' as const : undefined
  const isTeammate = payload.isTeammate === true ? true : undefined
  const isFork = payload.fork === true ? true : undefined
  const isBackground = payload.background === true ? true : undefined
  const workflow = asWorkflow(payload.workflow)
  // An agent of a paused run starting again is its resume: the run runs again
  if (workflow) setWorkflowStatus(state, workflow.runId, undefined)
  // Where its agent file says it compacts (autoCompactWindow, 2.1.296+), as the bridge mod read it;
  // nowhere where the session's auto-compaction is off
  const isAutoCompactOff = findMain(state.agents)?.autoCompact === false
  const compactThreshold = !isAutoCompactOff && typeof payload.autoCompactWindow === 'number' && payload.autoCompactWindow > 0
    ? payload.autoCompactWindow
    : undefined

  // If the agent already exists (e.g. session resuming after inactivity, or a finished subagent
  // resumed, 2.1.299+), reactivate it instead of replacing — preserves accumulated stats.
  const existing = state.agents.get(name)
  if (existing) {
    if (payload.resumed === true) addMarker(state, existing, currentTime, 'resumed', COLORS.complete)
    state.agents.set(name, {
      ...existing,
      state: 'idle',
      ...(task ? { task } : {}),
      ...(model ? { model, ...agentWindow(model, undefined, existing.measuredWindow, ctx.getContextWindowSize(model)) } : {}),
      ...(runtime ? { runtime } : {}),
      // A workflow run started again reuses its agents' names: they belong to the new run now
      ...(workflow ? { workflow } : {}),
      ...(compactThreshold ? { compactThreshold } : isAutoCompactOff ? { compactThreshold: undefined } : {}),
      ...(isBackground ? { isBackground } : {}),
    })
    return
  }

  let x = 0, y = 0
  if (parentId) {
    const parent = state.agents.get(parentId)
    if (parent) {
      // Collect angles of existing siblings so we can avoid spawning too close
      const siblingAngles: number[] = []
      for (const a of state.agents.values()) {
        if (a.parentId === parentId && a.id !== name) {
          siblingAngles.push(Math.atan2(a.y - parent.y, a.x - parent.x))
        }
      }

      // A workflow's agents line up beside the one the run started before them
      const runBefore = workflow && latestOfRun(state.agents.values(), parentId, workflow)
      let angle: number
      if (runBefore) {
        angle = Math.atan2(runBefore.y - parent.y, runBefore.x - parent.x) + WORKFLOW_STEP_ANGLE
      } else if (siblingAngles.length === 0) {
        // First child: use hash-based angle
        const hash = name.split('').reduce((h, c) => ((h << 5) - h) + c.charCodeAt(0), 0)
        angle = (Math.abs(hash) % 360) * (Math.PI / 180)
      } else {
        // Find the largest angular gap between existing siblings and place in the middle
        siblingAngles.sort((a, b) => a - b)
        let bestGap = 0
        let bestMid = 0
        for (let i = 0; i < siblingAngles.length; i++) {
          const next = i + 1 < siblingAngles.length ? siblingAngles[i + 1] : siblingAngles[0] + Math.PI * 2
          const gap = next - siblingAngles[i]
          if (gap > bestGap) {
            bestGap = gap
            bestMid = siblingAngles[i] + gap / 2
          }
        }
        angle = bestMid
      }

      x = parent.x + Math.cos(angle) * AGENT_SPAWN_DISTANCE
      y = parent.y + Math.sin(angle) * AGENT_SPAWN_DISTANCE
    }
  }

  const agent: Agent = {
    id: name, name, state: 'idle',
    parentId: parentId || null,
    tokensUsed: 0, tokensMax: ctx.getContextWindowSize(model),
    contextBreakdown: emptyContextBreakdown(),
    toolCalls: 0, timeAlive: 0,
    x, y, vx: 0, vy: 0,
    pinned: false, isMain,
    ...(isTeammate ? { isTeammate } : {}),
    ...(isFork ? { isFork } : {}),
    ...(isBackground ? { isBackground } : {}),
    ...(workflow ? { workflow } : {}),
    ...(compactThreshold ? { compactThreshold } : {}),
    ...(runtime ? { runtime } : {}),
    ...(model ? { model } : {}),
    task,
    spawnTime: currentTime,
    opacity: 0, scale: 0.3,
    messageBubbles: [],
  }
  state.agents.set(name, agent)

  if (parentId) {
    state.edges.push({ id: edgeId(parentId, name), from: parentId, to: name, type: 'parent-child', opacity: 0 })
  }

  const timelineEntry: TimelineEntry = {
    id: `timeline-${name}`,
    agentId: name,
    agentName: name,
    startTime: currentTime,
    blocks: [],
  }
  pushTimelineBlock(timelineEntry, currentTime, { type: 'idle', label: 'Starting', color: COLORS.idle }, ctx)
  state.timelineEntries.set(name, timelineEntry)
  if (payload.resumed === true) addMarker(state, agent, currentTime, 'resumed', COLORS.complete)

  state.conversations.set(name, [])

  if (!ctx.skipForceSync) {
    setTimeout(() => ctx.syncForceSimulation(state.agents, state.edges), 0)
  }
}

export function handleAgentComplete(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const name = asString(payload.name)
  const agent = state.agents.get(name)
  if (agent && agent.state !== 'complete') {
    // Stopped (one agent of a workflow Claude stopped while the run goes on, 2.1.333) or failed,
    // where the bridge mod said: not the same as done
    const endReason = payload.endReason === 'stopped' || payload.endReason === 'failed' ? payload.endReason : undefined
    const end = endReason ? endReasonStyle(endReason) : { label: 'Done', color: COLORS.complete }
    state.agents.set(name, { ...agent, state: 'complete', completeTime: currentTime, ...(endReason ? { endReason } : {}) })

    const entry = state.timelineEntries.get(name)
    if (entry) {
      pushTimelineBlock(entry, currentTime, { type: 'complete', label: end.label, color: end.color, endTime: currentTime }, ctx)
      entry.endTime = currentTime
    }
    if (endReason) addMarker(state, agent, currentTime, endReason, end.color)

    const isSessionEnd = payload.sessionEnd === true
    const agentsToComplete = [name]
    for (const [childId, childAgent] of state.agents) {
      if (childAgent.parentId === name && childAgent.state !== 'complete' && endsWithParent(childAgent, isSessionEnd)) {
        state.agents.set(childId, { ...childAgent, state: 'complete', completeTime: currentTime })
        agentsToComplete.push(childId)
        const childEntry = state.timelineEntries.get(childId)
        if (childEntry) {
          pushTimelineBlock(childEntry, currentTime, { type: 'complete', label: 'Done', color: COLORS.complete, endTime: currentTime }, ctx)
          childEntry.endTime = currentTime
        }
      }
    }

    for (const [tcId, tc] of state.toolCalls) {
      // An MCP call in the background goes on past its agent's turn, until its notification
      if (agentsToComplete.includes(tc.agentId) && tc.state === 'running' && !tc.background) {
        state.toolCalls.set(tcId, { ...tc, state: 'complete', completeTime: currentTime })
      }
    }
  }
}

export function handlePermissionRequested(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  // A subagent the hooks name differently from the transcript isn't on the canvas: show its wait on
  // the main agent, as before the hooks named the agent that asked
  const named = asString(payload.agent)
  const agentName = state.agents.has(named)
    ? named
    : [...state.agents.entries()].find(([, a]) => a.isMain)?.[0]
  const agent = agentName === undefined ? undefined : state.agents.get(agentName)
  if (agentName === undefined || !agent || agent.state === 'complete') return

  // The PermissionRequest hook says what for; the Notification hook and the transcript only that it waits
  const tool = asString(payload.tool)
  const detail = tool ? asString(payload.message, tool) : undefined
  // Why it asks, where the bridge mod said: the organization's requirement, or the rule
  const why = asString(payload.why) || undefined
  if (agent.state === 'waiting_permission') {
    // The same wait, reported again by another source: keep one block, and the most precise detail
    if (detail) state.agents.set(agentName, { ...agent, pendingPermission: detail, permissionWhy: why ?? agent.permissionWhy })
    return
  }
  state.agents.set(agentName, { ...agent, state: 'waiting_permission', pendingPermission: detail, permissionWhy: why })

  const entry = state.timelineEntries.get(agentName)
  if (entry) {
    const label = tool ? `Permission: ${tool}` : 'Permission'
    pushTimelineBlock(entry, currentTime, { type: 'idle', label, color: COLORS.waiting_permission }, ctx)
  }
}

export function handleAgentIdle(
  payload: Record<string, unknown>,
  state: MutableEventState,
): void {
  const idleName = asString(payload.name)
  const idleAgent = state.agents.get(idleName)
  if (idleAgent && (idleAgent.state === 'tool_calling' || idleAgent.state === 'waiting_permission')) {
    state.agents.set(idleName, { ...idleAgent, state: 'thinking', currentTool: undefined, pendingPermission: undefined, waitingFor: undefined })
  } else if (idleAgent?.waitingFor) {
    state.agents.set(idleName, { ...idleAgent, waitingFor: undefined })
  }
}

/** A subagent's or teammate's state as the engine reports it (the bridge mod, Claude Code
 *  2.1.289+): idle between messages, or waiting on its own background work */
export function handleAgentStatus(
  payload: Record<string, unknown>,
  state: MutableEventState,
): void {
  const name = asString(payload.name)
  const found = state.agents.get(name)
  if (!found || found.state === 'complete' || found.state === 'error') return
  // Its launch answered at once: it was sent to the background, and works on
  const agent = payload.background === true && !found.isBackground ? { ...found, isBackground: true } : found
  if (agent !== found) state.agents.set(name, agent)
  const status = asString(payload.status)
  if (status === 'idle' || status === 'waiting') {
    if (agent.state === 'waiting_permission') return // the dialog is the more specific
    state.agents.set(name, { ...agent, state: status === 'idle' ? 'idle' : 'paused', currentTool: undefined })
  } else if (status === 'running' && (agent.state === 'idle' || agent.state === 'paused')) {
    state.agents.set(name, { ...agent, state: 'thinking' })
  }
}

export function handleModelDetected(
  payload: Record<string, unknown>,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const agentName = asString(payload.agent)
  const model = asString(payload.model)
  const agent = state.agents.get(agentName)
  if (agent) {
    // The window Claude Code named for this model stands over the family's guess
    const window = agentWindow(model, asNumber(payload.contextWindow), agent.measuredWindow, ctx.getContextWindowSize(model))
    const { measuredWindow: _old, ...rest } = agent
    state.agents.set(agentName, { ...rest, model, ...window })
  }
}

/** A workflow run stopped, paused, failed or ended (its task notification, 2.1.321): each of its
 *  agents carries how it stands */
export function handleWorkflowStatus(payload: Record<string, unknown>, state: MutableEventState): void {
  const runId = asString(payload.runId)
  const status = asString(payload.status)
  if (!runId || !status) return
  setWorkflowStatus(state, runId, status)
}

function setWorkflowStatus(state: MutableEventState, runId: string, status: string | undefined): void {
  for (const [id, a] of state.agents) {
    if (a.workflow?.runId !== runId || a.workflow.status === status) continue
    const { status: _old, ...place } = a.workflow
    state.agents.set(id, { ...a, workflow: status ? { ...place, status } : place })
  }
}
