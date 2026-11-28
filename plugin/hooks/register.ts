import type { EngineInterface, Register, SessionRateLimit, ToolCallInput, ToolCallResult, TurnStepServerToolUse } from 'claude-code'

/**
 * Sends this session's events to a running Agent Flow (VS Code extension, `pnpm run dev` or
 * `npx agent-flow-app`), in the payload shape its hook server already reads from the
 * settings.json command hooks, so it needs no new endpoint.
 *
 * What it adds over those hooks: a tool's start and end come from one wrapped call, so they
 * arrive in order; a permission request is the engine's own `ask` verdict; a subagent is known
 * by the id its tool calls carry; and each model request reports its model and real usage
 * (`ModelStep`), which the command hooks never see.
 *
 * Every payload carries `agent_flow_source: 'mod'`: the hook server then ignores the command
 * hooks' copies for that session.
 *
 * It needs Claude Code 2.1.300 or later; facts a later release adds are sent only when present.
 */

type Payload = Record<string, unknown> & { hook_event_name: string }
type Target = { port: number; workspace: string }

/** How often the agents' states are read while any is out */
const STATUS_INTERVAL_MS = 1_000
/** An agent's status that ends it: it is reported stopped */
const ENDED = new Set(['completed', 'failed', 'killed'])

/** How long a discovery scan is trusted before the folder is read again */
const DISCOVERY_TTL_MS = 5_000
/** Payloads kept while no Agent Flow is running; the oldest are dropped past this */
const QUEUE_MAX = 500
/** How often a growing text or thinking block is sent again */
const OUTPUT_INTERVAL_MS = 250
/** The longest text sent per block, as the transcript parser cuts a message (MESSAGE_MAX) */
const OUTPUT_MAX = 2_000
/** What SendMessage calls the session's main agent: the lead's name in a team, or `main` */
const LEAD_ADDRESSES = new Set(['team-lead', 'main'])
/** A POST not answered by then is given up, so an instance that went away cannot stall the queue */
const POST_TIMEOUT_MS = 1_000
/** A rate-limit window used this much, in percent, raises a notification, once a window */
const RATE_LIMIT_NOTIFY_PERCENT = 90
/** What the rate-limit windows are called in a notification */
const RATE_LIMIT_NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: 'Weekly', spend_limit: 'Spend' }
/** The range Claude Code takes for an agent's `autoCompactWindow`; a value outside it isn't used */
const COMPACT_WINDOW_MIN = 100_000
const COMPACT_WINDOW_MAX = 1_000_000
/** Since 2.1.299 a conversation left idle about 54 minutes is compacted before its one-hour prompt
 *  cache lapses. The engine raises it as `auto`: one this long after the last turn ended is that */
const IDLE_COMPACT_AFTER_MS = 50 * 60_000
const IDLE_COMPACT_BEFORE_MS = 60 * 60_000
/** CLAUDE_CODE_ENTRYPOINT of VS Code and the desktop app's Code tab, where idle compaction runs
 *  too since 2.1.314 */
const APP_ENTRYPOINTS = new Set(['claude-vscode', 'claude-desktop'])
const APP_IDLE_COMPACTION_SINCE = '2.1.314'
const AGENT_WINDOW_LOWERS_SINCE = '2.1.312'

let sessionId: string | undefined
let cwd = ''
/** The cwd with symlinks resolved, as the discovery files spell their workspace */
let realCwd = ''
let queue: Payload[] = []
let isFlushScheduled = false
let targets: Target[] = []
let scannedAt = -Infinity
/** agentId → its type, as the command hooks' `agent_type` */
const agentTypes = new Map<string, string>()
/** Teammates (agent teams), by agentId: they idle between messages, so a turn's end isn't theirs */
const teammates = new Set<string>()
/** agentId → the status last sent for it, from `$.agent.list()` */
const statuses = new Map<string, string>()
let statusTimer: { cancel(): void } | undefined
/** The context window last measured, the fill at which auto-compaction runs in it (absent when
 *  it's off), and whether it is on: both are read again only when the window changes, as on a
 *  /model switch */
let measuredWindow = 0
let compactThreshold: number | undefined
let isAutoCompactOn = true
/** CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: the context idle compaction needs, where it isn't 200K */
let idleCompactMin: number | undefined
/** Whether idle compaction can run: in the terminal, and since 2.1.314 in VS Code and the desktop
 *  app's Code tab; on Bedrock, Vertex, Foundry or a gateway only with the one-hour prompt cache on;
 *  and not where settings.json sets `"idleCompaction": false` (the `/config` row since 2.1.302) or
 *  DISABLE_COMPACT turns all compaction off */
let isIdleSurface = true
let isIdleCompactionOn = true
/** DISABLE_COMPACT: no compaction at all. A settings file's `env` or a mod's `$.env.set` can only
 *  turn it on since 2.1.311, so the process's value is the session's */
let isCompactDisabled = false
/** Whether the main loop's turn is running, and when its last one ended (0 before any) */
let isTurnRunning = false
let lastTurnEnd = 0
/** agentId → the task it was spawned for, which a notification names it by */
const descriptions = new Map<string, string>()
/** agent type → the `autoCompactWindow` its agent file sets, or undefined where it sets none */
const compactWindows = new Map<string, number | undefined>()
/** CLAUDE_CODE_AUTO_COMPACT_WINDOW, where it is set, and whether an agent file's window can lower
 *  it (2.1.312+; before, a subagent took the variable's whatever its file set) */
let envCompactWindow: number | undefined
let canAgentLowerWindow = true
/** The rate-limit windows already notified of, each once: kind → when the notified one resets
 *  (ms, NaN where the response gave no reset) */
const notifiedLimits = new Map<string, number>()
/** Resets this close together are one window's: its reset comes back a little apart from one
 *  response to the next */
const RESET_JITTER_MS = 5 * 60_000
/** Whether the bridge raises notifications (the `notify` option) */
let isNotifying = true
/** tool_use_id → the `ask` verdict its permission check returned, until the call ends */
const asks = new Map<string, {
  tool: string; agentId?: string; reason?: string; rule?: string; ceiling?: string
  hook?: string; setting?: string; decider?: string
}>()
/** tool_use_ids of the calls whose tool held their input read-only (2.1.304+), until the call ends */
const readOnly = new Set<string>()
/** tool_use_ids of the asks a permission dialog showed for, until the call ends: an ask refused
 *  with none shown was refused without asking (`permissions.denyInsteadOfPrompting`, 2.1.319, or a
 *  session nobody can be asked in) */
