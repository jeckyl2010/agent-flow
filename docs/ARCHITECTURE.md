# Architecture

How a Claude Code (or Codex) session becomes the canvas: where the events come from, which source
is believed for what, and how each part is worked out.

## The flow

```mermaid
flowchart LR
  subgraph cc [Claude Code]
    H[settings.json hooks<br/>hook.mjs]
    M[bridge mod<br/>plugin/]
    T[transcripts<br/>~/.claude/projects]
  end
  X[Codex rollouts<br/>~/.codex/sessions]

  subgraph host [Host: the relay]
    HS[HookServer<br/>hook-server.ts]
    SW[Transcripts<br/>transcript-parser.ts]
    CW[CodexSessionWatcher]
  end

  W[Web app<br/>processEvent → canvas]

  H -- POST 127.0.0.1 --> HS
  M -- POST 127.0.0.1 --> HS
  T -- tail --> SW
  X -- tail --> CW
  HS --> W
  SW --> W
  CW --> W
```

Every source is turned into one stream of `AgentEvent`s (`core/src/protocol.ts`), and the
web app knows nothing about where an event came from.

- **Sources.** Claude Code's hooks run `~/.claude/agent-flow/hook.mjs`, which reads the
  discovery files in `~/.claude/agent-flow/` and posts each payload to the hosts whose workspace
  matches best. The bridge mod posts the same hook-shaped payloads to the same ports. The
  transcripts are tailed from disk, a subagent's from its own `agent-<id>.jsonl`.
- **Hosts.** The relay (`scripts/relay.ts`, on the hook server, parsers and watchers in `core/`)
  runs in two places: the dev relay (`pnpm run dev`) and the standalone app (`app/`, the relay
  plus a static server). Both stream to the browser over SSE on `127.0.0.1`.
- **The web app.** `web/hooks/simulation/process-event.ts` folds each event into mutable state
  (agents, edges, tool calls, timelines, compactions), and `use-agent-simulation.ts` animates it:
  the canvas reads a frame ref at 60 fps, while panels re-render only when the state changes.
  Demo mode plays `web/lib/mock-scenario.ts` through the same path.
- **The sky** shows every session, so it doesn't play them: `web/lib/session-sky.ts` folds the same
  events into a small summary per session, in place as they arrive (`use-relay-bridge.ts`).
  `sky-layout.ts` places the stars, on true circles: they make room for each other only by sliding
  along them. `sky-scene.ts` moves them and writes the words, and `sky-gl.ts` draws their light in
  WebGL 2 (plain discs without it), at 30 fps, or 60 while something flies. Only the session you fly into runs
  through the simulation.

## Which source is believed

A session can be seen by all three Claude Code sources at once. Each fact has one owner:

| Fact | With the bridge mod | Without it |
|---|---|---|
| Tool calls, subagents, turns | the mod, in the engine's order | hooks, then the transcript |
| Permission requests | the mod, when the dialog shows | guessed: a tool call pending for a while with the file quiet |
| Usage, cost, context fill, rate limits | the mod, as the API measured them | the transcript's `message.usage` |
| Compactions | the mod, as they start and end | the transcript's `compact_boundary`, after the fact |
| An agent's context window | the mod: `session.measure` for the main conversation, the classic hooks for a subagent | the command hooks (2.1.345), else the model's family |
| The prompt cache | the mod, as the engine keeps it | the requests' cache usage, worked out |
| Streaming answers and thinking | the mod | the transcript, entry by entry |
| What the context holds (system prompt, messages, results) | the transcript | the transcript |

`mod-sessions.ts` records which sessions the mod reports, until the mod is turned off or
uninstalled mid-session: its `session.end` then has the reason `unload`, and it sends
`BridgeUnload` rather than `SessionEnd`, so the session goes on, back on the hooks and
transcripts. It sends it at once and nothing after it, and the host marks the session idle, as no
`session.state` follows to end a wait. A `session.end` of reason `other` is a real end: a /tui
restart comes back as a resume of the same session. For those it reports, the host drops the command hooks' payloads, `transcript-parser.ts`, `subagent-watcher.ts` and `permission-detection.ts` stop
inferring, and the transcript only fills in the context's breakdown. A session without the mod
keeps working on hooks and transcripts alone.

