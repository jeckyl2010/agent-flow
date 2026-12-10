import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import type { SimulationEvent } from '../web/lib/agent-types'
import { timeHorizon, formatDuration, longest, predictConsumption, parallelism, missCausesLabel } from '../web/lib/time-horizon'

const ev = (time: number, type: SimulationEvent['type'], payload: Record<string, unknown> = {}): SimulationEvent =>
  ({ time, type, payload: { agent: 'orchestrator', ...payload } })

const spawn = ev(0, 'agent_spawn', { name: 'orchestrator', isMain: true })
const step = (time: number, stopReason: string, usage: Record<string, number> = {}) =>
  ev(time, 'model_step', { stopReason, model: 'unknown-model', usage: { output_tokens: 0, ...usage } })

test('a turn splits into thinking, tools, subagents and permission; between turns is waiting', () => {
  const h = timeHorizon([
    spawn,
    ev(10, 'message', { role: 'user' }),           // 0-10 waiting
    ev(15, 'tool_call_start', { tool: 'Bash' }),     // 10-15 thinking
    ev(20, 'permission_requested'),                  // 15-20 tools
    ev(30, 'tool_call_end', { tool: 'Bash' }),       // 20-30 permission
    ev(32, 'tool_call_start', { tool: 'Agent' }),    // 30-32 thinking
    ev(33, 'tool_call_start', { tool: 'Read' }),     // 32-33 subagents
    ev(34, 'tool_call_end', { tool: 'Read' }),       // 33-34 subagents (it outranks the read)
    ev(50, 'tool_call_end', { tool: 'Agent' }),      // 34-50 subagents
    step(55, 'end_turn'),                            // 50-55 thinking
  ], 70)                                             // 55-70 waiting
  assert.deepEqual(h.totals, { thinking: 12, tools: 5, subagents: 18, permission: 10, waiting: 25 })
  assert.equal(h.elapsed, 70)
  assert.equal(h.turns, 1)
  assert.deepEqual(h.segments.map(s => s.kind), ['waiting', 'thinking', 'tools', 'permission', 'thinking', 'subagents', 'thinking', 'waiting'])
})

test('other agents, hidden tools and a duplicated start do not change the main agent’s time', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(5, 'tool_call_start', { tool: 'Bash' }),
    ev(6, 'tool_call_start', { tool: 'Bash' }),      // the same call, from the hook and the transcript
    ev(7, 'tool_call_start', { agent: 'explorer', tool: 'Read' }),
    ev(8, 'tool_call_start', { tool: 'SubagentHandback' }),
    ev(10, 'tool_call_end', { tool: 'Bash' }),
    step(12, 'end_turn'),
  ], 12)
  assert.deepEqual(h.totals, { thinking: 7, tools: 5, subagents: 0, permission: 0, waiting: 0 })
})

test('a guessed permission wait counts as the tool still running', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(2, 'tool_call_start', { tool: 'Bash' }),
    ev(5, 'permission_requested', { isGuess: true }),
    ev(20, 'tool_call_end', { tool: 'Bash' }),
  ], 20)
  assert.deepEqual(h.totals, { thinking: 2, tools: 18, subagents: 0, permission: 0, waiting: 0 })
})

test('the answer reported after the request that ended the turn does not start another', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    step(10, 'end_turn'),
    ev(10, 'message', { role: 'assistant' }),
    ev(10, 'message', { role: 'thinking' }),
    ev(40, 'message', { role: 'user' }),
    step(45, 'end_turn'),
  ], 60)
  assert.deepEqual(h.totals, { thinking: 15, tools: 0, subagents: 0, permission: 0, waiting: 45 })
  assert.equal(h.turns, 2)
})

test('a session picked up mid-turn counts its activity as a turn', () => {
  const h = timeHorizon([spawn, ev(4, 'tool_call_start', { tool: 'Bash' }), ev(6, 'tool_call_end', { tool: 'Bash' })], 10)
  assert.deepEqual(h.totals, { thinking: 4, tools: 2, subagents: 0, permission: 0, waiting: 4 })
  assert.equal(h.turns, 1)
})

