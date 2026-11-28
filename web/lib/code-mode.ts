/**
 * Code Mode (Claude Code 2.1.323+, experimental): the model writes a script and runs it with one
 * call of the `REPL` tool, and the script calls the tools. The bridge mod sends each call the
 * script makes with the script's tool_use_id, so the canvas hangs them under its card.
 */
import type { ToolCallNode } from './agent-types'

/** The tool that runs a Code Mode script */
export const CODE_MODE_TOOL = 'REPL'

/** What a tool call's card says: its tool and arguments, and for a script, "Code", how many calls
 *  it has made and its first line */
export function toolCardLabel(tool: Pick<ToolCallNode, 'toolName' | 'args' | 'scriptCalls'>): string {
  if (tool.toolName !== CODE_MODE_TOOL) return `${tool.toolName}: ${tool.args}`
  const calls = tool.scriptCalls ? ` · ${tool.scriptCalls} ${tool.scriptCalls === 1 ? 'call' : 'calls'}` : ''
  return `Code${calls}: ${tool.args}`
}