## Following every session

The relay follows every project unless it is given a folder. Its discovery file then names the home
folder, which any relay started for a folder inside it beats, as the most specific one gets a
session's hooks.

- **History.** `scripts/event-history.ts` keeps each session's events, hooks' and transcripts'
  alike, and a page gets all of them when it connects. Each is stamped with when it happened
  (`at`), always later than the one before it in its session: a page that reconnects drops what it
  has by that. Past 5000 events the oldest go, except those that say which agents there are.
- **A transcript found later** is stamped with when it was last written, not with now, so a session
  that has been quiet for half an hour looks it. `scripts/catch-up.ts` tells from its last entry
  whether the turn had ended, or stopped at a question.
- **Whether a session needs you** (`session-sky.ts`): a permission request, a question
  (`AskUserQuestion`, `ExitPlanMode`) or the engine's `waiting` does, until its own call ends or its
  agent moves on. It outlasts the relay's five quiet minutes (`agent_complete` with `inactive`). A
  wait guessed from a quiet tool is shown as a maybe and never pulled to the middle.
- **A session's project** (`core/src/project.ts`) is the repository its folder is in, the main one
  for a worktree. Two sessions clash when both changed the same full path within half an hour, so
  worktrees of one repository don't.

## How each part is worked out

Some of these neither source states outright. They are the places to look first when Claude Code
changes.

### Permissions and refusals

- **Permission requests** without the mod: a timer on pending tool calls
  (`permission-detection.ts`).
- **A refusal without asking** (mod only): a call whose check asked, that no dialog showed for and
  that was refused, is sent `unasked` (`permissions.denyInsteadOfPrompting`, or a session nobody
  can be asked in).

### Compaction

- **Idle compaction**: Claude Code records it as `auto`. An `auto` compaction 50 to 60 minutes
  after the main loop last finished is taken as idle, in the mod (`register.ts`) and in the
  transcript parser. The Wormhole log's countdown assumes 54 minutes and 200K tokens, or the
  `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` the mod read (`compaction.ts`). It runs in the terminal,
  and in VS Code and the desktop app's Code tab from Claude Code 2.1.314; on Bedrock, Vertex,
  Foundry or a gateway only with the one-hour prompt cache on (`promptCacheTtl`,
  `ENABLE_PROMPT_CACHING_1H`); and not where settings.json sets `"idleCompaction": false` or
  `DISABLE_COMPACT` turns all compaction off. The mod reads the session's surface,
  `CLAUDE_CODE_ENTRYPOINT`, the version, the platform and the settings from the engine. Without
  the mod: the transcript's `entrypoint` and `version` and the user's and project's settings files
  (`idle-compaction.ts`), not managed settings, and not the platform.
