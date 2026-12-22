import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import type { SimulationEvent } from '../web/lib/agent-types'
import { computeNextFrame } from '../web/hooks/simulation/animate'
import { processEvent, type ProcessEventContext } from '../web/hooks/simulation/process-event'
import { createEmptyState } from '../web/hooks/simulation/types'

const ctx: ProcessEventContext = {
  syncForceSimulation: () => {},
  findToolSlot: agent => ({ x: agent.x + 50, y: agent.y }),
  getContextWindowSize: () => 1_000_000,
  blockIdCounter: { current: 0 },
  skipForceSync: true,
}

test('a session that ended before its first frame still shows its main agent', () => {
  const events: SimulationEvent[] = [
    { time: 0, type: 'agent_spawn', payload: { name: 'orchestrator', isMain: true } },
    { time: 1, type: 'agent_complete', payload: { name: 'orchestrator' } },
  ]
  // Opening a session replays its history within one frame
  let state = createEmptyState()
  for (const e of events) state = processEvent(e, { ...state, currentTime: e.time }, ctx)
  assert.equal(state.agents.get('orchestrator')?.state, 'complete')

  for (let i = 0; i < 120; i++) {
    const time = state.currentTime + 0.05
    state = computeNextFrame(state, 0.05, time, time, state, { useMockData: false, mockScenarioLength: 0, mockScenarioEndTime: 0 })
  }
  assert.equal(state.agents.get('orchestrator')?.opacity, 1)
})
