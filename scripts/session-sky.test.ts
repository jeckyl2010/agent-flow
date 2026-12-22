import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import type { AgentEvent } from '../web/lib/bridge-types'
import { applySkyEvent, byUrgency, createSkySession, findClashes, skyStatus, toStar, type SkySession, type Star } from '../web/lib/session-sky'

const T0 = 1_800_000_000_000
type Beat = [seconds: number, type: string, payload?: Record<string, unknown>]

function play(beats: Beat[], id = 's'): SkySession {
  const s = createSkySession(id, T0)
  applySkyEvent(s, { time: 0, at: T0, type: 'agent_spawn', payload: { name: 'main', isMain: true, model: 'claude-opus-5-6' } })
  for (const [seconds, type, payload = {}] of beats) {
    applySkyEvent(s, { time: 0, at: T0 + seconds * 1000, type, payload: { agent: 'main', name: 'main', ...payload } } satisfies AgentEvent)
  }
  return s
}
const status = (s: SkySession, seconds: number) => skyStatus(s, T0 + seconds * 1000)
const PROMPT: Beat = [1, 'message', { role: 'user', content: 'go' }]

test('a prompt sets a session to work, and its turn ends as your move, until that is old news', () => {
  assert.equal(status(play([]), 1), 'idle')
  assert.equal(status(play([PROMPT]), 2), 'working')
  const done = play([PROMPT, [9, 'agent_idle']])
  assert.equal(status(done, 10), 'done')
  assert.equal(status(done, 9 + 21 * 60), 'idle')
})

test('what the transcript adds just after a turn ended does not start another; later work does', () => {
  const done: Beat[] = [PROMPT, [9, 'agent_complete'], [10, 'message', { role: 'assistant', content: 'Done.' }]]
  assert.equal(status(play(done), 11), 'done')
  assert.equal(status(play([...done, [60, 'model_step']]), 61), 'working')
  assert.equal(status(play([...done, [10.5, 'message', { role: 'user', content: 'and now' }]]), 11), 'working')
})

test('a permission request needs you until its own call ends, not one run beside it', () => {
  const asked: Beat[] = [PROMPT, [5, 'permission_requested', { tool: 'Bash', message: 'Bash: git push' }]]
  assert.equal(toStar(play(asked), T0 + 6000).detail, 'Bash: git push')
  assert.equal(status(play([...asked, [6, 'message', { role: 'assistant', content: 'Pushing' }]]), 7), 'needs')
  assert.equal(status(play([...asked, [20, 'tool_call_end', { tool: 'Read' }]]), 21), 'needs')
  assert.equal(status(play([...asked, [20, 'tool_call_end', { tool: 'Bash' }]]), 21), 'working')
  assert.equal(status(play([...asked, [20, 'session_state', { status: 'busy' }]]), 21), 'working')
})

test('a wait for you outlasts the quiet; a session merely gone quiet is idle', () => {
  const quiet: Beat = [400, 'agent_complete', { inactive: true }]
  assert.equal(status(play([PROMPT, [5, 'permission_requested', { tool: 'Bash' }], quiet]), 401), 'needs')
  assert.equal(status(play([PROMPT, quiet]), 401), 'idle')
  assert.equal(status(play([PROMPT, [5, 'permission_requested', { tool: 'Bash' }], [9, 'agent_complete', { sessionEnd: true }]]), 10), 'idle')
})

test('a guessed wait is a maybe, never over a real one, and its end is not the end of the turn', () => {
  const guess: Beat = [8, 'permission_requested', { isGuess: true }]
  assert.equal(status(play([PROMPT, guess]), 9), 'maybe')
  assert.equal(status(play([PROMPT, guess, [12, 'agent_idle', { isGuess: true }]]), 13), 'working')
  assert.equal(status(play([PROMPT, [5, 'permission_requested', { tool: 'Bash' }], guess]), 9), 'needs')
})

test('taking back a guess leaves a real wait alone', () => {
  const real: Beat[] = [PROMPT, [5, 'permission_requested', { tool: 'Bash' }], [8, 'permission_requested', { isGuess: true }], [12, 'agent_idle', { isGuess: true }]]
  assert.equal(status(play(real), 13), 'needs')
})

test('a session you closed is no longer your turn', () => {
  assert.equal(status(play([PROMPT, [9, 'agent_idle'], [12, 'agent_complete', { sessionEnd: true }]]), 13), 'idle')
})

test('a question needs you from its tool call alone', () => {
  const asked: Beat[] = [PROMPT, [5, 'tool_call_start', { tool: 'AskUserQuestion' }]]
  assert.equal(status(play(asked), 6), 'needs')
  assert.equal(status(play([...asked, [30, 'tool_call_end', { tool: 'AskUserQuestion' }]]), 31), 'working')
})

test('a background subagent keeps a session working past its turn; others end with it', () => {
  const spawn = (background: boolean): Beat => [2, 'agent_spawn', { name: 'sub', agent: 'sub', background }]
  assert.deepEqual(toStar(play([PROMPT, spawn(true)]), T0 + 3000).moons, ['sub'])
  assert.equal(status(play([PROMPT, spawn(true), [9, 'agent_idle']]), 10), 'working')
  assert.equal(status(play([PROMPT, spawn(false), [9, 'agent_idle']]), 10), 'done')
})

test('the context is the measured count over the window the session named', () => {
  const s = play([
    [1, 'session_measure', { contextWindow: 200_000 }], [2, 'context_update', { tokens: 50_000, isMeasured: true }],
    [3, 'context_update', { tokens: 9_000 }],
  ])
  assert.equal(toStar(s, T0).context, 0.25)
})

test('sessions that changed the same file lately clash; reading it does not', () => {
  const at = (seconds: number, tool: string): Beat => [seconds, 'tool_call_start', { tool, inputData: { file_path: '/r/a.ts' } }]
  const a = play([at(1, 'Edit')], 'a'), b = play([at(60, 'Write')], 'b'), c = play([at(60, 'Read')], 'c')
  assert.deepEqual(findClashes([b, a, c], T0 + 90_000), [{ a: 'a', b: 'b', files: ['/r/a.ts'] }])
  assert.deepEqual(findClashes([a, b], T0 + 45 * 60_000), [])
})

test('the longest wait for you is listed first', () => {
  const star = (id: string, s: Star['status'], since: number) => ({ id, status: s, since }) as Star
  const order = [star('w', 'working', 9), star('late', 'needs', 5), star('early', 'needs', 1), star('d', 'done', 9)].sort(byUrgency)
  assert.deepEqual(order.map(s => s.id), ['early', 'late', 'd', 'w'])
})
