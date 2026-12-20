/**
 * A shell command that went on in the background, from its result's own fields: started there
 * (`run_in_background`), or moved there while it ran, at its timeout, by your Ctrl+B, or for a
 * message or a subagent's report that had to reach Claude (2.1.349 and 2.1.352 move more of
 * them). The command hook's `tool_response` and the transcript's `toolUseResult` hold the same
 * fields, and the bridge mod reads them too (`shellBackground` in plugin/hooks/register.ts).
 */

/** The tools whose result says when their command went on in the background */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell'])

/** Why a command went on in the background: `started` there, or moved there while it ran */
export type BackgroundReason = 'started' | 'timeout' | 'you' | 'message' | 'agent-report' | 'after-job' | 'plugin' | 'cap' | 'moved'

export interface ShellBackground {
  taskId: string
  reason: BackgroundReason
  /** It ends with its agent's final response (a synchronous subagent's): no notification follows */
  endsWithAgent: boolean
}

/** The background task a shell call's result says it runs on as, and why; undefined otherwise.
 *  Most reasons a move has are internal fields, which the mod API leaves out: a call that asked
 *  for none (`run_in_background`) and says no more was `moved` */
export function shellBackground(toolName: string, result: unknown, startedThere: boolean): ShellBackground | undefined {
  if (!SHELL_TOOLS.has(toolName) || !result || typeof result !== 'object' || Array.isArray(result)) return undefined
  const r = result as Record<string, unknown>
  if (typeof r.backgroundTaskId !== 'string' || !r.backgroundTaskId) return undefined
  const reason: BackgroundReason = typeof r.timedOutAfterMs === 'number' ? 'timeout'
    : r.backgroundedByUser === true ? 'you'
    : r.backgroundedToDeliverMessage === true ? 'message'
    : r.backgroundedForAgentReport === true ? 'agent-report'
    : r.backgroundedAfterJob === true ? 'after-job'
    : r.backgroundedByPlugin === true || r.backgroundedByTurnAbort === true ? 'plugin'
    : typeof r.backgroundLimitMs === 'number' ? 'cap'
    : startedThere ? 'started' : 'moved'
  return { taskId: r.backgroundTaskId, reason, endsWithAgent: r.backgroundEndsWithFinalResponse === true }
}

/** The main conversation's shell tasks that its Stop hook's list (2.1.329) no longer shows running,
 *  with the status it gives where it lists one: they have ended. Undefined where the hook lists
 *  nothing, as an older engine's doesn't: nothing can be said then */
export function endedShellTasks(
  tracked: Iterable<string>, listed: unknown,
): Array<{ taskId: string; status?: string }> | undefined {
  if (!Array.isArray(listed)) return undefined
  const statuses = new Map<string, string | undefined>()
  for (const t of listed) {
    if (t && typeof t === 'object' && typeof (t as { id?: unknown }).id === 'string') {
      const status = (t as { status?: unknown }).status
      statuses.set((t as { id: string }).id, typeof status === 'string' ? status : undefined)
    }
  }
  const ended: Array<{ taskId: string; status?: string }> = []
  for (const taskId of tracked) {
    const status = statuses.get(taskId)
    if (statuses.has(taskId) && (status === undefined || status === 'running' || status === 'pending')) continue
    ended.push({ taskId, ...(status ? { status } : {}) })
  }
  return ended
}

/** The context window a hook names (2.1.345: `context_window.context_window_size` on tool,
 *  permission, Stop and SubagentStop hooks), or undefined */
export function hookContextWindow(contextWindow: unknown): number | undefined {
  if (!contextWindow || typeof contextWindow !== 'object') return undefined
  const size = (contextWindow as { context_window_size?: unknown }).context_window_size
  return typeof size === 'number' && size > 0 ? size : undefined
}