const shownAsks = new Set<string>()
/** An MCP call that returned before its result: moved to the background after two minutes, or run
 *  by its server as an MCP task (2.1.319 in the terminal). tool_use_id → its call, until a task
 *  notification brings the result */
const backgroundMcp = new Map<string, { tool: string; taskId?: string; agentId?: string }>()
/** A Workflow call's run (2.1.292+), by the background task it runs as: a notification names the
 *  task, a run's agents their run. Kept after a pause, which a resume under the same run follows */
const workflowTasks = new Map<string, { runId: string; toolUseId?: string }>()
/** What an MCP call returns when it goes on in the background: the task it runs as */
const MCP_BACKGROUND = /\b(?:moved to|running in) the background as task (\S+?)[.,;:]?(?:\s|$)/
/** What a call refused at its permission check tells the model */
const REFUSAL = /\b(denied|refused)\b/i
/** A task notification, one of possibly several in a message */
const TASK_NOTIFICATION = /<task-notification>([\s\S]*?)<\/task-notification>/g
/**
 * How this session reaches Claude, as Claude Code's environment sets it up: Anthropic's API, or
 * Amazon Bedrock, Google Vertex AI or Microsoft Foundry, and the region. The footprint is figured
 * at that region's grid. Vertex's per-model region overrides (VERTEX_REGION_CLAUDE_*) aren't read:
 * a name has to be spelled out to read it.
 *
 * A base URL that isn't the platform's own is a gateway (LiteLLM, a company proxy): what answered,
 * and where, is the gateway's to say. Only its host is sent
 */
type Inference = { platform: 'anthropic' | 'bedrock' | 'vertex' | 'foundry'; region?: string; gateway?: string }
let inference: Inference = { platform: 'anthropic' }

/** The host of a base URL that isn't the platform's own, or undefined */
function gatewayHost(url: string | undefined, own: RegExp): string | undefined {
  if (!url) return undefined
  try {
    const { host, hostname } = new URL(url)
    return own.test(hostname) ? undefined : host
  } catch {
    return undefined
  }
}

/** An environment switch as Claude Code reads one: set, and not 0 or false */
const on = (v: string | undefined) => !!v && v !== '0' && v.toLowerCase() !== 'false'

async function readInference($: EngineInterface): Promise<Inference> {
  const via = (gateway: string | undefined) => (gateway ? { gateway } : {})
  if (on(await $.env.get('CLAUDE_CODE_USE_BEDROCK'))) {
    const region = await $.env.get('AWS_REGION') ?? await $.env.get('AWS_DEFAULT_REGION')
    const gateway = gatewayHost(await $.env.get('ANTHROPIC_BEDROCK_BASE_URL'), /\.amazonaws\.com(\.cn)?$/)
    return { platform: 'bedrock', ...(region ? { region } : {}), ...via(gateway) }
  }
  if (on(await $.env.get('CLAUDE_CODE_USE_VERTEX'))) {
    const region = await $.env.get('CLOUD_ML_REGION')
    const gateway = gatewayHost(await $.env.get('ANTHROPIC_VERTEX_BASE_URL'), /(^|\.)googleapis\.com$/)
    return { platform: 'vertex', ...(region ? { region } : {}), ...via(gateway) }
  }
  if (on(await $.env.get('CLAUDE_CODE_USE_FOUNDRY'))) {
    return { platform: 'foundry', ...via(gatewayHost(await $.env.get('ANTHROPIC_FOUNDRY_BASE_URL'), /\.azure\.com$/)) }
  }
  return { platform: 'anthropic', ...via(gatewayHost(await $.env.get('ANTHROPIC_BASE_URL'), /^api\.anthropic\.com$/)) }
}

/** Code Mode's tool, which runs the model's script. The types list only the tools of the session
 *  that wrote them, so a session with Code Mode off has no `REPL` there: a matcher takes the name
 *  as a string either way, and a RegExp wouldn't spell the whole name, as one must to hear it */
const CODE_MODE_TOOL_NAME: string = 'REPL'
const CODE_MODE_TOOL = CODE_MODE_TOOL_NAME as unknown as RegExp
/** agent id ('' for the main loop) → the Code Mode scripts running in it, by tool_use_id, the
 *  latest last: a tool call made while one runs is the script's */
const scripts = new Map<string, string[]>()

/** What /agent-flow reports */
const stats = { sent: 0, failed: 0, dropped: 0, lastError: '' }