test('the cache lasts its TTL from the start of the request that last used it', () => {
  const opus = (time: number, usage: Record<string, number>, stopReason = 'tool_use') =>
    ev(time, 'model_step', { stopReason, model: 'claude-opus-5-5', usage: { output_tokens: 786, ...usage } })
  // Opus 5.5 in EcoLogits 0.12.0: 131 tokens/s and 2.27 s to the first token, so 786 tokens took 8.27 s
  let h = timeHorizon([spawn, opus(100, { cache_creation_input_tokens: 5000, cache_creation_1h_input_tokens: 5000 })], 100)
  assert.equal(h.cache?.ttl, 3600)
  assert.ok(Math.abs(h.cache!.expiresAt - (100 - 8.27 + 3600)) < 1e-9)
  assert.equal(h.cache?.tokens, 5000)
  assert.equal(h.cache?.model, 'claude-opus-5-5')

  // A read keeps the 1-hour TTL and refreshes it
  h = timeHorizon([spawn,
    opus(100, { cache_creation_input_tokens: 5000, cache_creation_1h_input_tokens: 5000 }),
    opus(400, { cache_read_input_tokens: 5000 }),
  ], 400)
  assert.equal(h.cache?.ttl, 3600)
  assert.ok(Math.abs(h.cache!.expiresAt - (400 - 8.27 + 3600)) < 1e-9)

  // A 5-minute write
  h = timeHorizon([spawn, opus(50, { cache_creation_input_tokens: 800 })], 50)
  assert.equal(h.cache?.ttl, 300)
})

test('every agent’s requests are emissions', () => {
  const h = timeHorizon([
    spawn,
    ev(1, 'model_step', { usage: { output_tokens: 120 } }),
    ev(2, 'model_step', { agent: 'explorer', usage: { output_tokens: 30 } }),
    ev(9, 'model_step', { usage: { output_tokens: 5 } }),
  ], 5)
  assert.deepEqual(h.emissions, [{ time: 1, outputTokens: 120 }, { time: 2, outputTokens: 30 }])
})

test('the longest stretch of a kind', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(2, 'tool_call_start', { tool: 'Bash' }), ev(9, 'tool_call_end', { tool: 'Bash' }),
    ev(10, 'tool_call_start', { tool: 'Read' }), ev(12, 'tool_call_end', { tool: 'Read' }),
    step(13, 'end_turn'),
  ], 20)
  assert.equal(longest(h, 'tools'), 7)
  assert.equal(longest(h, 'waiting'), 7)
  assert.equal(longest(h, 'subagents'), 0)
})

test('each turn keeps its prompt and what it set off', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user', content: 'fix the bug' }),
    ev(2, 'tool_call_start', { tool: 'Bash' }),
    ev(3, 'tool_call_start', { tool: 'Bash' }),        // the same call, reported twice
    ev(6, 'tool_call_end', { tool: 'Bash' }),
    ev(7, 'model_step', { stopReason: 'tool_use', usage: { output_tokens: 40 } }),
    ev(8, 'model_step', { agent: 'explorer', usage: { output_tokens: 10 } }),
    step(10, 'end_turn', { output_tokens: 5 }),
    ev(30, 'message', { role: 'user', content: 'thanks' }),
  ], 34)
  assert.equal(h.turnLog.length, 2)
  assert.deepEqual(h.turnLog[0], { start: 0, end: 10, prompt: 'fix the bug', work: 10, requests: 3, tools: 1, outputTokens: 55 })
  assert.deepEqual(h.turnLog[1], { start: 30, prompt: 'thanks', work: 4, requests: 0, tools: 0, outputTokens: 0 })
})

test('the main agent’s context is sampled after each of its requests', () => {
  const h = timeHorizon([
    spawn,
    ev(5, 'model_step', { usage: { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 98 } }),
    ev(6, 'model_step', { agent: 'explorer', usage: { input_tokens: 9 } }),
  ], 10)
  assert.deepEqual(h.context, [{ time: 5, tokens: 1300 }])
})

test('the context fills at the rate it has been growing', () => {
  // 1000 tokens a minute, 400k into a 1M window: 600 minutes to go
  const samples = [0, 60, 120, 180].map((t, i) => ({ time: t, tokens: 400_000 - 3000 + i * 1000 }))
  const c = predictConsumption(samples, 1_000_000, 180)!
  assert.ok(Math.abs(c.rate - 1000) < 1e-6)
  assert.ok(Math.abs(c.eta - 600 * 60) < 1e-6)
  assert.equal(c.fill, 0.4)
  // Not growing, or too little to go on: no prediction
  assert.equal(predictConsumption(samples.map(s => ({ ...s, tokens: 5000 })), 1_000_000, 180), undefined)
  assert.equal(predictConsumption(samples.slice(0, 2), 1_000_000, 180), undefined)
})

