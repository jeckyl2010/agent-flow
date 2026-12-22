import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import type { AgentEvent, TranscriptEntry } from '../core/src/protocol'
import { createEventHistory, trimEvents } from './event-history'
import { turnEndEvent } from './catch-up'

const event = (type: AgentEvent['type'], sessionId = 's'): AgentEvent => ({ time: 0, type, payload: {}, sessionId })

test('each of a session\'s events is stamped later than the one before it', () => {
  const history = createEventHistory()
  history.add(event('message'), 1000)
  history.add(event('message'), 1000)
  history.add(event('message'), 900)
  const at = history.of('s').map(e => e.at!)
  assert.ok(at[0] < at[1] && at[1] < at[2])
  assert.equal(history.add(event('message', 'other'), 900).at, 900)
})

test('a long history loses its oldest events, but not the agents they are about', () => {
  const events = [event('agent_spawn'), ...Array.from({ length: 10 }, () => event('message')), event('tool_call_end')]
  const kept = trimEvents(events, 4)
  assert.deepEqual(kept.map(e => e.type), ['agent_spawn', 'message', 'message', 'tool_call_end'])
  assert.equal(trimEvents(Array.from({ length: 9 }, () => event('agent_spawn')), 4).length, 4)
})

test('a block that streams is kept once, as it last read', () => {
  const history = createEventHistory()
  const streamed = (streamId: string, content: string) => history.add({ ...event('message'), payload: { streamId, content } }, 1000)
  streamed('a', 'Hel'); streamed('a', 'Hello'); streamed('b', 'Bye')
  assert.deepEqual(history.of('s').map(e => e.payload.content), ['Hello', 'Bye'])
})

test('a session known from a hook alone is forgotten once nothing comes from it', () => {
  const history = createEventHistory()
  for (const id of ['followed', 'ghost', 'new']) history.add(event('message', id), id === 'new' ? 9000 : 1000)
  history.prune(id => id === 'followed', 5000)
  assert.deepEqual(['followed', 'ghost', 'new'].map(id => history.of(id).length), [1, 0, 1])
})

const entry = (type: string, content: unknown, stop_reason?: string) =>
  ({ sessionId: 's', type, message: { role: type, content, stop_reason } }) as unknown as TranscriptEntry

test('a transcript read later says whether its turn had ended', () => {
  const text = [{ type: 'text', text: 'hi' }]
  assert.equal(turnEndEvent([entry('user', 'go'), entry('assistant', text, 'end_turn')])?.type, 'agent_idle')
  assert.equal(turnEndEvent([entry('user', text)]), undefined)
  assert.equal(turnEndEvent([entry('user', [{ type: 'text', text: '[Request interrupted by user]' }])])?.type, 'agent_idle')
  assert.equal(turnEndEvent([entry('assistant', [{ type: 'tool_use', id: '1', name: 'Bash', input: {} }], 'tool_use')]), undefined)
  assert.equal(turnEndEvent([entry('assistant', [{ type: 'tool_use', id: '1', name: 'AskUserQuestion', input: {} }], 'tool_use')])?.type, 'permission_requested')
})