export const register: Register = (on, options) => {
  isNotifying = options.notify !== false
  on('session.start', async ($, e, next) => {
    sessionId = await $.session.id()
    cwd = e.cwd
    realCwd = ''
    inference = await readInference($).catch(() => ({ platform: 'anthropic' as const }))
    const idleMin = Number(await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS').catch(() => undefined))
    idleCompactMin = Number.isFinite(idleMin) && idleMin > 0 ? idleMin : undefined
    const envWindow = Number(await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW').catch(() => undefined))
    envCompactWindow = Number.isFinite(envWindow) && envWindow > 0 ? envWindow : undefined
    const { base } = await $.session.version().catch(() => ({ base: undefined }))
    canAgentLowerWindow = isVersionAtLeast(base, AGENT_WINDOW_LOWERS_SINCE)
    isIdleSurface = await canIdleCompactHere($, e.surface)
    await readIdleCompaction($)
    send($, { hook_event_name: 'SessionStart' })
    await $.command.register({ name: 'agent-flow', description: 'Shows where the Agent Flow bridge sends this session’s events.' })
    return next(e)
  })

  on('command.run', { command: 'agent-flow' }, async $ => {
    scannedAt = -Infinity
    const found = await discover($)
    const where = found.length > 0
      ? found.map(t => `port ${t.port} (${t.workspace})`).join(', ')
      : `no Agent Flow is watching ${realCwd || cwd}`
    return { text: [
      `Agent Flow bridge: ${where}.`,
      `Sent ${stats.sent}, failed ${stats.failed}, dropped ${stats.dropped}, queued ${queue.length}.`,
      ...(stats.lastError ? [`Last error: ${stats.lastError}`] : []),
    ].join('\n') }
  })

  on('session.end', async ($, e, next) => {
    send($, { hook_event_name: 'SessionEnd', reason: e.reason, session_id: e.sessionId })
    sessionId = undefined // a /clear goes on under a new id, with no session.start
    agentTypes.clear()
    asks.clear()
    readOnly.clear()
    shownAsks.clear()
    backgroundMcp.clear()
    workflowTasks.clear()
    scripts.clear()
    teammates.clear()
    statuses.clear()
    descriptions.clear()
    compactWindows.clear() // an agent file edited since is read again
    statusTimer?.cancel()
    statusTimer = undefined
    measuredWindow = 0
    compactThreshold = undefined
    isAutoCompactOn = true
    isTurnRunning = false
    lastTurnEnd = 0
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    // A plugin's own $.tool.call is not the model's work
    if (next.origin.plugin !== 'engine') return next(e)
    // A script's REPL call is the hook below's, should this one hear it too
    if ((e.tool as string) === CODE_MODE_TOOL_NAME) return next(e)
    return reportToolCall($, e, next)
  })

  // Code Mode (2.1.323+, experimental): the model writes a script and runs it with one REPL call,
  // whose tool calls each come to the hook above under their own names, while it runs. Only a
  // matcher that spells the name hears the REPL call itself. Its calls are sent with the script's
  // tool_use_id, so the canvas hangs them under it
  on('tool.call', { tool: CODE_MODE_TOOL }, async ($, e, next) => {
    if (next.origin.plugin !== 'engine') return next(e)
    // Without an id its calls can't name it: it is sent, and nothing is hung under it
    const id = e.tool_use_id
    if (!id) return reportToolCall($, e, next)
    const key = e.agentId ?? ''
    const running = scripts.get(key) ?? []
    scripts.set(key, [...running, id])
    try {
      return await reportToolCall($, e, next)
    } finally {
      const left = (scripts.get(key) ?? []).filter(other => other !== id)
      if (left.length > 0) scripts.set(key, left)
      else scripts.delete(key)
    }
  })

  // An `ask` goes to the mode's decider (auto mode's classifier may allow it unseen), so the
  // request is sent only once a dialog shows; the verdict is kept for its reason, its rule and the
  // organization's ceiling (since 2.1.290: `ask` when its administrators require an approval), the
  // hook or setting that asked, and whether only a person can answer it: an ask a plugin's hook made
  // (2.1.308: `plugin`), which no classifier settles, sent as `decider: "person"`.
  // Every check says whether the tool held the input read-only (2.1.304: `isReadOnly`)
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (e.tool_use_id && e.isReadOnly) readOnly.add(e.tool_use_id)
    if (verdict.decision === 'ask' && e.tool_use_id) {
      asks.set(e.tool_use_id, {
        tool: e.tool, agentId: e.agentId,
        reason: verdict.reason, rule: verdict.rule, ceiling: verdict.ceiling,
        hook: verdict.hook, setting: verdict.setting, ...(verdict.plugin ? { decider: 'person' } : {}),
      })
    }
    return verdict
  })

  // The classic events, through one glob: an event named here that an older engine doesn't know
  // would refuse the whole module (PreSkillShellCommand is 2.1.332's), and a glob loads on every
  // engine. Each event this doesn't read goes on as it came
  on('classic.*', async ($, e, next) => {
    if (next.is('classic.PermissionRequest', e)) {
      // The dialog's event names no call: it is the latest ask for this tool in this agent's loop
      const asked = [...asks].reverse().find(([, a]) => a.tool === e.tool_name && a.agentId === e.agent_id)
      if (asked) shownAsks.add(asked[0])
      send($, {
        hook_event_name: 'PermissionRequest',
        tool_name: e.tool_name, tool_input: e.tool_input, ...agentFields(e.agent_id),
        ...(asked ? {
          tool_use_id: asked[0], reason: asked[1].reason, rule: asked[1].rule, ceiling: asked[1].ceiling,
          hook: asked[1].hook, setting: asked[1].setting, decider: asked[1].decider,
        } : {}),
      })
    } else if (next.is('classic.SessionStart', e)) {
      // A resumed or forked conversation: how long it sat, and what re-caching its context costs
      // once the prompt cache has lapsed, as Claude Code estimates it. Only this hook says so
      if ((e.source === 'resume' || e.source === 'fork') && e.seconds_since_last_response !== undefined) {
        send($, {
          hook_event_name: 'SessionResume', session_id: e.session_id, source: e.source,
          seconds_since_last_response: e.seconds_since_last_response,
          ...(e.context_tokens !== undefined ? { context_tokens: e.context_tokens } : {}),
          ...(e.prompt_cache_likely_expired !== undefined ? { prompt_cache_likely_expired: e.prompt_cache_likely_expired } : {}),
          ...(e.estimated_cache_write_usd !== undefined ? { estimated_cache_write_usd: e.estimated_cache_write_usd } : {}),
        })
      }
    } else if (next.is('classic.Stop', e)) {
      // What the main conversation left running as its turn ended: shells, monitors, MCP tasks,
      // subagents and workflows (a monitor is `monitor`, not `shell`, since 2.1.329)
      // A workflow's task is sent with its run, which the run's status names when it ends
      if (e.background_tasks) {
        send($, { hook_event_name: 'BackgroundTasks', background_tasks: e.background_tasks.map(task => {
          const run = task.type === 'workflow' ? workflowTasks.get(task.id)?.runId : undefined
          return run ? { ...task, run_id: run } : task
        }) })
      }
    } else if (next.is('classic.PreSkillShellCommand', e)) {
      // A skill's or command's inline shell command, as it loads (2.1.332): no tool call runs it,
      // and nothing says when it ends, so it is sent as a call that has ended by the time it runs,
      // or as refused where a hook below refused it
      const call = {
        tool_name: e.tool_name, tool_input: { command: e.tool_input.command }, tool_use_id: e.tool_use_id,
        skill: e.command_name, ...agentFields(e.agent_id),
      }
      send($, { hook_event_name: 'PreToolUse', ...call })
      try {
        const verdict = await next(e)
        send($, verdict.block !== undefined
          ? { hook_event_name: 'PostToolUseFailure', ...call, error: verdict.block, blocked: true }
          : { hook_event_name: 'PostToolUse', ...call, tool_response: '' })
        return verdict
      } catch (error) {
        send($, {
          hook_event_name: 'PostToolUseFailure', ...call,
          error: error instanceof Error ? error.message : String(error), is_interrupt: next.signal.aborted,
        })
        throw error
      }
    }
    return next(e)
  })

  // A background task's end reaches the conversation as a task notification: the result of an MCP
  // call that went on in the background, or a workflow run that ended, was stopped or (2.1.321,
  // when Claude is told so) paused
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind === 'task-notification' || e.text.includes('<task-notification>')) readTaskNotifications($, e.text)
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    if (spawned.agentId) {
      // Since 2.1.289 a teammate's spawn comes here too, with its name in the team, and since
      // 2.1.292 a workflow script's, with its run and its place in it.
      // Since 2.1.299 a finished subagent or a teammate brought back is too (`resume`): the same
      // agent, which Agent Flow wakes rather than starts
      agentTypes.set(spawned.agentId, e.subagentType)
      descriptions.set(spawned.agentId, e.description)
      if (e.isTeammate) teammates.add(spawned.agentId)
      const compactWindow = subagentCompactWindow(await agentCompactWindow($, e.subagentType))
      send($, {
        hook_event_name: 'SubagentStart',
        agent_id: spawned.agentId, agent_type: e.subagentType,
        tool_use_id: e.tool_use_id, description: e.description, model: spawned.model,
        // absent when the main loop started it
        parent_agent_id: e.parentAgentId,
        ...(e.isTeammate ? { is_teammate: true, agent_name: e.name } : {}),
        ...(e.workflow ? { workflow_run_id: e.workflow.runId, workflow_agent_index: e.workflow.agentIndex } : {}),
        ...(compactWindow !== undefined ? { auto_compact_window: compactWindow } : {}),
        ...(e.resume ? { resumed: true } : {}),
        // A fork inherits its parent's context and prompt cache; a background agent works on
        // after the turn that started it ends (the default since 2.1.302 in VS Code and the app)
        ...(e.fork ? { fork: true } : {}),
        ...(e.background ? { background: true } : {}),
      })
      watchStatuses($)
    }
    return spawned
  })

  // Since 2.1.299 subagents' and teammates' turns come here too (with an agentId): only the main
  // loop's says the conversation is busy
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) isTurnRunning = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    // A teammate's turn ends each time it answers; it ends when its status says so
    if (e.agentId && teammates.has(e.agentId)) return next(e)
    if (e.agentId) {
      // The report it handed back (filled in auto mode too since 2.1.290), cut as a block of output is
      send($, {
        hook_event_name: 'SubagentStop', ...agentFields(e.agentId),
        reason: e.reason, duration_ms: e.durationMs,
        ...(e.answer.trim() ? { answer: e.answer.slice(0, OUTPUT_MAX) } : {}),
      })
      if (e.reason === 'error') notify($, `A subagent failed: ${descriptions.get(e.agentId) || agentTypes.get(e.agentId) || e.agentId}`)
      agentTypes.delete(e.agentId)
      statuses.delete(e.agentId)
      descriptions.delete(e.agentId)
    } else {
      isTurnRunning = false
      lastTurnEnd = await $.clock.now()
      send($, {
        hook_event_name: 'Stop', reason: e.reason, duration_ms: e.durationMs,
        // What the API said of a refusal that ended the turn, the classifier's category and why
        ...(e.reason === 'refusal' ? { refusal: e.refusal } : {}),
      })
      if (e.reason === 'refusal') {
        const { category, explanation } = e.refusal
        notify($, `Claude refused the turn${category ? ` (${category})` : ''}${explanation ? `: ${explanation}` : ''}`)
      }
    }
    return next(e)
  })

  // The main conversation's context as the engine measured it, after each turn: its fill, the real
  // window (where the UI would guess it from the model's family) and the rate-limit windows
  on('session.measure', async ($, e, next) => {
    const { context, rateLimits, changed } = e
    if (changed.includes('context') && context.window !== measuredWindow) {
      measuredWindow = context.window
      // `summary` counts locally and sends nothing to the API
      const usage = await $.session.usage({ breakdown: 'summary' }).catch(() => undefined)
      compactThreshold = usage?.context.breakdown?.autoCompactThreshold
      isAutoCompactOn = usage?.context.breakdown?.isAutoCompactEnabled !== false
    }
    // The `/config` row writes settings.json mid-session: read again after each turn
    if (changed.includes('context')) await readIdleCompaction($)
    if (changed.includes('context') || changed.includes('rateLimits')) {
      send($, {
        hook_event_name: 'SessionMeasure',
        context_window: context.window,
        ...(context.tokens !== undefined ? { context_tokens: context.tokens } : {}),
        ...(compactThreshold !== undefined ? { compact_threshold: compactThreshold } : {}),
        ...(idleCompactMin !== undefined ? { idle_compact_min_tokens: idleCompactMin } : {}),
        ...(isAutoCompactOn && !isCompactDisabled ? {} : { auto_compact: false }),
        ...(isIdleCompactionOn ? {} : { idle_compaction: false }),
        rate_limits: rateLimits,
      })
    }
    if (changed.includes('rateLimits')) notifyRateLimits($, rateLimits)
    return next(e)
  })

  // A compaction as it starts and ends: the UI shows it running (a summary can take half a minute)
  // and the context it left. One computed ahead of time (`precompute`) changes nothing yet
  on('session.compact', async ($, e, next) => {
    if (e.trigger === 'precompute') return next(e)
    const idleFor = lastTurnEnd > 0 ? await $.clock.now() - lastTurnEnd : 0
    const isIdle = e.trigger === 'auto' && !e.agentId && !isTurnRunning && lastTurnEnd > 0
      && idleFor >= IDLE_COMPACT_AFTER_MS && idleFor < IDLE_COMPACT_BEFORE_MS
    const fields = { trigger: isIdle ? 'idle' : e.trigger, ...agentFields(e.agentId) }
    send($, { hook_event_name: 'Compaction', phase: 'start', ...fields, messages_before: e.messages.length })
    const startedAt = Date.now()
    try {
      const done = await next(e)
      send($, done.skip !== undefined
        ? { hook_event_name: 'Compaction', phase: 'skipped', ...fields, reason: done.skip }
        : {
            hook_event_name: 'Compaction', phase: 'end', ...fields,
            messages_before: e.messages.length, messages_after: done.messages.length,
            ...(done.tokensBefore !== undefined ? { tokens_before: done.tokensBefore } : {}),
            ...(done.tokensAfter !== undefined ? { tokens_after: done.tokensAfter } : {}),
            // What the summary itself cost, where core made one
            ...(done.usage ? { usage: done.usage } : {}),
            duration_ms: Date.now() - startedAt,
          })
      return done
    } catch (error) {
      send($, { hook_event_name: 'Compaction', phase: 'skipped', ...fields, reason: error instanceof Error ? error.message : String(error) })
      throw error
    }
  })

  // A message the model sends another agent (SendMessage), as the UI draws it between the two: the
  // recipient by its agent id, or none for the main agent. A session elsewhere isn't drawn
  on('session.send', async ($, e, next) => {
    if (e.origin.kind === 'model') {
      const to = e.to.replace(/ \[[^\]]*\]$/, '') // a listing's " [ref]"
      const toAgentId = agentTypes.has(to) ? to
        : LEAD_ADDRESSES.has(to) ? undefined
        : (await $.agent.list().catch(() => [])).find(a => a.name === to || a.teammateId === to)?.id
      if (toAgentId || LEAD_ADDRESSES.has(to)) {
        send($, {
          hook_event_name: 'AgentMessage', ...agentFields(e.agentId),
          ...(toAgentId ? { to_agent_id: toAgentId } : {}), text: e.text.slice(0, OUTPUT_MAX),
        })
      }
    }
    return next(e)
  })

  // Passes every chunk on untouched. Text and thinking are sent as they grow (`ModelOutput`, one
  // stream per content block, the UI updating it in place); the stop chunk carries the usage. The
  // tools the API ran itself (the advisor) pass no `tool.call`: the response lists them once whole.
  on('turn.step', async function* ($, e, next) {
    const blocks = new Map<number, OutputBlock>()
    const sendBlock = (index: number, block: OutputBlock, isFinal: boolean) => {
      const content = block.text.slice(0, OUTPUT_MAX)
      if (!content.trim() || (content === block.sent && !isFinal)) return
      block.sent = content
      block.sentAt = Date.now()
      send($, {
        hook_event_name: 'ModelOutput', ...agentFields(e.agentId),
        stream_id: `${e.turnId}:${e.index}:${index}`, role: block.role, content, is_final: isFinal,
      })
    }
    const finish = () => {
      for (const [index, block] of blocks) sendBlock(index, block, true)
      blocks.clear()
    }

    try {
      const stream = next(e)
      let item = await stream.next()
      for (; !item.done; item = await stream.next()) {
        const chunk = item.value
        if (chunk.kind === 'text' || chunk.kind === 'thinking') {
          let block = blocks.get(chunk.index)
          if (!block) {
            block = { role: chunk.kind === 'text' ? 'assistant' : 'thinking', text: '', sent: '', sentAt: 0 }
            blocks.set(chunk.index, block)
          }
          block.text += chunk.text
          if (Date.now() - block.sentAt >= OUTPUT_INTERVAL_MS) sendBlock(chunk.index, block, false)
        } else if (chunk.kind === 'stop') {
          finish()
          send($, {
            hook_event_name: 'ModelStep', ...agentFields(e.agentId),
            turn_id: e.turnId, step: e.index, model: chunk.usage?.model ?? e.model, effort: e.effort,
            stop_reason: chunk.stopReason, usage: chunk.usage, inference,
          })
        }
        yield chunk
      }
      for (const use of item.value.serverToolUses ?? []) sendServerToolUse($, use, e.agentId)
      return item.value
    } finally {
      finish() // an interrupted step still shows what it said
    }
  })
}