- **A subagent's compaction point**: its agent file's `autoCompactWindow`, which the mod reads from
  the file. It can lower `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and never raise it; on Claude Code
  before 2.1.312 the variable stands over it.
- **A subagent's compaction** without the mod: from its own transcript, after the fact. The
  `SessionStart` a compacting subagent fires carries its `agent_id`, and the host ignores it rather
  than take it for the session starting.

### Background work

- **Background subagents** without the mod: an Agent call answered `Async agent launched` sent its
  agent to the background, and the `<task-notification>` naming that call ends it
  (`transcript-parser.ts`).
- **Calls in the background**: no event says a call went on in the background, so each source
  reads its result. An MCP call whose result says it was moved to or is running in "the background
  as task <id>" (`MCP_BACKGROUND`, in the mod and the transcript parser), and a shell command
  (Bash, PowerShell) whose result has a `backgroundTaskId` (the mod's tool result, the command
  hook's `tool_response`, the transcript's `toolUseResult`; `background-calls.ts`, and
  `shellBackground` in the mod) are kept running on the canvas. A `<task-notification>` naming
  its call or task ends it, read in the agent's own transcript too, as a subagent's commands report
  to it. A shell result also says why it went there, as `backgroundReason`: `started` there
  (`run_in_background`), or moved there at its `timeout`, by `you` (Ctrl+B), for a `message`
  or a subagent's report, and so on. Most of those reasons are internal fields the mod API leaves
  out: a call that asked for no background and says no more is `moved`. A command that ends with
  its agent's final response (`backgroundEndsWithFinalResponse`, a synchronous subagent's) gets
  no notification, and ends with its agent as `killed`: in the transcript parser at the parent's
  Agent result, or, as the two transcripts are read apart, when its own line is read later with a
  timestamp from before that result. On the command hooks alone no notification arrives either:
  the host ends a main-conversation command once the Stop hook's `background_tasks` no longer
  lists it running (`endedShellTasks`), and a subagent's that ends with it at its SubagentStop.
  The hooks and the transcript can both end one: the web drops the second end.
- **A workflow's stop or pause** (mod only, as only the mod shows a workflow's agents): a Workflow
  call's result gives its run and task, and a notification for that task sets the run's status:
  `paused` where it says how to resume the run, else its `<status>`.
- **What a turn left running** (mod only): the Stop hook lists the main conversation's background
  tasks as its turn ends (`background_tasks`: shells, monitors, MCP tasks, subagents, workflows).
  The mod sends it as `BackgroundTasks`, a workflow's task with its run, and the host passes it on
  as a `background_tasks` event. Only the mod, as only the mod sends a workflow's status, which
  ends it.
- **What the session waits on you for** (mod only): the engine's `session.state` (busy, waiting
  and on what, idle), heard through a `session.*` glob, as an engine that doesn't know the event
  refuses a module that names it. The time horizon counts a `permission prompt` as permission and
  any other wait (a question, a dialog) as yours, ahead of everything else; busy again ends a
  permission wait.
- **An interrupted turn**: the `Interrupt` hook says who stopped it and why. The mod hears it
  through `classic.*`; `pnpm run setup` doesn't add it, as older versions don't know it. It
  ends the turn in the time horizon, and marks the main agent.
- **The time horizon between turns** (`time-horizon.ts`) counts as work what you wait on: a
  background subagent until it returns, a workflow from the Stop list until its run's status ends
  it,
  and a call in the background until its notification: an MCP call, or a shell command moved
  there, until your next message (`npm run dev` is moved at its timeout too). Not a command
  started there, nor a shell or a monitor from the list: it is as often a dev server or a watch
  that runs all session. Calls are kept by task, as the command hooks and the transcript both
  report a shell command. Each turn's list replaces
  the last, and a turn that ends without one leaves none.

### Code Mode

Code Mode (experimental, `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`): the model writes a script and
runs it with one `REPL` call, and the script calls the tools.

- **The mod**: its `tool.call` hook hears each of a script's calls under the call's own tool name,
  but only a matcher that names `REPL` hears the script itself, so the mod has a second hook for
  it. Nothing in the API links a call to its script, so the mod keeps the scripts running in each
  agent's loop and sends `script_tool_use_id` with a call whose id is one Claude Code gives a
  script's calls (`repl_…`, `toolu_cc_…`) while one script runs there. The model's own calls carry
  the API's or a gateway's ids and are never a script's; with two scripts running at once, nothing
  says which made a call, and it names neither. A script's end carries its `toolsUsed`.
- **The host** passes both on with the call's own `toolUseId`, for the mod's sessions only: without
  the mod, the transcript watcher reports the same calls with no id, and the two must dedup.
- **The web app** ends a call that has an id by that id, not as the oldest running call of its
  tool, since a script runs one tool many times at once. It draws the script as a "Code" card with
  its call count, and the script's calls out of that card (`code-mode.ts`, `resolveEdgeSource`).
  Between those calls the agent stays in the script, and so does its timeline block.
- **The async lane**: a REPL call can answer with a receipt (`asyncDispatched`, an `evalId`)
  while its script runs on. The mod keeps the script running in its agent's loop, and sends the
  receipt as a call gone to the background as task `eval-N`. Its settle arrives in a `Poll`
  result (or a message) as `<event kind="repl-eval" eval="N" status="settled">`; only an event
  whose nonce the delivery's first line names is read, any other is quoted text, and a text
  without that line (a pasted transcript) delivers none. A script whose settle hasn't come 11
  minutes on (the engine stops a script at 10) is ended as failed. The mod sends it
  as `BackgroundToolEnd` with the script's id, and the canvas ends the card by it. The script's
  calls fly out of its card without moving its agent, and the time horizon counts it as a tool at
  work between turns, its calls starting no turn. A script a person stopped is an interrupt, one
  stopped by a No a refusal.
- **In the transcript** each of a script's calls is a pair of `isVirtual` entries, all written when
  the script settles: they name no script, and the assistant one has the model `<synthetic>` and no
  usage. Without the mod they are drawn as the agent's own calls. They count as no request and
  change no agent's model. An API error Claude Code writes is `<synthetic>` too.

### Skill shell commands

`PreSkillShellCommand` fires as a skill or command loads, before its inline `!` commands run (mod
only). No tool call runs them and nothing says when they end, so the mod sends each as a shell
call that has ended by then, or as refused where a hook refused it. It carries its own id, so it
never ends one of the model's shell calls.

### Cost, context and names

- **The prompt cache** with the mod: `session.measure`'s `promptCache`, sent as the time left
  until it lapses (the clocks needn't agree), its lifetime, why it last missed and what a cold
  start writes again. It stands over the one the time horizon works out from the requests' usage,
  which still gives the model that reads it.
- **Auto-compaction's threshold** with the mod: read again after each turn and on a window change,
  as `/config`'s Auto-compact window row moves it mid-session.
- **A subagent stopped or failed** (mod only): `turn.complete`'s reason, or, for a workflow's
  agent, its status (`killed`, `failed`) where that comes first, as for one agent Claude stops
  while the run goes on. The canvas shows it stopped or failed, not done, and the run's status stands.
- **Fast mode's price**: a request whose usage says `speed: "fast"` is priced at twice its model's
  card (`model-pricing.ts`), its usage kept apart in the totals as a long prompt's is. The
  transcript records the speed; the mod API's `TurnUsage` doesn't declare it, so a mod-fed
  subagent is priced fast only where the engine passes the API's field on. The session's total
  comes from Claude Code's own cost, which counts it either way.
- **The context window**: since 2.1.345 the tool, permission, Stop and SubagentStop hooks name the
  model and `context_window.context_window_size`, a subagent's its own. The host sends it as a
  `model_detected` with `contextWindow` (its model without the hook's `[1m]` tag), from the
  command hooks, or from the mod, which hears them through `classic.*` and sends `AgentWindow`; with
  the mod, `SessionMeasure` gives the main conversation's too. The web keeps a named window while
  the agent's model stays (`agentWindow`), so the transcript naming the same model doesn't put
  the guess back. Before 2.1.345, or before the first hook: from the model's family
  (`context-window.ts`). An ID Claude Code doesn't recognize, such as a gateway's
  `claude-sonnet-latest`, gets 1M, and `CLAUDE_CODE_MAX_CONTEXT_TOKENS` sets it for one that
  starts with `claude-`; `CLAUDE_CODE_DISABLE_1M_CONTEXT` caps every window at 200K; the
  guess reads neither.
- **A subagent's report** without the mod: the SubagentStop hook's `last_assistant_message`, which
  since 2.1.353 holds the report a subagent handed back through a tool (`SubagentHandback`).
- **What you attached**: the images and documents of a user message, from the transcript's
  `image` and `document` blocks (not a tool's screenshot, which is inside its result), sent with
  the message as `attachments` and shown on it in the transcript.
- **The system prompt's size**: from the `api-request-shape` records in the transcript, or a flat
  5,000 tokens where a transcript has none.
- **Token counts of messages and tool results**: estimated from their text (`token-estimator.ts`).
- **Subagent names** without the mod: from the Agent call's description, or the transcript's
  `.meta.json` sidecar.
- **The footprint**: EcoLogits' estimates (`web/lib/data/ecologits.json`, refreshed by
  `scripts/update-ecologits-data.ts`) at the grid of the region the requests ran in. A version
  EcoLogits doesn't list yet is figured as the newest one before it (Opus 5.6 as 5.5).

### Credentials

The mod masks every text it sends, through nested objects and arrays (an MCP call's headers among
them), with `$.session.redact`, as Claude Code masks its own logs. Fields that only name or link
events (ids, types, statuses, models) are left as they are, so the links hold. A text over the
engine's limit is cut to it first; a text the engine refuses to mask is sent as a placeholder,
never as it was. An engine without `$.session.redact` sends texts as they were. The transcript
path doesn't mask.

## Claude Code versions

- **The mod needs Claude Code 2.1.300 or later.** A fact a later release adds is sent only when
  present, so the mod keeps working on any version from there.
- **An event an older engine doesn't know refuses the whole module** if the mod names it. The mod
  hears the classic hook events through one `classic.*` hook instead, and reads each by name inside
  it.
- **A headless run waits for the mod's last events** where `$.session.waitUntil` exists: each
  flush is registered with it, so `claude -p` and the SDK wait up to 30 s at exit. An engine
  without it answers with a rejection; the mod stops trying after the first.
- **`pnpm run setup` adds only hook events every supported version knows**: a settings file that
  names an unknown one, such as `PreSkillShellCommand`, opens a dialog at Claude Code's start.
- **Where the code checks a version**, it names it in a constant (`APP_IDLE_COMPACTION_SINCE`,
  `AGENT_WINDOW_LOWERS_SINCE`). What changed when is in the git history, not here.

## Following a new Claude Code release

Each round goes the same way, on a `contrib/bridge-2-1-<version>` branch:

1. **Read what changed.** The release notes, and the mod API's types, which the
   `plugin-authoring` skill writes for the installed version (`claude-code.d.ts`). Grep them for
   the events the mod hooks.
2. **The mod** (`plugin/hooks/register.ts`): send the new facts as fields on the hook-shaped
   payload, and only when present. Drop what only an engine older than the mod's minimum needed
   rather than keep a fallback for it. Type-check it against the new types, as the mod API is
   early access and changes between releases. Test it in `plugin/tests/bridge.test.ts`
   (`claude plugin test plugin`).
3. **The host**: add the fields to `HookPayload` in `hook-server.ts` and pass them into the event's
   payload. If the transcript records the same thing, read it in `transcript-parser.ts` too, for
   sessions without the mod. Test in `core/test/`.
4. **The web**: handle the payload in `web/hooks/simulation/`, add any field to `agent-types.ts`,
   and keep the logic that's worth testing in `web/lib/`, tested from `scripts/*.test.ts`.
5. **Show it**: add a scene to `mock-scenario.ts`, and a stop to its `DEMO_TOUR` if a view should
   point at it. Update the README's list if it's a feature a user would look for.
6. **Update this file** so it describes what the code does now. The release that changed it goes
   in the commit message.

Check with `pnpm test`, `pnpm --dir core test`, `claude plugin test plugin`, both type-checks
and `pnpm run build:app`.

## Rules that hold everywhere

- **Nothing leaves the machine.** Hosts listen and post on `127.0.0.1` only. No telemetry,
  analytics or update checks: a change that adds an outbound request is a bug.
- **Older Claude Code keeps working.** A field a new release adds is optional all the way to the
  web app, and the hooks and transcripts remain a full fallback for the mod.
- **One event stream.** A source's quirks are handled in the host. The web app sees only
  `AgentEvent`s and doesn't know which source they came from.
