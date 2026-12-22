import type { Agent, AgentSpend, ModelStepPulse, ModelTag } from '@/lib/agent-types'
import type { InferenceSite } from '@/lib/inference-zone'
import { effortColor } from '@/lib/effort'
import { modelTagLabel } from '@/lib/utils'
import { stepCost, cacheHitRatio } from '@/lib/model-pricing'
import { asUsage, spendAfter } from '@/lib/agent-spend'
import { HEARTBEAT } from '@/lib/canvas-constants'
import { asString } from './types'
import type { MutableEventState } from './process-event'

/** Where the request ran, as the bridge mod reports it: `{ platform, region? }` */
function asSite(v: unknown): InferenceSite | undefined {
  if (!v || typeof v !== 'object') return undefined
  const { platform, region, gateway } = v as { platform?: unknown; region?: unknown; gateway?: unknown }
  if (platform !== 'anthropic' && platform !== 'bedrock' && platform !== 'vertex' && platform !== 'foundry') return undefined
  return {
    platform,
    ...(typeof region === 'string' && region ? { region } : {}),
    ...(typeof gateway === 'string' && gateway ? { gateway } : {}),
  }
}

/** One model request the API measured (the agent-flow-bridge mod): the agent's spend, and a pulse
 *  for its heartbeat; the session's cost goes on the main agent. */
export function handleModelStep(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
): void {
  const agentName = asString(payload.agent)
  const agent = state.agents.get(agentName)
  const usage = asUsage(payload.usage)
  if (!agent || !usage) return

  const model = typeof payload.model === 'string' ? payload.model : agent.model
  const effort = typeof payload.effort === 'string' ? payload.effort : undefined
  const cost = stepCost(usage, model)
  const totals = spendAfter(agent.spend, payload, usage, model)
  const spend: AgentSpend = {
    ...totals,
    lastCacheHit: cacheHitRatio(usage) ?? agent.spend?.lastCacheHit,
    inference: asSite(payload.inference) ?? agent.spend?.inference,
  }
  const pulse: ModelStepPulse = {
    time: currentTime,
    outputTokens: usage.output_tokens,
    stopReason: typeof payload.stopReason === 'string' ? payload.stopReason : '',
    cost,
    effort,
  }
  const recentSteps = [...(agent.recentSteps ?? []), pulse].slice(-HEARTBEAT.maxPulses)
  const modelTag = model ? nextModelTag(agent, model, effort, currentTime, state) : agent.modelTag
  state.agents.set(agentName, { ...agent, spend, recentSteps, modelTag })

  if (typeof payload.sessionCostUsd === 'number') {
    const main = findMain(state.agents)
    if (main) state.agents.set(main.id, { ...main, sessionCostUsd: payload.sessionCostUsd })
  }
}

/** The agent's model tag after this request: a change restarts its animation and marks the timeline */
function nextModelTag(
  agent: Agent,
  model: string,
  effort: string | undefined,
  currentTime: number,
  state: MutableEventState,
): ModelTag {
  const prev = agent.modelTag
  if (prev && prev.model === model && prev.effort === effort) return prev

  const label = modelTagLabel(model, effort)
  if (prev) {
    const entry = state.timelineEntries.get(agent.id)
    if (entry) {
      const marker = { time: currentTime, label, color: effortColor(effort) }
      state.timelineEntries.set(agent.id, { ...entry, markers: [...(entry.markers ?? []), marker] })
    }
  }
  return { model, effort, changedAt: currentTime, previousLabel: prev ? modelTagLabel(prev.model, prev.effort) : undefined }
}

function findMain(agents: Map<string, Agent>): Agent | undefined {
  for (const a of agents.values()) if (a.isMain) return a
  return undefined
}