test('subagents are tracked from dispatch to return', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user', content: 'research it' }),
    ev(1, 'subagent_dispatch', { parent: 'orchestrator', child: 'scout', task: 'Map the payment flow' }),
    ev(1, 'agent_spawn', { agent: undefined, name: 'scout', parent: 'orchestrator' }),
    ev(2, 'model_detected', { agent: 'scout', model: 'claude-haiku-4-5' }),
    ev(3, 'tool_call_start', { agent: 'scout', tool: 'Grep' }),
    ev(4, 'model_step', { agent: 'scout', usage: { output_tokens: 300 } }),
    ev(9, 'subagent_return', { child: 'scout', parent: 'orchestrator', summary: 'Three services, one queue' }),
    ev(9, 'agent_complete', { agent: undefined, name: 'scout' }),
  ], 12)
  assert.deepEqual(h.subagents, [{
    name: 'scout', start: 1, end: 9, task: 'Map the payment flow', model: 'claude-haiku-4-5',
    summary: 'Three services, one queue', requests: 1, tools: 1, outputTokens: 300,
  }])
})

test('subagents in parallel pack more agent time than the wall clock', () => {
  // As the relay sends them: a spawn and a completion name the agent, with no `agent` field
  const sub = (name: string, from: number, to?: number) => [
    ev(from, 'agent_spawn', { agent: undefined, name, parent: 'orchestrator' }),
    ...(to === undefined ? [] : [ev(to, 'agent_complete', { agent: undefined, name })]),
  ]
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(2, 'tool_call_start', { tool: 'Agent' }),
    ...sub('a', 2, 12), ...sub('b', 2, 10), ...sub('c', 4),
    ev(12, 'tool_call_end', { tool: 'Agent' }),
  ].sort((x, y) => x.time - y.time), 20)
  // Main: thinking 0-2 and 12-20; subagents 10 + 8 + 16 (c still out)
  const p = parallelism(h)
  assert.equal(p.agentTime, 10 + 10 + 8 + 16)
  assert.equal(p.peak, 3)
})

test('durations read as m:ss or h:mm:ss', () => {
  assert.equal(formatDuration(65), '1:05')
  assert.equal(formatDuration(3723.9), '1:02:03')
  assert.equal(formatDuration(-4), '0:00')
})

test('between turns, a workflow the Stop hook listed as left running is what you wait on, until its status', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    step(10, 'end_turn'),                                                         // 0-10 thinking
    // A dev server and a monitor run on: you don't wait on them
    ev(10, 'background_tasks', { tasks: [{ type: 'shell', status: 'running' }, { type: 'monitor', status: 'running' }, { type: 'workflow', status: 'running', runId: 'run-1' }] }),
    ev(25, 'workflow_status', { runId: 'run-other', status: 'completed' }), // another run's: no change
    ev(30, 'workflow_status', { runId: 'run-1', status: 'completed' }),          // 10-30 subagents: the workflow
    ev(40, 'message', { role: 'user' }),                                         // 30-40 waiting
    step(50, 'end_turn'),                                                         // 40-50 thinking
    ev(50, 'background_tasks', { tasks: [{ type: 'workflow', status: 'running' }] }),
    ev(60, 'message', { role: 'user' }),                                         // 50-60 subagents
    // This turn ends with no list (interrupted, or an older Claude Code): the last one is gone
    step(70, 'end_turn'),                                                         // 60-70 thinking
  ], 100)                                                                         // 70-100 waiting
  assert.deepEqual(h.totals, { thinking: 30, tools: 0, subagents: 30, permission: 0, waiting: 40 })
})


