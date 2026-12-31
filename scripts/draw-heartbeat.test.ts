import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { stopReasonColor } from '../web/components/agent-visualizer/canvas/draw-heartbeat'
import { COLORS } from '../web/lib/colors'

test('a request that stopped in trouble pulses in the error color', () => {
  for (const reason of ['max_tokens', 'model_context_window_exceeded', 'refusal', 'schema_enforcement_failed']) {
    assert.equal(stopReasonColor(reason), COLORS.error, reason)
  }
})

test('a tool call, a finished answer and an unknown reason are no trouble', () => {
  assert.equal(stopReasonColor('tool_use'), COLORS.tool)
  assert.equal(stopReasonColor('end_turn'), COLORS.complete)
  assert.equal(stopReasonColor('something_new'), COLORS.holoBase)
})
