import { useEffect, useState, useCallback, useRef } from 'react'
import type { RelayMessage, AgentEvent, SessionInfo } from '@/lib/bridge-types'
import { SimulationEvent } from '@/lib/agent-types'
import { applySkyEvent, createSkySession, realWait, type SkySession } from '@/lib/session-sky'
import { createSkyDemo } from '@/lib/sky-demo'

interface BridgeHookResult {
  /** Events received from the relay, converted to SimulationEvent format */
  pendingEvents: readonly SimulationEvent[]
  /** Call after consuming events to clear the queue */
  consumeEvents: () => void
  /** Whether to play the demo session rather than follow a relay */
  useMockData: boolean
  /** Known sessions from the relay */
  sessions: SessionInfo[]
  /** Currently selected session ID */
  selectedSessionId: string | null
  /** Select a session to view (does not flush events — call flushSessionEvents after state swap). */
  selectSession: (sessionId: string | null) => void
  /** Flush buffered events for a session into pending. Call from useLayoutEffect after state swap. */
  flushSessionEvents: (sessionId: string, fromIndex?: number) => void
  /** A session's events so far (for save/restore): another array once the relay has let go of the
   *  session and taken it up again */
  getSessionHistory: (sessionId: string) => readonly SimulationEvent[]
  /** Changes when the session on screen starts a new history */
  restarts: number
  /** Ref to the currently selected session ID — updated synchronously, not via React state */
  selectedSessionIdRef: React.RefObject<string | null>
  /** Session IDs that have received events while not selected */
  sessionsWithActivity: Set<string>
  /** Remove a session from the list */
  removeSession: (sessionId: string) => void
  /** Every session's summary, for the sky: changed in place as events arrive */
  sky: ReadonlyMap<string, SkySession>
  /** How many sessions wait on your answer or permission */
  needsYou: number
}

/** How often the demo's sky moves on, ms */
const SKY_DEMO_TICK_MS = 250

/** Set at build time: the demo page plays the mock scenario, every other one follows a relay */
const IS_DEMO = import.meta.env.AGENT_FLOW_DEMO !== '0'

/**
 * Follows a relay's sessions over SSE, in the standalone app and `pnpm run dev`.
 * In the demo, returns useMockData=true and no events, and a sky of made-up sessions.
 *
 * Supports multi-session: events are buffered per-session so switching
 * sessions replays the correct event history.
 */