test('the engine’s word that the session waits on you: a permission dialog, or a question', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(5, 'tool_call_start', { tool: 'AskUserQuestion' }),                             // 0-5 thinking
    ev(6, 'session_state', { status: 'waiting', waitingFor: 'input needed' }),        // 5-6 tools
    ev(16, 'session_state', { status: 'busy' }),                                      // 6-16 waiting for you
    ev(17, 'tool_call_end', { tool: 'AskUserQuestion' }),                             // 16-17 tools
    ev(18, 'tool_call_start', { tool: 'Bash' }),                                      // 17-18 thinking
    ev(19, 'session_state', { status: 'waiting', waitingFor: 'permission prompt' }),  // 18-19 tools
    ev(25, 'session_state', { status: 'busy' }),                                      // 19-25 permission
    ev(27, 'tool_call_end', { tool: 'Bash' }),                                        // 25-27 tools
    step(30, 'end_turn'),                                                             // 27-30 thinking
  ], 30)
  assert.deepEqual(h.totals, { thinking: 9, tools: 5, subagents: 0, permission: 6, waiting: 10 })
  assert.equal(h.turnLog[0]!.work, 20)
})

test('an interrupt ends the turn, and the turn says who stopped it', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user', content: 'Refactor it all' }),
    ev(2, 'tool_call_start', { tool: 'Bash' }),
    ev(8, 'turn_interrupted', { source: 'user', reason: 'stop', via: 'terminal' }),
  ], 20)
  assert.deepEqual(h.turnLog[0]!.interrupted, { source: 'user', reason: 'stop' })
  assert.equal(h.turnLog[0]!.end, 8)
  assert.equal(h.totals.waiting, 12)
})

test('the prompt cache as Claude Code keeps it stands over the one worked out from usage', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    step(10, 'end_turn', { cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000 }),
    ev(11, 'session_measure', { contextWindow: 1_000_000, promptCache: {
      ttl: 3600, isWarm: true, expiresInS: 3590, lastMissCauses: ['model_changed'], recacheTokens: 42_500,
    } }),
  ], 20)
  assert.equal(h.cache!.isMeasured, true)
  assert.equal(h.cache!.ttl, 3600)
  assert.equal(h.cache!.expiresAt, 11 + 3590)
  assert.equal(h.cache!.tokens, 42_500)
  assert.equal(h.cache!.model, 'unknown-model')
  assert.deepEqual(h.cache!.lastMissCauses, ['model_changed'])
  assert.equal(missCausesLabel(['model_changed', 'ttl_expired_5m']), 'the model changed, it lapsed after 5 minutes')
})

test('a Code Mode script that runs on past its receipt is background work: its calls start no turn', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(1, 'tool_call_start', { tool: 'REPL', toolUseId: 'tu-s' }),
    ev(2, 'tool_call_end', { tool: 'REPL', toolUseId: 'tu-s', background: true, taskId: 'eval-4' }),
    step(4, 'end_turn'),
    ev(10, 'tool_call_start', { tool: 'Bash', toolUseId: 'repl_1', script: 'tu-s' }),
    ev(14, 'tool_call_end', { tool: 'Bash', toolUseId: 'repl_1', script: 'tu-s' }),
    ev(20, 'tool_background_end', { tool: 'REPL', toolUseId: 'tu-s', taskId: 'eval-4', status: 'completed' }),
  ], 30)
  assert.equal(h.turns, 1)
  // From the turn's end until the script settles, it is a tool still at work; then you're waited on
  assert.deepEqual(h.totals, { thinking: 3, tools: 17, subagents: 0, permission: 0, waiting: 10 })
})

test('a cache usage moved after the last measurement stands over it; a warm one with no expiry lasts its TTL', () => {
  const stale = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(1, 'session_measure', { promptCache: { ttl: 300, isWarm: true, expiresInS: 300 } }),
    step(10, 'end_turn'),
    // The bridge turned off: requests go on, no measurement follows them
    ev(900, 'message', { role: 'user' }),
    step(910, 'end_turn', { cache_read_input_tokens: 40_000 }),
  ], 920)
  assert.equal(stale.cache!.isMeasured, undefined)
  assert.ok(stale.cache!.expiresAt > 910)

  const warm = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(5, 'session_measure', { promptCache: { ttl: 3600, isWarm: true } }),
  ], 10)
  assert.equal(warm.cache!.expiresAt, 5 + 3600)
})

test('your message ends a wait the engine reported, where its busy went unseen', () => {
  const h = timeHorizon([
    spawn,
    ev(0, 'message', { role: 'user' }),
    ev(2, 'session_state', { status: 'waiting', waitingFor: 'permission prompt' }),
    step(4, 'end_turn'),
    ev(10, 'message', { role: 'user' }),
    step(20, 'end_turn'),
  ], 30)
  assert.equal(h.totals.permission, 2)
  assert.equal(h.totals.thinking, 2 + 10)
})
