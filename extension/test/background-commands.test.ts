/**
 * Shell commands that go on in the background, as a transcript records them (the result's
 * `toolUseResult` says so and why, a task notification says when it ended), the context window a
 * command hook names (2.1.345), and the images and documents sent with a message.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AgentEvent } from '../src/protocol'
import { TranscriptParser, messageAttachments } from '../src/transcript-parser'
import { createWatchedSession } from '../src/watched-session'
import { ORCHESTRATOR_NAME } from '../src/constants'
import { endedShellTasks, hookContextWindow, shellBackground } from '../src/background-calls'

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
  const subPending = new Map()
  const subSeen = new Set<string>()
  const line = (entry: Record<string, unknown>, agent = ORCHESTRATOR_NAME) => agent === ORCHESTRATOR_NAME
    ? parser.processTranscriptLine(JSON.stringify(entry), agent, session.pendingToolCalls, session.seenToolUseIds, 's1', session.seenMessageHashes)
    : parser.processTranscriptLine(JSON.stringify(entry), agent, subPending, subSeen, 's1', new Set())
  return { events, line }
}

const call = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', uuid: `a-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
})
const result = (id: string, text: string, toolUseResult?: Record<string, unknown>) => ({
  type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  ...(toolUseResult ? { toolUseResult } : {}),
})
const notice = (taskId: string, toolUseId: string, status: string, summary: string) => ({
  type: 'user', uuid: `n-${taskId}`, message: { role: 'user', content: [
    '<task-notification>', `<task-id>${taskId}</task-id>`, `<tool-use-id>${toolUseId}</tool-use-id>`,
    `<status>${status}</status>`, `<summary>${summary}</summary>`, '</task-notification>',
  ].join('\n') },
})
const shellResult = (extra: Record<string, unknown>) => ({ stdout: '', stderr: '', interrupted: false, isImage: false, ...extra })

describe('shell commands in the background', () => {
  it('a command moved there at its timeout stays out, with why, until its task notification', () => {
    const { events, line } = setup()
    line(call('tu-1', 'Bash', { command: 'pnpm test' }))
    line(result('tu-1', 'Command was moved to the background as b7k2.', shellResult({ backgroundTaskId: 'b7k2', timedOutAfterMs: 120000 })))
    const end = events.find(e => e.type === 'tool_call_end')!
    assert.deepEqual([end.payload.background, end.payload.taskId, end.payload.backgroundReason], [true, 'b7k2', 'timeout'])

    line(notice('b7k2', 'tu-1', 'failed', 'Background command "pnpm test" failed with exit code 1'))
    assert.deepEqual(events.filter(e => e.type === 'tool_background_end').map(e => e.payload), [{
      agent: ORCHESTRATOR_NAME, tool: 'Bash', taskId: 'b7k2', status: 'failed',
      result: 'Background command "pnpm test" failed with exit code 1', isError: true,
    }])
  })

  it('a command started there says so; one moved for an internal reason says that reason', () => {
    const { events, line } = setup()
    line(call('tu-d', 'Bash', { command: 'pnpm dev', run_in_background: true }))
    line(result('tu-d', 'Command running in background with ID: b9.', shellResult({ backgroundTaskId: 'b9' })))
    line(call('tu-m', 'Bash', { command: 'sleep 600' }))
    line(result('tu-m', 'Command was moved to the background as b10.', shellResult({ backgroundTaskId: 'b10', backgroundedToDeliverMessage: true })))
    assert.deepEqual(events.filter(e => e.type === 'tool_call_end').map(e => e.payload.backgroundReason), ['started', 'message'])
  })

  it("a subagent's notification ends its command, and a synchronous one's command ends with its report", () => {
    const { events, line } = setup()
    line(call('tu-a', 'Agent', { description: 'Run the suite', prompt: 'Run it', subagent_type: 'general-purpose' }))
    line(call('tu-s1', 'Bash', { command: 'pnpm e2e' }), 'Run the suite')
    line(result('tu-s1', 'moved', shellResult({ backgroundTaskId: 'b21', timedOutAfterMs: 600000 })), 'Run the suite')
    line(call('tu-s2', 'Bash', { command: 'pnpm build' }), 'Run the suite')
    line(result('tu-s2', 'moved', shellResult({ backgroundTaskId: 'b22', backgroundEndsWithFinalResponse: true })), 'Run the suite')
    line(notice('b21', 'tu-s1', 'completed', 'Background command "pnpm e2e" completed'), 'Run the suite')
    line(result('tu-a', 'All green'))

    assert.deepEqual(events.filter(e => e.type === 'tool_background_end').map(e => [e.payload.agent, e.payload.taskId, e.payload.status]), [
      ['Run the suite', 'b21', 'completed'],
      ['Run the suite', 'b22', 'killed'],
    ])
  })

  it("a subagent's commands end with it by its own name, even with no description, and when read after its report", () => {
    const { events, line } = setup()
    line(call('tu-a', 'Agent', { prompt: 'Find the flaky test', subagent_type: 'Explore' }))
    line(call('tu-s1', 'Bash', { command: 'pnpm build' }), 'Explore')
    line({ ...result('tu-s1', 'moved', shellResult({ backgroundTaskId: 'b31', backgroundEndsWithFinalResponse: true })), timestamp: '2026-12-20T08:00:01Z' }, 'Explore')
    line({ ...result('tu-a', 'Found it'), timestamp: '2026-12-20T08:00:05Z' })
    // Its transcript is read on after the report: a command from before it has ended with it
    line(call('tu-s2', 'Bash', { command: 'pnpm lint' }), 'Explore')
    line({ ...result('tu-s2', 'moved', shellResult({ backgroundTaskId: 'b32', backgroundEndsWithFinalResponse: true })), timestamp: '2026-12-20T08:00:04Z' }, 'Explore')
    // A command after the report (it was resumed) runs on
    line(call('tu-s3', 'Bash', { command: 'pnpm e2e' }), 'Explore')
    line({ ...result('tu-s3', 'moved', shellResult({ backgroundTaskId: 'b33', backgroundEndsWithFinalResponse: true })), timestamp: '2026-12-20T08:09:00Z' }, 'Explore')

    assert.deepEqual(events.filter(e => e.type === 'tool_background_end').map(e => [e.payload.agent, e.payload.taskId, e.payload.status]), [
      ['Explore', 'b31', 'killed'],
      ['Explore', 'b32', 'killed'],
    ])
  })

  it('reads why from the result, and nothing for another tool or a result without a task', () => {
    assert.deepEqual(shellBackground('Bash', { backgroundTaskId: 'b1', backgroundedByUser: true }, false), { taskId: 'b1', reason: 'you', endsWithAgent: false })
    assert.equal(shellBackground('Bash', { backgroundTaskId: 'b1' }, false)?.reason, 'moved')
    assert.equal(shellBackground('PowerShell', { backgroundTaskId: 'b1' }, true)?.reason, 'started')
    assert.equal(shellBackground('Read', { backgroundTaskId: 'b1' }, false), undefined)
    assert.equal(shellBackground('Bash', { stdout: 'ok' }, false), undefined)
    assert.equal(shellBackground('Bash', 'Command running in background', false), undefined)
  })
})

describe('shell commands in the background, on the command hooks alone', () => {
  it("a task the Stop hook no longer lists as running has ended, with the status it gives", () => {
    const listed = [{ id: 'b1', type: 'shell', status: 'running' }, { id: 'b2', type: 'shell', status: 'failed' }, { id: 'w1', type: 'workflow' }]
    assert.deepEqual(endedShellTasks(['b1', 'b2', 'b3'], listed), [{ taskId: 'b2', status: 'failed' }, { taskId: 'b3' }])
  })

  it('a Stop hook that lists nothing, as before 2.1.329, ends nothing', () => {
    assert.equal(endedShellTasks(['b1'], undefined), undefined)
    assert.deepEqual(endedShellTasks(['b1'], []), [{ taskId: 'b1' }])
  })
})

describe('what a hook and a message carry', () => {
  it("a hook's context window is read from its object, and nothing else", () => {
    assert.equal(hookContextWindow({ context_window_size: 1_000_000 }), 1_000_000)
    assert.equal(hookContextWindow(200_000), undefined) // the mod's SessionMeasure sends a number
    assert.equal(hookContextWindow({ context_window_size: 0 }), undefined)
    assert.equal(hookContextWindow(undefined), undefined)
  })

  it('the images and documents you sent go with the message, not a tool screenshot', () => {
    const { events, line } = setup()
    line({ type: 'user', uuid: 'u1', message: { role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } },
      { type: 'text', text: 'Why does this layout break?' },
    ] } })
    const sent = events.find(e => e.type === 'message')!
    assert.deepEqual(sent.payload.attachments, [{ type: 'image', mediaType: 'image/png' }, { type: 'document', mediaType: 'application/pdf' }])
    assert.equal(messageAttachments([{ type: 'tool_result', content: [{ type: 'image' }] }]), undefined)
  })
})