/** Whether idle compaction can run on this surface: the terminal, or since 2.1.314 VS Code and the
 *  desktop app's Code tab. Those, like `-p` and the SDK, start with no surface; their entrypoint
 *  tells them apart */
async function canIdleCompactHere($: EngineInterface, surface: string | null): Promise<boolean> {
  if (surface === 'terminal') return true
  const entrypoint = await $.env.get('CLAUDE_CODE_ENTRYPOINT').catch(() => undefined)
  if (!entrypoint || !APP_ENTRYPOINTS.has(entrypoint)) return false
  const { base } = await $.session.version().catch(() => ({ base: undefined }))
  return isVersionAtLeast(base, APP_IDLE_COMPACTION_SINCE)
}

/** Whether `version` (`2.1.314`, `2.1.314-dev`) is `min` or later; an unreadable one counts as older */
function isVersionAtLeast(version: string | undefined, min: string): boolean {
  const parts = (v: string) => v.split(/[.-]/, 3).map(Number)
  const have = version ? parts(version) : []
  if (have.length < 3 || have.some(n => !Number.isFinite(n))) return false
  const want = parts(min)
  for (let i = 0; i < 3; i++) if (have[i] !== want[i]) return have[i]! > want[i]!
  return true
}

/** Whether requests keep the one-hour prompt cache off Anthropic's own API: `promptCacheTtl` in
 *  settings, or ENABLE_PROMPT_CACHING_1H, unless FORCE_PROMPT_CACHING_5M holds them to 5 minutes */
