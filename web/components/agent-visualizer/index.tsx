import { useState, useCallback, useMemo, useEffect, useLayoutEffect, useRef } from "react"
import { useAgentSimulation } from "@/hooks/use-agent-simulation"
import { useRelayBridge } from "@/hooks/use-relay-bridge"
import { useSelectionState } from "@/hooks/use-selection-state"
import { useKeyboardShortcuts } from "@/hooks/use-keyboard-shortcuts"
import { AgentCanvas } from "./canvas"
import { ControlBar } from "./control-bar"
import { AgentDetailCard } from "./agent-detail-card"
import { GlassContextMenu } from "./glass-context-menu"
import { ToolDetailPopup } from "./tool-detail-popup"
import { DiscoveryDetailPopup } from "./discovery-detail-popup"
import { FileAttentionPanel, FILE_PANEL_WIDTH } from "./file-attention-panel"
import { TimelinePanel } from "./timeline-panel"
import { AgentChatPanel } from "./chat-panel"
import { SessionTranscriptPanel } from "./session-transcript-panel"
import { stopPropagationHandlers } from "./shared-ui"
import { TimelineEvent, TIMING, CARD } from "@/lib/agent-types"
import { COST_PANEL } from "@/lib/canvas-constants"
import { COLORS } from "@/lib/colors"

import { MOCK_DURATION, DEMO_TOUR } from "@/lib/mock-scenario"
import { useDemoTour } from "@/hooks/use-demo-tour"
import { MessageFeedPanel } from "./message-feed-panel"
import { TopBar } from "./top-bar"
import { sessionCosts } from "@/lib/session-costs"
import { chosenGrid, sessionImpacts } from "@/lib/eco-impact"
import { EcoMoons } from "./eco-moons"
import { TimeHorizonView } from "./time-horizon-view"
import { SkyView } from "./sky-view"
import { WormholeLog } from "./wormhole-log"
import { useAudioEffects } from "@/hooks/use-audio-effects"

