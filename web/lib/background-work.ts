/**
 * Work that goes on in the background: why a call went there, whether you wait on it between
 * turns, and what you attached to a message.
 */

/** Why a shell command went on in the background, as its result says (the host's `backgroundReason`) */
const BACKGROUND_REASONS: Record<string, string> = {
  started: 'Started in the background',
  timeout: 'Moved to the background at its timeout',
  you: 'Moved to the background by you (Ctrl+B)',
  message: 'Moved to the background so a message could reach Claude',
  'agent-report': "Moved to the background so a subagent's report could reach Claude",
  'after-job': 'Moved to the background when the job it waited on ended',
  plugin: 'Moved to the background by a plugin',
  cap: 'Moved to the background at the foreground limit',
  moved: 'Moved to the background while it ran',
}

/** What a background call's badge says of it: why it went there, and how its result comes */
export function backgroundText(reason?: string, taskId?: string): string {
  const why = (reason && BACKGROUND_REASONS[reason]) || 'Returned before its result'
  return `${why}; runs on as a background task${taskId ? ` (${taskId})` : ''}, its result arriving as a task notification`
}

/** Whether a call in the background is work you wait on between turns. A command started there is
 *  as often a dev server or a watch that runs all session; one moved there was being waited on,
 *  until your next message (the time horizon drops it then: `npm run dev` is moved at its
 *  timeout too), and an MCP call or a script that ran on past its receipt (no reason) is work
 *  under way until its notification */
export function isAwaitedBackground(reason?: string): boolean {
  return reason !== 'started'
}

/** An image or document you sent with a message */
export interface MessageAttachment {
  type: 'image' | 'document'
  mediaType?: string
}

/** The attachments an event names, kept to their known shape */
export function readAttachments(value: unknown): MessageAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = value.flatMap((a): MessageAttachment[] => {
    if (!a || typeof a !== 'object') return []
    const { type, mediaType } = a as { type?: unknown; mediaType?: unknown }
    if (type !== 'image' && type !== 'document') return []
    return [{ type, ...(typeof mediaType === 'string' ? { mediaType } : {}) }]
  })
  return list.length ? list : undefined
}

/** "2 images · 1 PDF": what a message carried, by kind */
export function attachmentsLabel(attachments: readonly MessageAttachment[]): string {
  const counts = new Map<string, number>()
  for (const a of attachments) {
    const kind = a.type === 'image' ? 'image' : a.mediaType === 'application/pdf' ? 'PDF' : 'document'
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return [...counts].map(([kind, n]) => `${n} ${kind}${n === 1 ? '' : 's'}`).join(' · ')
}
