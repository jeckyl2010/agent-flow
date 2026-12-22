/** The demo's sky: eight made-up sessions in four projects, each playing its own short loop. */
import type { AgentEvent, SessionInfo } from './bridge-types'

/** Seconds into the loop, the event, and what it says */
type Beat = [at: number, type: string, payload: Record<string, unknown>]

interface DemoSession {
  id: string
  title: string
  project: string
  model?: string
  /** Tokens in its context as the demo opens */
  context: number
  /** How long ago the last thing happened in it as the demo opens, s */
  quietFor?: number
  /** The loop's length, s; left out, it plays once */
  every?: number
  beats: Beat[]
}

const MAIN = 'orchestrator'
const prompt = (at: number, content: string): Beat => [at, 'message', { agent: MAIN, role: 'user', content }]
const call = (at: number, tool: string, args: string, agent = MAIN): Beat => [at, 'tool_call_start', { agent, tool, args }]
const end = (at: number, tool: string, agent = MAIN): Beat => [at, 'tool_call_end', { agent, tool }]
const edit = (at: number, filePath: string): Beat => [at, 'tool_call_start', { agent: MAIN, tool: 'Edit', args: filePath.split('/').at(-1), filePath }]
const spawn = (at: number, name: string): Beat => [at, 'agent_spawn', { name, parent: MAIN }]
const complete = (at: number, name: string): Beat => [at, 'agent_complete', { name }]
const idle = (at: number): Beat => [at, 'agent_idle', { name: MAIN }]
const ask = (at: number, tool: string, message: string): Beat => [at, 'permission_requested', { agent: MAIN, tool, message }]

const WEBHOOKS = '/work/storefront/src/payments/webhooks.ts'

export const DEMO_SESSIONS: DemoSession[] = [
  {
    id: 'demo-payments', title: 'Add Stripe and PayPal as payment providers', project: 'storefront', context: 412_000, every: 46,
    beats: [
      prompt(0, 'Go on'), spawn(1, 'research'), spawn(2, 'tests'), spawn(3, 'reviewer'),
      call(4, 'Grep', 'PaymentProvider', 'research'), end(7, 'Grep', 'research'), edit(9, WEBHOOKS), end(10, 'Edit'),
      call(12, 'Bash', 'pnpm test payments', 'tests'), end(24, 'Bash', 'tests'), complete(25, 'tests'),
      call(28, 'Read', 'docs/payments.md', 'reviewer'), end(31, 'Read', 'reviewer'), complete(34, 'research'), complete(38, 'reviewer'),
    ],
  },
  {
    id: 'demo-webhooks', title: 'Retry failed webhooks', project: 'storefront', model: 'claude-sonnet-5-6', context: 88_000, every: 30,
    beats: [prompt(0, 'Go on'), call(2, 'Read', 'webhooks.ts'), end(3, 'Read'), edit(6, WEBHOOKS), end(7, 'Edit'), call(10, 'Bash', 'pnpm test webhooks'), end(22, 'Bash')],
  },
  {
    id: 'demo-migration', title: 'Move the orders table to the new schema', project: 'storefront', context: 640_000, every: 60,
    beats: [
      prompt(0, 'Go on'), call(1, 'Bash', 'npx prisma migrate diff'), end(4, 'Bash'),
      ask(6, 'Bash', 'Bash: npx prisma migrate deploy'), end(44, 'Bash'), call(47, 'Bash', 'npx prisma migrate status'), end(52, 'Bash'),
    ],
  },
  {
    id: 'demo-ios', title: 'Fix the crash when the app resumes', project: 'mobile-app', context: 231_000, every: 52,
    beats: [prompt(0, 'Go on'), call(2, 'Bash', 'xcodebuild test'), end(16, 'Bash'), edit(18, '/work/mobile-app/Sources/Session.swift'), end(19, 'Edit'), idle(24)],
  },
  {
    id: 'demo-design', title: 'Which onboarding should we build?', project: 'mobile-app', context: 57_000,
    beats: [prompt(0, 'Draft three onboarding flows'), ask(1, 'AskUserQuestion', 'A question for you')],
  },
  {
    id: 'demo-infra', title: 'Upgrade the cluster to the new node pool', project: 'infra', model: 'claude-sonnet-5-6', context: 905_000, every: 38,
    beats: [prompt(0, 'Go on'), spawn(2, 'drain-check'), call(3, 'Bash', 'kubectl get nodes', 'drain-check'), end(9, 'Bash', 'drain-check'), call(12, 'Bash', 'terraform plan'), end(30, 'Bash'), complete(32, 'drain-check')],
  },
  {
    id: 'demo-notes', title: 'Summarize the week’s incidents', project: 'infra', model: 'claude-haiku-5-5', context: 34_000, quietFor: 420,
    beats: [prompt(0, 'Summarize the week’s incidents'), idle(1)],
  },
  {
    id: 'demo-blog', title: 'Proofread the launch post', project: 'website', context: 21_000, quietFor: 2900,
    beats: [prompt(0, 'Proofread the launch post'), idle(1)],
  },
]

/** The demo's events, as a relay would send them. Call `due` now and then for those that are due */
export function createSkyDemo(startedAt: number): { sessions: SessionInfo[]; due: (now: number) => AgentEvent[] } {
  const plays = DEMO_SESSIONS.map(session => ({ session, from: startedAt - (session.quietFor ?? 8) * 1000, loop: 0, next: 0 }))
  let isOpened = false
  return {
    sessions: DEMO_SESSIONS.map(({ id, title, project, quietFor = 0 }) => ({
      id, title, project, label: title, status: 'active', startTime: startedAt - 3_600_000, lastActivityTime: startedAt - quietFor * 1000,
    })),
    due(now) {
      const events: AgentEvent[] = []
      const send = (sessionId: string, at: number, type: string, payload: Record<string, unknown>) => events.push({ time: 0, sessionId, at, type, payload })
      if (!isOpened) {
        isOpened = true
        for (const { session: { id, model = 'claude-opus-5-6', context }, from } of plays) {
          send(id, from, 'agent_spawn', { name: MAIN, isMain: true, model })
          send(id, from, 'context_update', { agent: MAIN, tokens: context })
        }
      }
      for (const play of plays) {
        const { session } = play
        for (;;) {
          const beat = session.beats[play.next]
          if (!beat) {
            if (!session.every) break
            play.next = 0
            play.loop++
            continue
          }
          const at = play.from + (play.loop * (session.every ?? 0) + beat[0]) * 1000
          if (at > now) break
          send(session.id, at, beat[1], beat[2])
          play.next++
        }
      }
      return events
    },
  }
}