export function AgentVisualizer() {
  const bridge = useRelayBridge()

  const {
    frameRef,
    agents,
    toolCalls,
    particles,
    edges,
    discoveries,
    fileAttention,
    timelineEntries,
    currentTime,
    isPlaying,
    speed,
    maxTimeReached,
    conversations,
    eventLog,
    play,
    pause,
    restart,
    setSpeed,
    seekToTime,
    updateAgentPosition,
    saveSnapshot,
    restoreSnapshot,
  } = useAgentSimulation({
    useMockData: bridge.useMockData,
    externalEvents: bridge.pendingEvents,
    onExternalEventsConsumed: bridge.consumeEvents,
    sessionFilter: bridge.selectedSessionId,
    // Pass the ref that's updated synchronously in session-started handler,
    // so the animation frame never uses a stale filter value.
    sessionFilterRef: bridge.selectedSessionIdRef,
  })

  const selection = useSelectionState({ agents, toolCalls, discoveries })

  const [showStats, setShowStats] = useState(false)
  const [showHexGrid, setShowHexGrid] = useState(true)
  const [showCostOverlay, setShowCostOverlay] = useState(false)
  const [showTimeline, setShowTimeline] = useState(false)
  const [showFileAttention, setShowFileAttention] = useState(false)
  const [showTranscript, setShowTranscript] = useState(false)
  const [showHorizon, setShowHorizon] = useState(false)
  const [showWormholeLog, setShowWormholeLog] = useState(false)
  const closeHorizon = useCallback(() => setShowHorizon(false), [])
  // Every session at once, where a page following a relay starts; the demo starts in its session
  const [showSky, setShowSky] = useState(!bridge.useMockData)
  const closeSky = useCallback(() => setShowSky(false), [])
  /** A view covers the canvas, and its pop-ups with it */
  const isCovered = showHorizon || showSky
  // A right-click menu is momentary: the time horizon opening dismisses it, not saves it for later
  const { setContextMenu } = selection
  useEffect(() => { if (isCovered) setContextMenu(null) }, [isCovered, setContextMenu])

  // Mutually exclusive panel toggling — opening one closes the others
  const toggleExclusivePanel = useCallback((panel: 'files' | 'transcript' | 'cost') => {
    setShowFileAttention(prev => panel === 'files' ? !prev : false)
    setShowTranscript(prev => panel === 'transcript' ? !prev : false)
    setShowCostOverlay(prev => panel === 'cost' ? !prev : false)
  }, [])
  const [zoomToFitTrigger, setZoomToFitTrigger] = useState(0)

  const [isReviewing, setIsReviewing] = useState(false)
  const { isMuted, seekingRef, handleToggleMute } = useAudioEffects(agents, toolCalls, isReviewing)

  // The demo tours the views in step with its scenario, until the viewer takes over
  useDemoTour(DEMO_TOUR, bridge.useMockData && !isReviewing, currentTime, stop => {
    setShowHorizon(!!stop.horizon)
    setShowSky(!!stop.sky)
    setShowTimeline(!!stop.timeline)
    setShowWormholeLog(!!stop.wormholeLog)
  })

  // Auto-play on mount
  useEffect(() => {
    const timer = setTimeout(() => play(), TIMING.autoPlayDelayMs)
    return () => clearTimeout(timer)
  }, [play])

  // Per-session state cache: save/restore simulation state on tab switch
  // so sessions stay up to date and switching is instant.
  // useLayoutEffect ensures restart happens synchronously before any animation
  // frame can consume and discard events from pendingEventsRef.
  const sessionCacheRef = useRef<Map<string, { snapshot: ReturnType<typeof saveSnapshot>; eventCount: number; history: ReturnType<typeof bridge.getSessionHistory> }>>(new Map())
  /** The session on the canvas, and which history of it */
  const shownRef = useRef<{ id: string; history: ReturnType<typeof bridge.getSessionHistory> } | null>(null)
  useLayoutEffect(() => {
    const id = bridge.selectedSessionId
    if (!id) return
    const history = bridge.getSessionHistory(id)
    const shown = shownRef.current
    if (shown?.history !== history) {
      // Save outgoing session state (if any)
      if (shown && shown.id !== id) {
        sessionCacheRef.current.set(shown.id, {
          snapshot: saveSnapshot(),
          eventCount: shown.history.length,
          history: shown.history,
        })
      }

      // Restore or cold-start the incoming session, then flush events.
      // Flushing happens HERE (after state swap) to prevent the animation
      // frame from processing events in the wrong simulation context.
      const cached = sessionCacheRef.current.get(id)
      // One the relay let go of and took up again starts over
      if (cached?.history === history) {
        restoreSnapshot(cached.snapshot)
        bridge.flushSessionEvents(id, cached.eventCount)
      } else {
        restart()
        bridge.flushSessionEvents(id)
      }
      // The camera is where you left it in the last one
      setZoomToFitTrigger(n => n + 1)

      shownRef.current = { id, history }
    }
  }, [bridge.selectedSessionId, bridge.restarts, bridge.getSessionHistory, restart, bridge.flushSessionEvents, saveSnapshot, restoreSnapshot])

  // Timeline events — incremental: only processes new conversation messages
  const timelineCacheRef = useRef<{
    counts: Map<string, number>
    events: TimelineEvent[]
    idCounter: number
  }>({ counts: new Map(), events: [], idCounter: 0 })

  const timelineEvents = useMemo((): TimelineEvent[] => {
    const cache = timelineCacheRef.current
    let appended = false
    for (const [agentId, msgs] of conversations) {
      const prevLen = cache.counts.get(agentId) ?? 0
      if (msgs.length > prevLen) {
        for (let i = prevLen; i < msgs.length; i++) {
          const msg = msgs[i]
          cache.events.push({
            id: `event-${cache.idCounter++}`,
            type: msg.type === 'tool_call' ? 'tool_call' : msg.type === 'tool_result' ? 'tool_result' : 'message',
            label: msg.content.slice(0, 20),
            timestamp: msg.timestamp,
            nodeId: agentId,
          })
        }
        cache.counts.set(agentId, msgs.length)
        appended = true
      }
    }
    if (appended) cache.events.sort((a, b) => a.timestamp - b.timestamp)
    return cache.events
  }, [conversations])

  // Review mode: when in live mode and user pauses to scrub through history

  const handlePlayPause = useCallback(() => {
    if (isPlaying) {
      pause()
      setIsReviewing(true)
    } else {
      play()
    }
  }, [isPlaying, play, pause])

  const handleEnterReview = useCallback(() => {
    pause()
    setIsReviewing(true)
  }, [pause])

  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleResumeLive = useCallback(() => {
    setIsReviewing(false)
    // Live runs in real time: the review's playback speed stays behind (set first, the seek keeps it)
    setSpeed(1)
    seekToTime(maxTimeReached)
    setZoomToFitTrigger(n => n + 1)
    if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current)
    resumeTimerRef.current = setTimeout(() => { resumeTimerRef.current = null; play() }, TIMING.resumeLiveDelayMs)
  }, [seekToTime, maxTimeReached, play, setSpeed])
  useEffect(() => () => { if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current) }, [])

  const handleRestart = useCallback(() => {
    setIsReviewing(false)
    restart(true)
  }, [restart])

  // Keyboard shortcuts
  const keyboardActions = useMemo(() => ({
    togglePlayPause: handlePlayPause,
    toggleFilePanel: () => toggleExclusivePanel('files'),
    toggleTranscript: () => toggleExclusivePanel('transcript'),
    toggleTimeline: () => { setShowTimeline(prev => !prev) },
    toggleHorizon: () => { setShowHorizon(prev => !prev) },
    toggleSky: () => { setShowSky(prev => !prev) },
    toggleWormholeLog: () => { setShowWormholeLog(prev => !prev) },
    toggleHexGrid: () => { setShowHexGrid(prev => !prev) },
    toggleStats: () => { setShowStats(prev => !prev) },
    toggleCostOverlay: () => toggleExclusivePanel('cost'),
    zoomToFit: () => { setZoomToFitTrigger(n => n + 1) },
    // Closes what is open; with nothing open, out to the sky. The horizon closes itself
    leaveSession: () => {
      const isBusy = showHorizon || showTranscript || selection.contextMenu
        || selection.selectedAgentId || selection.selectedToolCallId || selection.selectedDiscoveryId
      selection.clearAllSelections()
      setShowTranscript(false)
      if (!isBusy) setShowSky(true)
    },
    deselectAgent: () => { selection.clearAgent() },
    toggleMute: handleToggleMute,
    // Speed is for reviewing: live runs in real time
    setSpeed: (s: number) => { if (isReviewing) setSpeed(s) },
    selectedAgentId: selection.selectedAgentId,
    isSkyOpen: showSky,
  }), [showSky, showHorizon, showTranscript, selection.contextMenu, selection.selectedToolCallId, selection.selectedDiscoveryId, handlePlayPause, selection.clearAllSelections, selection.clearAgent, selection.selectedAgentId, setSpeed, isReviewing, handleToggleMute, toggleExclusivePanel])

  useKeyboardShortcuts(keyboardActions)

  const { totalTokens, totalCost, isCostEstimate } = useMemo(() => {
    let tokens = 0
    for (const a of agents.values()) tokens += a.tokensUsed
    const { total } = sessionCosts(agents)
    return { totalTokens: tokens, totalCost: total.cost, isCostEstimate: !total.isExact }
  }, [agents])

  const ecoImpacts = useMemo(() => sessionImpacts(agents, chosenGrid()), [agents])

  const selectedAgent = selection.selectedAgentId ? agents.get(selection.selectedAgentId) : null
  const selectedConversation = selection.selectedAgentId ? (conversations.get(selection.selectedAgentId) || []) : []

  // Session runtime — drives the assistant label (CLAUDE vs CODEX) in transcript panels
  const sessionRuntime = useMemo(() => {
    for (const a of agents.values()) {
      if (a.runtime === 'codex') return 'codex' as const
    }
    return 'claude' as const
  }, [agents])

  // Session-wide conversation (all agents merged chronologically)
  // Only compute when the transcript panel is visible to avoid O(n log n) sort every frame
  const sessionConversation = useMemo(() => {
    if (!showTranscript) return []
    const all = Array.from(conversations.values()).flat()
    return all.sort((a, b) => a.timestamp - b.timestamp)
  }, [conversations, showTranscript])

  // Context menu items
  const contextMenuItems = selection.contextMenu ? (
    selection.contextMenu.agentId ? [
      { label: '📊  Toggle Stats', onClick: () => setShowStats(prev => !prev) },
    ] : [
      { label: '🔍  Zoom to Fit', onClick: () => setZoomToFitTrigger(n => n + 1) },
      { label: '📊  Toggle Stats', onClick: () => setShowStats(prev => !prev) },
      { label: '⬡  Toggle Grid', onClick: () => setShowHexGrid(prev => !prev) },
      { label: '', onClick: () => {}, separator: true },
      { label: '⟲  Restart', onClick: restart },
    ]
  ) : []

  const handleCloseSession = useCallback((id: string) => {
    bridge.removeSession(id)
    sessionCacheRef.current.delete(id)
    if (bridge.selectedSessionId === id) {
      const remaining = bridge.sessions.filter(s => s.id !== id)
      if (remaining.length > 0) {
        bridge.selectSession(remaining.at(-1)!.id)
      }
    }
  }, [bridge])

  // In the demo every star is the same session: the one the canvas plays
  const { useMockData, selectSession } = bridge
  const enterSession = useCallback((id: string) => { if (!useMockData) selectSession(id) }, [useMockData, selectSession])

  const isEmpty = agents.size === 0 && !bridge.useMockData && !showSky

  return (
    <div className="h-screen w-screen relative overflow-hidden" style={{ background: COLORS.void }} data-horizon-open={showHorizon || undefined}>
      {/* Empty state when no demo and no live data */}
      {isEmpty && (
        <div className="absolute inset-0 flex items-center justify-center z-10 pointer-events-none">
          <div className="text-center" style={{ fontFamily: "'SF Mono', 'Fira Code', monospace" }}>
            <div className="text-sm" style={{ color: '#66ccff80' }}>WAITING FOR AGENT SESSION</div>
            <div className="mt-2 text-xs" style={{ color: '#66ccff40' }}>Start a Claude Code session to see activity</div>
          </div>
        </div>
      )}

      {/* Canvas fills everything */}
      <AgentCanvas
        simulationRef={frameRef}
        selectedAgentId={selection.selectedAgentId}
        hoveredAgentId={selection.hoveredAgentId}
        showStats={showStats}
        showHexGrid={showHexGrid}
        zoomToFitTrigger={zoomToFitTrigger}
        pauseAutoFit={selection.contextMenu !== null}
        onAgentClick={selection.handleAgentClick}
        onAgentHover={selection.setHoveredAgentId}
        onAgentDrag={updateAgentPosition}
        onContextMenu={selection.handleContextMenu}
        onToolCallClick={selection.handleToolCallClick}
        selectedToolCallId={selection.selectedToolCallId}
        onDiscoveryClick={selection.handleDiscoveryClick}
        selectedDiscoveryId={selection.selectedDiscoveryId}
        showCostOverlay={showCostOverlay}
        paused={isCovered}
      />

      {/* The sky: every session at once */}
      {showSky && (
        <SkyView sessions={bridge.sky} selectedSessionId={bridge.selectedSessionId} onSelect={enterSession} onLand={closeSky} />
      )}

      {/* Environmental footprint: down the top right, beside any open right-hand panel; flying
          into a row over the time horizon when it opens */}
      {!showSky && <EcoMoons
        impacts={ecoImpacts}
        layout={showHorizon ? 'row' : 'column'}
        rightInset={showFileAttention ? FILE_PANEL_WIDTH + 12 : showTranscript ? CARD.transcript.width + 12 : showCostOverlay ? COST_PANEL.width + COST_PANEL.xMargin : 0}
      />}

      {/* Time horizon: where the session's time went, a second view over the canvas */}
      {showHorizon && !showSky && <TimeHorizonView events={eventLog} agents={agents} currentTime={currentTime} onClose={closeHorizon} />}

      {/* Wormhole log: the context's compactions, and how far it is from the next */}
      <WormholeLog
        visible={showWormholeLog && !isCovered}
        agents={agents}
        events={eventLog}
        currentTime={currentTime}
        onClose={() => setShowWormholeLog(false)}
      />

      {/* Message feed panel (top-left) */}
      {!showSky && <MessageFeedPanel
        conversations={conversations}
        agents={agents}
        onAgentClick={selection.handleAgentClick}
        selectedAgentId={selection.selectedAgentId}
      />}

      {/* The main view's pop-ups sit above the time horizon's layer: hidden while it's open, and
          back with the selection kept when it closes */}

      {/* Agent detail card (floating, tethered to node) */}
      {!isCovered && selectedAgent && selection.selectedAgentWorldPos && (
        <div {...stopPropagationHandlers}>
          <AgentDetailCard
            agent={selectedAgent}
            onClose={selection.clearAgent}
          />
        </div>
      )}

      {/* Tool call detail popup */}
      {!isCovered && selection.selectedToolData && selection.selectedToolScreenPos && (
        <div {...stopPropagationHandlers}>
          <ToolDetailPopup
            tool={selection.selectedToolData}
            position={selection.selectedToolScreenPos}
            onClose={selection.clearTool}
          />
        </div>
      )}

      {/* Discovery detail popup */}
      {!isCovered && selection.selectedDiscoveryData && selection.selectedDiscoveryScreenPos && (
        <div {...stopPropagationHandlers}>
          <DiscoveryDetailPopup
            discovery={selection.selectedDiscoveryData}
            position={selection.selectedDiscoveryScreenPos}
            onClose={selection.clearDiscovery}
          />
        </div>
      )}

      {/* Chat panel (bottom-right, shown when agent selected) */}
      <AgentChatPanel
        visible={!!selectedAgent && !isCovered}
        agentName={selectedAgent?.name ?? ''}
        agentState={selectedAgent?.state ?? 'idle'}
        conversation={selectedConversation}
        runtime={selectedAgent?.runtime ?? sessionRuntime}
        onClose={selection.clearAgent}
      />

      {/* Context menu */}
      {!isCovered && selection.contextMenu && (
        <GlassContextMenu
          position={selection.contextMenu}
          items={contextMenuItems}
          onClose={() => selection.setContextMenu(null)}
        />
      )}

      {/* Floating control strip */}
      {!showSky && <ControlBar
        isPlaying={isPlaying}
        speed={speed}
        currentTime={currentTime}
        totalDuration={bridge.useMockData
          ? (isReviewing ? Math.max(maxTimeReached, currentTime) : MOCK_DURATION)
          : Math.max(maxTimeReached, currentTime)
        }
        onPlayPause={handlePlayPause}
        onRestart={handleRestart}
        onSpeedChange={setSpeed}
        onSeek={(time) => {
          seekingRef.current = true
          pause()
          seekToTime(time)
          setZoomToFitTrigger(n => n + 1)
          if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current)
          resumeTimerRef.current = setTimeout(() => { resumeTimerRef.current = null; seekingRef.current = false }, TIMING.seekCompleteDelayMs)
        }}
        timelineEvents={timelineEvents}
        isReviewing={isReviewing}
        eventCount={timelineEvents.length}
        onEnterReview={handleEnterReview}
        onResumeLive={handleResumeLive}
      />}

      {/* File attention panel (slide-in from right) */}
      <FileAttentionPanel
        visible={showFileAttention && !showSky}
        fileAttention={fileAttention}
        onClose={() => setShowFileAttention(false)}
      />

      {/* Session transcript panel (slide-in from right) */}
      <SessionTranscriptPanel
        visible={showTranscript && !showSky}
        conversation={sessionConversation}
        runtime={sessionRuntime}
        onClose={() => setShowTranscript(false)}
      />

      {/* Timeline panel (slide-in from bottom) */}
      <TimelinePanel
        visible={showTimeline && !showSky}
        timelineEntries={timelineEntries}
        currentTime={currentTime}
        onClose={() => setShowTimeline(false)}
      />

      {/* Top bar: session tabs + info/controls */}
      <TopBar
        sessions={bridge.sessions}
        selectedSessionId={bridge.selectedSessionId}
        sessionsWithActivity={bridge.sessionsWithActivity}
        onSelectSession={bridge.selectSession}
        onCloseSession={handleCloseSession}
        agentCount={agents.size}
        totalTokens={totalTokens}
        totalCost={totalCost}
        isCostEstimate={isCostEstimate}
        showFileAttention={showFileAttention}
        showTranscript={showTranscript}
        showCostOverlay={showCostOverlay}
        showTimeline={showTimeline}
        showHorizon={showHorizon}
        showSky={showSky}
        needsYou={bridge.needsYou}
        showWormholeLog={showWormholeLog}
        isMuted={isMuted}
        onTogglePanel={toggleExclusivePanel}
        onToggleTimeline={() => setShowTimeline(prev => !prev)}
        onToggleHorizon={() => setShowHorizon(prev => !prev)}
        onToggleSky={() => setShowSky(prev => !prev)}
        onToggleWormholeLog={() => setShowWormholeLog(prev => !prev)}
        onToggleMute={handleToggleMute}
      />
    </div>
  )
}