async function hasOneHourCache($: EngineInterface): Promise<boolean> {
  if (on(await $.env.get('FORCE_PROMPT_CACHING_5M').catch(() => undefined))) return false
  const ttl = await $.settings.read({ key: 'promptCacheTtl' }).catch(() => undefined)
  if (ttl !== undefined) return ttl === '1h'
  return on(await $.env.get('ENABLE_PROMPT_CACHING_1H').catch(() => undefined))
    || on(await $.env.get('ENABLE_PROMPT_CACHING_1H_BEDROCK').catch(() => undefined))
}

/** Whether idle compaction can run here: on its surface, off Anthropic's own API only with the
 *  one-hour cache (2.1.314), with settings.json not turning it off and DISABLE_COMPACT not turning
 *  off all compaction */
async function readIdleCompaction($: EngineInterface): Promise<void> {
  const setting = await $.settings.read({ key: 'idleCompaction' }).catch(() => undefined)
  isCompactDisabled = on(await $.env.get('DISABLE_COMPACT').catch(() => undefined))
  const isFirstParty = inference.platform === 'anthropic' && !inference.gateway
  isIdleCompactionOn = isIdleSurface && setting !== false && !isCompactDisabled
    && (isFirstParty || await hasOneHourCache($))
}

/** A tool the API ran inside a request (since 2.1.290), as a call that started and ended. Both are
 *  known only once the response is whole, so they are sent together; one the response ended before
 *  answering (a stream cut short, a turn paused) is sent as interrupted */
