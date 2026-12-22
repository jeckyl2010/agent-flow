/** What an agent has spent, folded from its model_step events. */
import type { AgentSpend, ModelOutput } from './agent-types'
import { stepCost, totalCost, type StepUsage } from './model-pricing'

export type SpendTotals = Omit<AgentSpend, 'lastCacheHit'>

/** An agent's spend after a model_step: the relay's totals where it sends them, else the step added */
export function spendAfter(prev: AgentSpend | undefined, payload: Record<string, unknown>, usage: StepUsage, model?: string): SpendTotals {
  return spendFromTotals(payload.totals, payload.isComplete === true) ?? addStep(prev, usage, stepCost(usage, model), model)
}

export function asUsage(v: unknown): StepUsage | undefined {
  if (!v || typeof v !== 'object') return undefined
  const u = v as Record<string, unknown>
  const n = (k: string) => (typeof u[k] === 'number' ? u[k] as number : 0)
  return {
    input_tokens: n('input_tokens'),
    output_tokens: n('output_tokens'),
    cache_read_input_tokens: n('cache_read_input_tokens'),
    cache_creation_input_tokens: n('cache_creation_input_tokens'),
    cache_creation_1h_input_tokens: n('cache_creation_1h_input_tokens'),
    ...(u.speed === 'fast' ? { speed: 'fast' as const } : {}),
  }
}

/** The agent's usage so far as the relay totals it, per model: `{ steps, byModel: [{ model, ...usage }] }` */
function spendFromTotals(v: unknown, isComplete: boolean): SpendTotals | undefined {
  if (!v || typeof v !== 'object') return undefined
  const { steps, byModel } = v as { steps?: unknown; byModel?: unknown }
  if (typeof steps !== 'number' || !Array.isArray(byModel)) return undefined
  const spend = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, steps, isComplete, byModel: [] as ModelOutput[] }
  for (const entry of byModel) {
    const usage = asUsage(entry)
    if (!usage) continue
    const model = typeof (entry as { model?: unknown }).model === 'string' ? (entry as { model: string }).model : undefined
    const requests = (entry as { requests?: unknown }).requests
    if (model) spend.byModel.push({
      model, output: usage.output_tokens,
      // Older relays sent no count per model: a single model made them all
      requests: typeof requests === 'number' ? requests : byModel.length === 1 ? steps : 0,
    })
    const { long_prompt: longPrompt, fast } = entry as { long_prompt?: unknown; fast?: unknown }
    spend.cost += totalCost({ ...usage, long_prompt: asUsage(longPrompt), fast: asUsage(fast) }, model)
    spend.input += usage.input_tokens
    spend.output += usage.output_tokens
    spend.cacheRead += usage.cache_read_input_tokens
    spend.cacheWrite += usage.cache_creation_input_tokens
  }
  return spend
}

/** Adds one request to what the agent had: for events that carry no totals (the demo scenario) */
function addStep(prev: AgentSpend | undefined, usage: StepUsage, cost: number, model?: string): SpendTotals {
  const byModel = (prev?.byModel ?? []).map(m => ({ ...m }))
  if (model) {
    const entry = byModel.find(m => m.model === model)
    if (entry) { entry.output += usage.output_tokens; entry.requests++ }
    else byModel.push({ model, output: usage.output_tokens, requests: 1 })
  }
  return {
    byModel,
    cost: (prev?.cost ?? 0) + cost,
    input: (prev?.input ?? 0) + usage.input_tokens,
    output: (prev?.output ?? 0) + usage.output_tokens,
    cacheRead: (prev?.cacheRead ?? 0) + usage.cache_read_input_tokens,
    cacheWrite: (prev?.cacheWrite ?? 0) + usage.cache_creation_input_tokens,
    steps: (prev?.steps ?? 0) + 1,
    isComplete: prev?.isComplete ?? true,
  }
}
