import { FALLBACK_CONTEXT_SIZE, MODEL_FAMILY_CONTEXT } from './canvas-constants'
import { canonicalModelId } from './utils'

/** An agent's context window once its model is known: the one Claude Code named (a hook, or the
 *  bridge mod's measurement) where given, else the one named before for the same model, else the
 *  model family's. A model switch drops a named window, which was that model's */
export function agentWindow(
  model: string, named: number | undefined, before: { model: string; size: number } | undefined, guess: number,
): { tokensMax: number; measuredWindow?: { model: string; size: number } } {
  if (named && named > 0) return { tokensMax: named, measuredWindow: { model, size: named } }
  if (before && before.model === model) return { tokensMax: before.size, measuredWindow: before }
  return { tokensMax: guess }
}

/** The context window Claude Code assumes for a model. A family it recognizes has its own; since
 *  2.1.326 an ID it doesn't, such as a gateway's `claude-sonnet-latest` or another vendor's, gets
 *  1M. A window a hook or the mod names stands over this estimate */
export function contextWindowSize(modelId: string | undefined): number {
  if (!modelId) return FALLBACK_CONTEXT_SIZE
  const id = canonicalModelId(modelId)
  return MODEL_FAMILY_CONTEXT.find(({ pattern }) => pattern.test(id))?.size ?? FALLBACK_CONTEXT_SIZE
}