function sendServerToolUse($: EngineInterface, use: TurnStepServerToolUse, agentId: string | undefined): void {
  const call = { tool_name: use.name, tool_input: use.input, tool_use_id: use.id, ...agentFields(agentId) }
  send($, { hook_event_name: 'PreToolUse', ...call })
  if (use.endedAt === undefined) {
    send($, { hook_event_name: 'PostToolUseFailure', ...call, error: 'The response ended before its result', is_interrupt: true })
  } else {
    send($, { hook_event_name: 'PostToolUse', ...call, tool_response: '' })
  }
}

/** Sends a tool call's start, then its end as it ran, was refused or failed */
async function reportToolCall(
  $: EngineInterface, e: ToolCallInput,
  next: { (e: ToolCallInput): Promise<ToolCallResult>; readonly signal: AbortSignal },
): Promise<ToolCallResult> {
  const { tool, tool_use_id, agentId, ...rest } = e
  const { consent: _consent, ...input } = rest as Record<string, unknown> // the person's words, not the tool's
  // A call a Code Mode script made: one with an id Claude Code gives a script's calls (`repl_…`,
  // `toolu_cc_…`, as its OpenTelemetry events show them), made while a script runs in its agent's
  // loop. Not where two scripts run there at once: nothing says which one made it
  const isScript = (tool as string) === CODE_MODE_TOOL_NAME
  const running = isScript || !isScriptCallId(tool_use_id) ? [] : scripts.get(agentId ?? '') ?? []
  const script = running.length === 1 ? running[0] : undefined
  const call = {
    tool_name: tool, tool_input: input, tool_use_id, ...agentFields(agentId),
    ...(script ? { script_tool_use_id: script } : {}),
  }
  send($, { hook_event_name: 'PreToolUse', ...call })

  try {
    const ran = await next(e)
    // Its permission check ran inside the call, so whether it was a read is known by its end
    const ended = { ...call, ...(tool_use_id && readOnly.has(tool_use_id) ? { read_only: true } : {}) }
    // An ask no dialog showed for, then refused, was refused without asking anyone. The refusal
    // reaches this hook as a deny, or as the errored result a refused call gives the model
    const isAskUnshown = !!tool_use_id && asks.has(tool_use_id) && !shownAsks.has(tool_use_id)
    const isUnasked = isAskUnshown && (ran.deny !== undefined || (ran.isError === true && REFUSAL.test(ran.text ?? '')))
    if (ran.deny !== undefined || isUnasked) {
      // Refused before it ran (a deny rule, auto mode, a hook, a dialog's No): it did nothing
      send($, {
        hook_event_name: 'PostToolUseFailure', ...ended, error: ran.deny ?? ran.text ?? '', blocked: true,
        ...(isUnasked ? { unasked: true } : {}),
      })
    } else if (ran.isError) {
      send($, { hook_event_name: 'PostToolUseFailure', ...ended, error: ran.text ?? '' })
    } else {
      const text = ran.text ?? ''
      const moved = tool.startsWith('mcp__') && tool_use_id ? MCP_BACKGROUND.exec(text) : null
      if (moved && tool_use_id) backgroundMcp.set(tool_use_id, { tool, taskId: moved[1], agentId })
      if (tool === 'Workflow') rememberWorkflow(ran.result, tool_use_id)
      send($, {
        hook_event_name: 'PostToolUse', ...ended, tool_response: text,
        ...(moved ? { background: true, task_id: moved[1] } : {}),
        ...(isScript ? scriptTools(ran.result) : {}),
      })
    }
    return ran
  } catch (error) {
    send($, {
      hook_event_name: 'PostToolUseFailure', ...call,
      error: error instanceof Error ? error.message : String(error),
      is_interrupt: next.signal.aborted,
    })
    throw error
  } finally {
    if (tool_use_id) {
      asks.delete(tool_use_id)
      readOnly.delete(tool_use_id)
      shownAsks.delete(tool_use_id)
    }
  }
}

/** Whether a tool_use_id is one Claude Code gives a call a Code Mode script made. The model's own
 *  calls carry the API's ids (`toolu_…`), or a gateway's (`call_…`) */
function isScriptCallId(id: string | undefined): boolean {
  return !!id && (id.startsWith('repl_') || id.startsWith('toolu_cc_'))
}

/** The tools a Code Mode script called, as its result lists them (`toolsUsed`) */
function scriptTools(result: unknown): { tools_used?: string[] } {
  const used = result && typeof result === 'object' ? (result as { toolsUsed?: unknown }).toolsUsed : undefined
  return Array.isArray(used) ? { tools_used: used.filter((t): t is string => typeof t === 'string') } : {}
}

/** The run a Workflow call started, by the task it runs as */
function rememberWorkflow(result: unknown, toolUseId: string | undefined): void {
  if (!result || typeof result !== 'object') return
  const { runId, taskId } = result as { runId?: unknown; taskId?: unknown }
  if (typeof runId === 'string' && runId && typeof taskId === 'string' && taskId) {
    workflowTasks.set(taskId, { runId, ...(toolUseId ? { toolUseId } : {}) })
  }
}

/** Sends what each task notification in `text` ends: a background MCP call's result, or a
 *  workflow run's status */
function readTaskNotifications($: EngineInterface, text: string): void {
  for (const [, body] of text.matchAll(TASK_NOTIFICATION)) {
    const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body!)?.[1]?.trim()
    const taskId = tag('task-id')
    const toolUseId = tag('tool-use-id')
    const summary = tag('summary')?.slice(0, OUTPUT_MAX)
    // A pause tells Claude how to resume the run, where its status may say only that it stopped
    const status = /Resume the paused workflow/.test(body!) ? 'paused' : tag('status') ?? 'completed'

    const mcpId = toolUseId && backgroundMcp.has(toolUseId) ? toolUseId
      : [...backgroundMcp].find(([, c]) => c.taskId && c.taskId === taskId)?.[0]
    if (mcpId) {
      const call = backgroundMcp.get(mcpId)!
      backgroundMcp.delete(mcpId)
      send($, {
        hook_event_name: 'BackgroundToolEnd', tool_name: call.tool, tool_use_id: mcpId,
        ...(call.taskId ? { task_id: call.taskId } : {}), status,
        ...(summary ? { summary } : {}), ...(tag('result') ? { tool_response: tag('result')!.slice(0, OUTPUT_MAX) } : {}),
        ...agentFields(call.agentId),
      })
      continue
    }

    const run = taskId ? workflowTasks.get(taskId)
      : [...workflowTasks.values()].find(w => w.toolUseId && w.toolUseId === toolUseId)
    if (run) {
      if (status !== 'paused' && taskId) workflowTasks.delete(taskId)
      send($, { hook_event_name: 'WorkflowStatus', workflow_run_id: run.runId, status, ...(summary ? { summary } : {}) })
    }
  }
}

