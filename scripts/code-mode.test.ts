import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import type { SimulationEvent } from '../web/lib/agent-types'
import { toolCardLabel } from '../web/lib/code-mode'
import { processEvent, type ProcessEventContext } from '../web/hooks/simulation/process-event'
import { createEmptyState, type SimulationState } from '../web/hooks/simulation/types'

const ctx: ProcessEventContext = {
  syncForceSimulation: () => {},
  findToolSlot: agent => ({ x: agent.x + 50, y: agent.y }),
  getContextWindowSize: () => 1_000_000,
  blockIdCounter: { current: 0 },
  skipForceSync: true,
}

const ev = (time: number, type: SimulationEvent['type'], payload: Record<string, unknown> = {}): SimulationEvent =>
  ({ time, type, payload: { agent: 'orchestrator', ...payload } })

function run(events: SimulationEvent[]): SimulationState {
  let state = createEmptyState()
  for (const e of events) state = processEvent(e, { ...state, currentTime: e.time }, ctx)
  return state
}

const script = (time: number, type: 'tool_call_start' | 'tool_call_end', extra: Record<string, unknown> = {}) =>
  ev(time, type, { tool: 'REPL', toolUseId: 'tu-script', args: 'for (const f of files) $`wc -l ${f}` (+3 lines)', ...extra })
const inner = (time: number, type: 'tool_call_start' | 'tool_call_end', id: string) =>
  ev(time, type, { tool: 'Bash', toolUseId: id, script: 'tu-script', args: `wc -l ${id}.txt` })

test('a script’s calls fly out of its card, each its own even of one tool at once, and end by their id', () => {
  const state = run([
    ev(0, 'agent_spawn', { name: 'orchestrator', isMain: true }),
    script(1, 'tool_call_start'),
    inner(1.1, 'tool_call_start', 'repl_1'),
    inner(1.2, 'tool_call_start', 'repl_2'),
    inner(1.3, 'tool_call_end', 'repl_2'),
  ])
  const nodes = [...state.toolCalls.values()]
  const card = nodes.find(t => t.toolUseId === 'tu-script')!
  assert.equal(card.scriptCalls, 2)
  assert.equal(toolCardLabel(card), 'Code · 2 calls: for (const f of files) $`wc -l ${f}` (+3 lines)')
  assert.deepEqual(nodes.filter(t => t.script).map(t => [t.toolUseId, t.state]), [['repl_1', 'running'], ['repl_2', 'complete']])
  // Their edges start at the card
  // The timeline keeps the script's own block open through its calls
  const blocks = state.timelineEntries.get('orchestrator')?.blocks ?? []
  assert.equal(blocks.at(-1)?.label.startsWith('REPL'), true)
  assert.equal(blocks.at(-1)?.endTime, undefined)
  // Between its calls the agent is still in the script, not thinking
  assert.equal(state.agents.get('orchestrator')!.state, 'tool_calling')
  assert.equal(state.agents.get('orchestrator')!.currentTool, 'REPL')
  const cardId = [...state.toolCalls].find(([, t]) => t === card)![0]
  assert.deepEqual(state.edges.filter(e => e.type === 'tool').map(e => e.from), ['orchestrator', cardId, cardId])
})

test('a script’s end lists the tools it called; a call without an id still ends by its tool', () => {
  const state = run([
    ev(0, 'agent_spawn', { name: 'orchestrator', isMain: true }),
    script(1, 'tool_call_start'),
    inner(1.1, 'tool_call_start', 'repl_1'),
    inner(1.2, 'tool_call_end', 'repl_1'),
    script(2, 'tool_call_end', { toolsUsed: ['Bash'], result: '3 files' }),
    ev(3, 'tool_call_start', { tool: 'Read', args: 'a.txt' }),
    ev(4, 'tool_call_end', { tool: 'Read', result: 'alpha' }),
  ])
  const nodes = [...state.toolCalls.values()]
  assert.deepEqual(nodes.find(t => t.toolUseId === 'tu-script')!.toolsUsed, ['Bash'])
  assert.equal(nodes.find(t => t.toolName === 'Read')!.state, 'complete')
  assert.equal(toolCardLabel({ toolName: 'Read', args: 'a.txt' }), 'Read: a.txt')
})