export function useRelayBridge(): BridgeHookResult {
  const pendingEventsRef = useRef<SimulationEvent[]>([])
  const [, setEventVersion] = useState(0) // trigger re-render on new events

  // Session state
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const selectedSessionIdRef = useRef<string | null>(null)
  const sessionEventsRef = useRef<Map<string, SimulationEvent[]>>(new Map())
  /** True while a session switch is pending (between auto-select and useLayoutEffect).
   *  Prevents the animation frame from processing events in the wrong simulation context. */
  const sessionSwitchPendingRef = useRef(false)
  const [sessionsWithActivity, setSessionsWithActivity] = useState<Set<string>>(new Set())

  const skyRef = useRef<Map<string, SkySession>>(new Map())
  const [needsYou, setNeedsYou] = useState(0)
  const dismissedSessionsRef = useRef<Map<string, SessionInfo>>(new Map())
  /** When the latest event of each session happened: a reconnected relay replays what we have */
  const seenUntilRef = useRef<Map<string, number>>(new Map())
  const [restarts, setRestarts] = useState(0)
  /** The session on screen, once the relay has let go of it: it stays until you leave it */
  const releasedRef = useRef<string | null>(null)

  /** Drops a session's history: what comes next is a new one */
  const forgetEvents = useCallback((sessionId: string) => {
    if (releasedRef.current === sessionId) releasedRef.current = null
    seenUntilRef.current.delete(sessionId)
    sessionEventsRef.current.delete(sessionId)
  }, [])
  /** Its events so far, in the array the next ones join */
  const historyOf = useCallback((sessionId: string): SimulationEvent[] => {
    const known = sessionEventsRef.current.get(sessionId)
    if (known) return known
    const events: SimulationEvent[] = []
    sessionEventsRef.current.set(sessionId, events)
    return events
  }, [])
  /** Holds events back until the consumer has swapped the simulation and flushes them: one landing
   *  in between would play in the wrong session */
  const holdEvents = useCallback(() => {
    sessionSwitchPendingRef.current = true
    pendingEventsRef.current.length = 0
  }, [])
  const show = useCallback((sessionId: string | null) => {
    holdEvents()
    selectedSessionIdRef.current = sessionId
    setSelectedSessionId(sessionId)
  }, [holdEvents])
  const countNeedsYou = useCallback(() => {
    let count = 0
    for (const s of skyRef.current.values()) if (s.info && realWait(s)) count++
    setNeedsYou(count)
  }, [])

  useEffect(() => {
    const sky = skyRef.current
    const seenUntil = seenUntilRef.current
    const skySession = (id: string, at: number) => {
      const session = sky.get(id) ?? createSkySession(id, at)
      sky.set(id, session)
      return session
    }
    const describe = (info: SessionInfo) => { skySession(info.id, info.lastActivityTime).info = info }
    /** The relay no longer follows it. Whether it can go from the page too: the one on screen stays */
    const release = (id: string): boolean => {
      sky.delete(id)
      if (id === selectedSessionIdRef.current) { releasedRef.current = id; return false }
      forgetEvents(id)
      return true
    }
    /** The relay follows the one on screen again, and sends it from the start */
    const takeUpAgain = (id: string) => {
      if (releasedRef.current !== id) return
      forgetEvents(id)
      holdEvents()
      setRestarts(n => n + 1)
    }

    if (IS_DEMO) {
      const demo = createSkyDemo(Date.now())
      demo.sessions.forEach(describe)
      const tick = () => {
        for (const event of demo.due(Date.now())) applySkyEvent(skySession(event.sessionId!, event.at!), event)
        countNeedsYou()
      }
      tick()
      const timer = setInterval(tick, SKY_DEMO_TICK_MS)
      return () => clearInterval(timer)
    }

    // Listen for events — buffer by session, deliver to pending if session matches.
    // selectedSessionIdRef is updated synchronously (not via React state) so it's
    // always current even before React re-renders.
    const receiveEvent = (event: AgentEvent, isReplay = false) => {
      if (event.sessionId && event.at !== undefined) {
        if (event.at <= (seenUntil.get(event.sessionId) ?? 0)) return
        seenUntil.set(event.sessionId, event.at)
      }
      // One you closed too: it can come back. Only those the relay described are shown
      if (event.sessionId) {
        applySkyEvent(skySession(event.sessionId, event.at ?? Date.now()), event)
      }
      const simEvent: SimulationEvent = {
        time: event.time,
        type: event.type as SimulationEvent['type'],
        payload: event.payload,
        sessionId: event.sessionId,
      }

      // Always buffer by session (for replay on session switch)
      if (event.sessionId) historyOf(event.sessionId).push(simEvent)

      // Deliver to pending if session matches (ref is always current).
      // Skip if a session switch is pending — useLayoutEffect will flush
      // from the session buffer once the simulation state is swapped.
      const selected = selectedSessionIdRef.current
      if (selected && event.sessionId === selected && !sessionSwitchPendingRef.current) {
        pendingEventsRef.current.push(simEvent)
        setEventVersion(v => v + 1)
      } else if (!isReplay && event.sessionId && event.sessionId !== selected) {
        // Track background activity for unselected sessions
        setSessionsWithActivity(prev => {
          if (prev.has(event.sessionId!)) return prev
          const next = new Set(prev)
          next.add(event.sessionId!)
          return next
        })
      }

      // Re-add dismissed sessions when new events arrive
      if (event.sessionId && dismissedSessionsRef.current.has(event.sessionId)) {
        const saved = dismissedSessionsRef.current.get(event.sessionId)
        dismissedSessionsRef.current.delete(event.sessionId)
        if (saved) {
          describe(saved)
          setSessions(prev => {
            if (prev.find(s => s.id === saved.id)) return prev
            return [...prev, { ...saved, status: 'active' as const, lastActivityTime: Date.now() }]
          })
        }
      }
    }

    // Session lifecycle tracking
    // Note: these handlers only update session list + selection state.
    // Event flushing is handled by the consumer (index.tsx effect) to avoid
    // races between auto-flush here and save/restore logic there.
    const receiveSession = (message: Exclude<RelayMessage, { type: 'agent-event' | 'agent-event-batch' }>) => {
      if (message.type === 'session-list') {
        const followed = new Set(message.sessions.map(s => s.id))
        // A restarted relay may not know them all
        for (const id of [...sky.keys()]) if (!followed.has(id)) release(id)
        for (const id of followed) takeUpAgain(id)
        const sessionList = message.sessions.filter(s => !dismissedSessionsRef.current.has(s.id))
        sessionList.forEach(describe)
        setSessions(prev => [...prev.filter(s => s.id === releasedRef.current), ...sessionList])
        // Auto-select: prefer active sessions, then most recently active.
        // Only set selection — useLayoutEffect handles flushing events.
        if (!selectedSessionIdRef.current && sessionList.length > 0) {
          const sorted = sessionList.toSorted((a, b) => {
            const aActive = a.status === 'active' ? 1 : 0
            const bActive = b.status === 'active' ? 1 : 0
            if (aActive !== bActive) return bActive - aActive
            return b.lastActivityTime - a.lastActivityTime
          })
          show(sorted[0].id)
        }
      } else if (message.type === 'session-started') {
        const { session } = message
        dismissedSessionsRef.current.delete(session.id)
        takeUpAgain(session.id)
        describe(session)
        setSessions(prev => {
          const existing = prev.find(s => s.id === session.id)
          if (existing) {
            // Session resumed after inactivity — mark active again
            return prev.map(s => s.id === session.id
              ? { ...s, ...session }
              : s)
          }
          return [...prev, session]
        })
        // Shown when nothing else is: a session starting elsewhere doesn't take the screen from the
        // one you look at
        if (!selectedSessionIdRef.current) show(session.id)
      } else if (message.type === 'session-updated') {
        const { sessionId, label, title, cwd, project } = message
        const known = sky.get(sessionId)
        if (known?.info) known.info = { ...known.info, label, title, cwd, project }
        setSessions(prev => prev.map(s =>
          s.id === sessionId ? { ...s, label, title, cwd, project } : s
        ))
      } else if (message.type === 'session-removed') {
        const { sessionId } = message
        if (release(sessionId)) setSessions(prev => prev.filter(s => s.id !== sessionId))
      } else if (message.type === 'session-ended') {
        const { sessionId } = message
        setSessions(prev => prev.map(s =>
          s.id === sessionId ? { ...s, status: 'completed' as const } : s
        ))
      }
    }

    const relayPort = import.meta.env.AGENT_FLOW_RELAY_PORT
    const es = new EventSource(relayPort ? `http://127.0.0.1:${relayPort}/events` : '/events')
    es.onmessage = (e) => {
      let message: RelayMessage
      try { message = JSON.parse(e.data) } catch { return }
      if (message.type === 'agent-event') receiveEvent(message.event)
      else if (message.type === 'agent-event-batch') message.events.forEach(event => receiveEvent(event, true))
      else receiveSession(message)
      countNeedsYou()
    }

    return () => es.close()
  }, [forgetEvents, historyOf, holdEvents, show, countNeedsYou])

  const consumeEvents = useCallback(() => {
    // Clear in-place so stale closures in animation callbacks
    // also see the cleared array (prevents multi-frame reprocessing)
    pendingEventsRef.current.length = 0
  }, [])

  /** Switch session selection. Does NOT flush events — call flushSessionEvents
   *  from useLayoutEffect after the simulation state has been saved/swapped. */
  const selectSession = useCallback((sessionId: string | null) => {
    // Nothing to swap, so nothing would lift the block below
    if (sessionId === selectedSessionIdRef.current) return
    const released = releasedRef.current
    if (released) {
      forgetEvents(released)
      setSessions(prev => prev.filter(s => s.id !== released))
    }
    show(sessionId)
    if (sessionId) {
      setSessionsWithActivity(prev => {
        if (!prev.has(sessionId)) return prev
        const next = new Set(prev)
        next.delete(sessionId)
        return next
      })
    }
  }, [forgetEvents, show])

  /** Flush buffered events for the selected session into pending.
   *  Must be called from useLayoutEffect AFTER simulation state is saved/swapped. */
  const flushSessionEvents = useCallback((sessionId: string, fromIndex = 0) => {
    sessionSwitchPendingRef.current = false
    pendingEventsRef.current.length = 0
    pendingEventsRef.current.push(...historyOf(sessionId).slice(fromIndex))
    setEventVersion(v => v + 1)
  }, [historyOf])

  const removeSession = useCallback((sessionId: string) => {
    // Out of sight; its summary goes on, for when it comes back
    const summary = skyRef.current.get(sessionId)
    if (summary) summary.info = undefined
    countNeedsYou()
    setSessions(prev => {
      const session = prev.find(s => s.id === sessionId)
      if (session) { dismissedSessionsRef.current.set(sessionId, session) }
      return prev.filter(s => s.id !== sessionId)
    })
    setSessionsWithActivity(prev => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })
  }, [countNeedsYou])

  return {
    pendingEvents: pendingEventsRef.current,
    consumeEvents,
    useMockData: IS_DEMO,
    sessions,
    selectedSessionId,
    selectedSessionIdRef,
    selectSession,
    flushSessionEvents,
    getSessionHistory: historyOf,
    restarts,
    sessionsWithActivity,
    removeSession,
    sky: skyRef.current,
    needsYou,
  }
}
