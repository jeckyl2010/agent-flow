/**
 * The calls a Code Mode script made, as a transcript records them once the script settles: a pair of
 * `isVirtual` entries a call, the assistant one with the model `<synthetic>` and no usage. No
 * request was made for them.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AgentEvent } from '../src/protocol'
import { TranscriptParser } from '../src/transcript-parser'
import { createWatchedSession } from '../src/watched-session'
import { ORCHESTRATOR_NAME } from '../src/constants'

const NO_USAGE = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed: null }

const request = (id: string, content: unknown[]) => ({
  type: 'assistant', uuid: `a-${id}`,
  message: { id, role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'tool_use', content, usage: { ...NO_USAGE, input_tokens: 2, output_tokens: 50 } },
})
const result = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
  type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, ...extra,
})
const scriptCall = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', uuid: `v-${id}`, isVirtual: true,
  message: { id: `uuid-${id}`, role: 'assistant', model: '<synthetic>', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }], usage: NO_USAGE },
})

const script = [
  request('msg_1', [{ type: 'tool_use', id: 'toolu_1', name: 'REPL', input: { code: 'await $`ls`' } }]),
  result('toolu_1', '(dispatched #1)'),
  scriptCall('repl_1', 'Bash', { command: 'ls' }),
  result('repl_1', '', { isVirtual: true }),
  request('msg_2', [{ type: 'text', text: 'Done' }]),
]

function setup() {
  const session = createWatchedSession('s1', '/nowhere.jsonl', { label: 's1', lastActivityTime: 0 })
  const events: AgentEvent[] = []
  const parser = new TranscriptParser({
    emit: event => { events.push(event) },
    elapsed: () => 5,
    getSession: () => session,
    fireSessionLifecycle: () => {},
    emitContextUpdate: () => {},
  })
  const read = (entries: object[]) => {
    for (const e of entries) parser.processTranscriptLine(JSON.stringify(e), ORCHESTRATOR_NAME, session.pendingToolCalls, session.seenToolUseIds, 's1', session.seenMessageHashes)
  }
  return { session, events, read }
}

describe("a Code Mode script's calls in the transcript", () => {
  it('are drawn, but are no request and no model', () => {
    const { session, events, read } = setup()
    read(script)
    assert.deepEqual(events.filter(e => e.type === 'tool_call_start').map(e => e.payload.tool), ['REPL', 'Bash'])
    assert.deepEqual(events.filter(e => e.type === 'model_detected').map(e => e.payload.model), ['claude-opus-5-6'])
    assert.equal(events.filter(e => e.type === 'model_step').length, 2)
    assert.deepEqual([...session.usageTotals.get(ORCHESTRATOR_NAME)!.byModel.keys()], ['claude-opus-5-6'])
  })

  it('an API error Claude Code wrote is no model either', () => {
    const { session, events, read } = setup()
    read([{ type: 'assistant', uuid: 'e', isApiErrorMessage: true, message: { id: 'e', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }], usage: NO_USAGE } }])
    assert.ok(!session.model)
    assert.deepEqual(events.map(e => e.type), ['message'])
  })
})
