import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { attachmentsLabel, backgroundText, isAwaitedBackground, readAttachments } from '../web/lib/background-work'
import { agentWindow } from '../web/lib/context-window'

test('a call in the background is waited on unless its command was started there', () => {
  assert.equal(isAwaitedBackground('started'), false)
  assert.equal(isAwaitedBackground('timeout'), true)
  assert.equal(isAwaitedBackground('moved'), true)
  assert.equal(isAwaitedBackground(undefined), true) // an MCP call, or a script past its receipt
})

test("a background call's badge says why it went there", () => {
  assert.match(backgroundText('timeout', 'b7'), /^Moved to the background at its timeout; .*\(b7\)/)
  assert.match(backgroundText(undefined), /^Returned before its result;/)
  assert.match(backgroundText('something-new'), /^Returned before its result;/)
})

test('attachments are counted by kind, and only known shapes are kept', () => {
  const list = readAttachments([
    { type: 'image', mediaType: 'image/png' }, { type: 'image' }, { type: 'document', mediaType: 'application/pdf' },
    { type: 'document', mediaType: 'text/plain' }, { type: 'audio' }, null,
  ])!
  assert.equal(list.length, 4)
  assert.equal(attachmentsLabel(list), '2 images · 1 PDF · 1 document')
  assert.equal(readAttachments([]), undefined)
  assert.equal(readAttachments('image'), undefined)
})

test('the window Claude Code names stands over the guess, for as long as the model stays', () => {
  const named = agentWindow('claude-sonnet-5-5', 1_000_000, undefined, 200_000)
  assert.deepEqual(named, { tokensMax: 1_000_000, measuredWindow: { model: 'claude-sonnet-5-5', size: 1_000_000 } })
  // The transcript names the same model later, with no window: the named one holds
  assert.deepEqual(agentWindow('claude-sonnet-5-5', undefined, named.measuredWindow, 200_000), named)
  // Another model: the guess, until a hook names its window
  assert.deepEqual(agentWindow('claude-haiku-5-5', undefined, named.measuredWindow, 200_000), { tokensMax: 200_000 })
})