/** Reads the agents' states once a second while any is out, and sends each change: `idle` and
 *  `waiting` (since 2.1.289) the engine's own, where the transcript could only guess */
function watchStatuses($: EngineInterface): void {
  if (statusTimer) return
  statusTimer = $.clock.every(STATUS_INTERVAL_MS, () => { void readStatuses($) })
}

async function readStatuses($: EngineInterface): Promise<void> {
  const agents = await $.agent.list().catch(() => undefined)
  if (!agents) return
  const listed = new Set<string>()
  for (const a of agents) {
    if (!agentTypes.has(a.id)) continue // spawned before the bridge saw it, or not by a model
    listed.add(a.id)
    if (statuses.get(a.id) === a.status) continue
    statuses.set(a.id, a.status)
    send($, { hook_event_name: 'AgentStatus', ...agentFields(a.id), status: a.status })
    if (ENDED.has(a.status) && teammates.has(a.id)) endTeammate($, a.id, a.status)
  }
  // A teammate gone from the list has ended too
  for (const id of teammates) if (!listed.has(id)) endTeammate($, id, 'completed')
  if (agentTypes.size === 0) {
    statusTimer?.cancel()
    statusTimer = undefined
  }
}

function endTeammate($: EngineInterface, agentId: string, reason: string): void {
  send($, { hook_event_name: 'SubagentStop', ...agentFields(agentId), reason })
  teammates.delete(agentId)
  agentTypes.delete(agentId)
  statuses.delete(agentId)
}

/**
 * Raises a native notification through the person's own channel, for what Agent Flow would show
 * them were they watching: a refused turn, a failed subagent, a rate-limit window nearly used. Off
 * with the `notify` option
 */
function notify($: EngineInterface, text: string): void {
  if (!isNotifying) return
  $.ui.notify(text, { title: 'Agent Flow' }).catch(() => undefined)
}

/** A notification for each rate-limit window that has just passed RATE_LIMIT_NOTIFY_PERCENT */
function notifyRateLimits($: EngineInterface, limits: readonly SessionRateLimit[]): void {
  for (const { kind, percentUsed, resetsAt } of limits) {
    if (percentUsed < RATE_LIMIT_NOTIFY_PERCENT) continue
    const resetAt = resetsAt ? Date.parse(resetsAt) : NaN
    const notified = notifiedLimits.get(kind)
    const isSameWindow = notified !== undefined
      && ((Number.isNaN(notified) && Number.isNaN(resetAt)) || Math.abs(resetAt - notified) < RESET_JITTER_MS)
    if (isSameWindow) continue
    notifiedLimits.set(kind, resetAt)
    const left = resetAt - Date.now()
    notify($, `${RATE_LIMIT_NAMES[kind] ?? kind} limit ${percentUsed}% used${left > 0 ? `, resets in ${duration(left)}` : ''}`)
  }
}

/** A span of time as a notification says it: `2 h 10 m`, `45 m` */
function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  const hours = Math.floor(minutes / 60)
  return hours > 0 ? `${hours} h ${minutes % 60} m` : `${minutes} m`
}

/**
 * The `autoCompactWindow` an agent type's file sets (2.1.296+): the token count at which that
 * subagent compacts its own conversation. The engine tells a hook of it nowhere, so it is read
 * where Claude Code reads it, the project's `.claude/agents/<type>.md` and then the user's, a file
 * named for its type. A plugin's type (`<plugin>:<name>`), or one from `--agents`, isn't read
 */
async function agentCompactWindow($: EngineInterface, type: string): Promise<number | undefined> {
  if (compactWindows.has(type)) return compactWindows.get(type)
  let window: number | undefined
  if (/^[\w-]+$/.test(type)) {
    if (!cwd) cwd = await $.session.cwd() // a spawn before the first payload's flush
    const home = await $.env.get('HOME') ?? await $.env.get('USERPROFILE')
    for (const dir of [`${cwd}/.claude/agents`, ...(home ? [`${home}/.claude/agents`] : [])]) {
      let text: string
      try { text = String(await $.fs.read(`${dir}/${type}.md`)) } catch { continue }
      window = frontmatterCompactWindow(text)
      break // the project's file stands over the user's, whatever it sets
    }
  }
  compactWindows.set(type, window)
  return window
}

/** Where a subagent compacts, given its agent file's window: since 2.1.312 that lowers
 *  CLAUDE_CODE_AUTO_COMPACT_WINDOW and never raises it; before, the variable stood over it */
function subagentCompactWindow(fileWindow: number | undefined): number | undefined {
  if (fileWindow === undefined || envCompactWindow === undefined) return fileWindow
  return canAgentLowerWindow ? Math.min(fileWindow, envCompactWindow) : undefined
}

/** An agent file's `autoCompactWindow`, where its frontmatter sets one in range */
function frontmatterCompactWindow(text: string): number | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  const value = frontmatter && /^autoCompactWindow:\s*['"]?([\d_]+)['"]?\s*(?:#.*)?$/m.exec(frontmatter)?.[1]
  const n = value ? Number(value.replaceAll('_', '')) : NaN
  return n >= COMPACT_WINDOW_MIN && n <= COMPACT_WINDOW_MAX ? n : undefined
}

type OutputBlock = { role: 'assistant' | 'thinking'; text: string; sent: string; sentAt: number }

function agentFields(agentId: string | undefined): Record<string, string> {
  if (!agentId) return {}
  const type = agentTypes.get(agentId)
  return type ? { agent_id: agentId, agent_type: type } : { agent_id: agentId }
}

