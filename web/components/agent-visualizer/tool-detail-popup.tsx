import { POPUP } from '@/lib/agent-types'
import { COLORS } from '@/lib/colors'
import { ToolContentRenderer } from './tool-content-renderer'
import { PanelHeader, DetailPopup } from './shared-ui'
import { backgroundText } from '@/lib/background-work'

interface ToolDetailPopupProps {
  tool: {
    id: string
    toolName: string
    state: 'running' | 'complete' | 'error'
    args: string
    result?: string
    tokenCost?: number
    inputData?: Record<string, unknown>
    readOnly?: boolean
    blocked?: boolean
    unasked?: boolean
    background?: boolean
    taskId?: string
    backgroundReason?: string
  }
  position: { x: number; y: number }
  onClose: () => void
}

export function ToolDetailPopup({ tool, position, onClose }: ToolDetailPopupProps) {
  const stateColor = tool.state === 'running' ? COLORS.tool_calling : COLORS.complete

  return (
    <DetailPopup position={position} width={POPUP.tool.width} estimatedHeight={POPUP.tool.estimatedHeight} onClose={onClose}>
      <PanelHeader onClose={onClose}>
        <span className="text-[9px]" style={{ color: stateColor }}>
          {tool.state === 'running' ? '⚙' : '✓'}
        </span>
        <span className="text-[11px] font-mono font-semibold" style={{ color: COLORS.tool_calling }}>
          {tool.toolName}
        </span>
        <span className="text-[9px] font-mono capitalize" style={{ color: stateColor + '90' }}>
          {tool.state}
        </span>
        {tool.background && tool.state === 'running' && (
          <span className="text-[8px] font-mono px-1 rounded" title={backgroundText(tool.backgroundReason, tool.taskId)}
            style={{ color: COLORS.tool_calling, border: `1px solid ${COLORS.tool_calling}40` }}>
            {tool.backgroundReason && tool.backgroundReason !== 'started' ? `background · ${tool.backgroundReason}` : 'background'}
          </span>
        )}
        {tool.unasked && (
          <span className="text-[8px] font-mono px-1 rounded" title="Refused at a permission check without a dialog: nobody was asked (permissions.denyInsteadOfPrompting, or a session nobody can be asked in)"
            style={{ color: COLORS.error, border: `1px solid ${COLORS.error}40` }}>
            unasked
          </span>
        )}
        {tool.blocked && (
          <span className="text-[8px] font-mono px-1 rounded" title="Refused before it ran: a deny rule, auto mode, a hook or a dialog’s No. It did nothing"
            style={{ color: COLORS.error, border: `1px solid ${COLORS.error}40` }}>
            didn’t run
          </span>
        )}
        {tool.readOnly && (
          <span className="text-[8px] font-mono px-1 rounded" title="Its tool held this input read-only (the bridge mod)"
            style={{ color: COLORS.textDim, border: `1px solid ${COLORS.holoBorder12}` }}>
            read-only
          </span>
        )}
      </PanelHeader>

      {/* Rich content */}
      {tool.inputData ? (
        <ToolContentRenderer
          toolName={tool.toolName}
          inputData={tool.inputData}
          args={tool.args}
          compact={false}
        />
      ) : (
        <div className="text-[10px] font-mono" style={{ color: COLORS.textPrimary + '90' }}>
          {tool.args}
        </div>
      )}

      {/* Result */}
      {tool.result && (
        <div
          className="mt-2 rounded px-2 py-1 text-[9px] font-mono"
          style={{
            background: COLORS.resultBg,
            border: `1px solid ${COLORS.resultBorder}`,
            color: COLORS.complete + '90',
          }}
        >
          <span className="opacity-50 mr-1">Result:</span>
          {tool.result}
        </div>
      )}

      {/* Token cost */}
      {tool.tokenCost != null && tool.tokenCost > 0 && (
        <div className="mt-1.5 text-[9px] font-mono" style={{ color: COLORS.textMuted }}>
          {tool.tokenCost} tokens
        </div>
      )}
    </DetailPopup>
  )
}