/** Queues a payload; the queue is sent after the hook's dispatch, so no tool waits on the network. */
function send($: EngineInterface, fields: Payload): void {
  // Stamped now: a payload queued before a /clear belongs to the session that ended
  queue.push(sessionId ? { session_id: sessionId, ...fields } : fields)
  if (queue.length > QUEUE_MAX) queue = queue.slice(-QUEUE_MAX)
  scheduleFlush($)
}

function scheduleFlush($: EngineInterface): void {
  if (isFlushScheduled) return
  isFlushScheduled = true
  $.clock.after(0, () => { void flush($) })
}

async function flush($: EngineInterface): Promise<void> {
  try {
    if (!sessionId) sessionId = await $.session.id()
    if (!cwd) cwd = await $.session.cwd()
    if (!realCwd) realCwd = (await $.fs.stat(cwd, { resolve: true })).realPath ?? cwd
    while (queue.length > 0) {
      const found = await discover($)
      if (found.length === 0) {
        // Nothing is listening; the transcript watcher catches Agent Flow up when it starts
        stats.dropped += queue.length
        queue = []
        return
      }
      const payload = queue.shift()!
      // A request's end carries what the whole session has cost, as /cost totals it: read as it
      // is sent, so it includes the request
      if (payload.hook_event_name === 'ModelStep') payload.session_cost_usd = await sessionCost($)
      const body = JSON.stringify({
        ...await redacted($, payload), session_id: payload.session_id ?? sessionId, cwd, agent_flow_source: 'mod',
      })
      for (const { port } of found) {
        try {
          await post($, `http://127.0.0.1:${port}/`, body)
          stats.sent++
        } catch (error) {
          stats.failed++
          stats.lastError = `port ${port}: ${error instanceof Error ? error.message : String(error)}`
          scannedAt = -Infinity // that instance is gone: the next payload reads the discovery folder again
        }
      }
    }
  } catch (error) {
    stats.lastError = error instanceof Error ? error.message : String(error)
    stats.dropped += queue.length
    queue = [] // a failure before sending would otherwise retry at once, forever
  } finally {
    isFlushScheduled = false
    if (queue.length > 0) scheduleFlush($)
  }
}

/** Shorter than this, a text can't hold a credential worth masking */
const REDACT_MIN = 8
/** The longest text the engine masks; a longer one is cut to it first. Agent Flow shows far less */
const REDACT_MAX = 100_000
/** What is sent in place of a text the engine refused to mask: never the text itself */
const UNMASKABLE = '[not shown: Claude Code could not mask it]'
/** Fields that name, count or locate, never hold what someone wrote, and link events to each other:
 *  a masked id would cut the link */
const UNMASKED_FIELDS = new Set([
  'hook_event_name', 'session_id', 'cwd', 'tool_name', 'tool_use_id', 'script_tool_use_id',
  'agent_id', 'agent_type', 'parent_agent_id', 'to_agent_id', 'task_id', 'run_id', 'workflow_run_id',
  'turn_id', 'stream_id', 'id', 'type', 'status', 'model',
])

/** The text with the credentials Claude Code finds in it masked (`$.session.redact`). An engine
 *  without it sends the text as it was; one that refuses a text gets a placeholder in its place */
async function redact($: EngineInterface, text: string): Promise<string> {
  if (text.length < REDACT_MIN) return text
  try {
    return await $.session.redact(text.length > REDACT_MAX ? text.slice(0, REDACT_MAX) : text)
  } catch (error) {
    // A call an engine lacks throws a TypeError where it is made
    return error instanceof TypeError ? text : UNMASKABLE
  }
}

/** A value with the credentials in each of its texts masked, through objects and arrays, the
 *  texts at once */
async function masked($: EngineInterface, value: unknown): Promise<unknown> {
  if (typeof value === 'string') return redact($, value)
  if (Array.isArray(value)) return Promise.all(value.map(v => masked($, v)))
  if (value && typeof value === 'object') return maskedFields($, value as Record<string, unknown>)
  return value
}

/** An object's fields masked, but for those that only name, count or link */
async function maskedFields($: EngineInterface, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const entries = await Promise.all(Object.entries(fields).map(async ([k, v]) =>
    [k, UNMASKED_FIELDS.has(k) ? v : await masked($, v)] as const))
  return Object.fromEntries(entries)
}

/** A payload with the credentials in its texts masked, as the engine masks its own logs: tool
 *  inputs (an MCP call's headers among them), results, answers, task commands. The canvas and
 *  transcript panel show these, and screenshots travel */
async function redacted($: EngineInterface, payload: Payload): Promise<Payload> {
  return { ...await maskedFields($, payload), hook_event_name: payload.hook_event_name }
}

async function sessionCost($: EngineInterface): Promise<number | undefined> {
  try {
    return (await $.session.usage()).cost?.usd
  } catch {
    return undefined
  }
}

async function post($: EngineInterface, url: string, body: string): Promise<void> {
  let timer: { cancel: () => void } | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = $.clock.after(POST_TIMEOUT_MS, () => reject(new Error(`no answer in ${POST_TIMEOUT_MS} ms`)))
  })
  try {
    await Promise.race([
      $.http.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }),
      timeout,
    ])
  } finally {
    timer?.cancel()
  }
}

/**
 * The Agent Flow instances watching this session's directory, found as hook.mjs finds them: the
 * discovery files in ~/.claude/agent-flow/, the most specific workspace containing the cwd.
 */
async function discover($: EngineInterface): Promise<Target[]> {
  if (Date.now() - scannedAt < DISCOVERY_TTL_MS) return targets
  scannedAt = Date.now()
  targets = []
  const home = await $.env.get('HOME') ?? await $.env.get('USERPROFILE')
  if (!home) return targets
  const dir = `${home}/.claude/agent-flow`
  let entries
  try { entries = await $.fs.list(dir) } catch { return targets }

  const matches: Target[] = []
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json') || entry.name === 'workspaces.json') continue
    try {
      const d = JSON.parse(String(await $.fs.read(`${dir}/${entry.name}`))) as Partial<Target>
      if (typeof d.port !== 'number' || typeof d.workspace !== 'string') continue
      if (realCwd === d.workspace || realCwd.startsWith(d.workspace.replace(/[\\/]$/, '') + '/')) {
        matches.push({ port: d.port, workspace: d.workspace })
      }
    } catch { /* a file being written, or not ours */ }
  }
  const longest = Math.max(0, ...matches.map(m => m.workspace.length))
  targets = matches.filter(m => m.workspace.length === longest)
  return targets
}
