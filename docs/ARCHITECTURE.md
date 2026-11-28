# Architecture

How a Claude Code (or Codex) session becomes the canvas: where the events come from, which source
is believed for what, and how a new Claude Code release finds its way in.

## The flow

```mermaid
flowchart LR
  subgraph cc [Claude Code]
    H[settings.json hooks<br/>hook.mjs]
    M[bridge mod<br/>plugin/]
    T[transcripts<br/>~/.claude/projects]
  end
  X[Codex rollouts<br/>~/.codex/sessions]

  subgraph host [Host: VS Code extension, or the relay]
    HS[HookServer<br/>hook-server.ts]
    SW[SessionWatcher<br/>transcript-parser.ts]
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

Every source is turned into one stream of `AgentEvent`s (`extension/src/protocol.ts`), and the
web app knows nothing about where an event came from.

- **Sources.** Claude Code's hooks run `~/.claude/agent-flow/hook.mjs`, which reads the
  discovery files in `~/.claude/agent-flow/` and posts each payload to the hosts whose workspace
  matches best. The bridge mod posts the same hook-shaped payloads to the same ports. The
  transcripts are tailed from disk, a subagent's from its own `agent-<id>.jsonl`.
- **Hosts.** The same TypeScript runs in three places: the VS Code extension
  (`extension/src/extension.ts`, which hands events to the webview by `postMessage`), the dev
  relay (`scripts/relay.ts`, `pnpm run dev`) and the standalone app (`app/`, the relay plus a
  static server). The relay and the app stream to the browser over SSE on `127.0.0.1`.
- **The web app.** `web/hooks/simulation/process-event.ts` folds each event into mutable state
  (agents, edges, tool calls, timelines, compactions), and `use-agent-simulation.ts` animates it:
  the canvas reads a frame ref at 60 fps, while panels re-render only when the state changes.
  Demo mode plays `web/lib/mock-scenario.ts` through the same path.

## Which source is believed

A session can be seen by all three Claude Code sources at once. Each fact has one owner:

| Fact | With the bridge mod | Without it |
|---|---|---|
| Tool calls, subagents, turns | the mod, in the engine's order | hooks, then the transcript |
| Permission requests | the mod, when the dialog shows | guessed: a tool call pending for a while with the file quiet |
| Usage, cost, context fill, rate limits | the mod, as the API measured them | the transcript's `message.usage` |
| Compactions | the mod, as they start and end | the transcript's `compact_boundary`, after the fact |
| Streaming answers and thinking | the mod | the transcript, entry by entry |
| What the context holds (system prompt, messages, results) | the transcript | the transcript |

`mod-sessions.ts` records which sessions the mod reports. For those, `transcript-parser.ts`,
`subagent-watcher.ts` and `permission-detection.ts` stop inferring, and the transcript only fills
in the context's breakdown. A session without the mod (an older Claude Code, or the mod not
loaded) keeps working on hooks and transcripts alone.

## Where it guesses

Some things neither source states. These are the places to look first when Claude Code changes:

- **Permission requests** without the mod: a timer on pending tool calls
  (`permission-detection.ts`).
- **Idle compaction** (2.1.299+): Claude Code records it as `auto`. An `auto` compaction 50 to 60
  minutes after the main loop last finished is taken as idle, in the mod (`register.ts`) and in
  the transcript parser. The Wormhole log's countdown assumes 54 minutes and 200K tokens, or the
  `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` the mod read. It runs in the terminal, and from 2.1.314
  in VS Code and the desktop app's Code tab; on Bedrock, Vertex, Foundry or a gateway only with
  the one-hour prompt cache on (`promptCacheTtl`, `ENABLE_PROMPT_CACHING_1H`); and not where
  settings.json sets `"idleCompaction": false`. The mod reads the session's surface,
  `CLAUDE_CODE_ENTRYPOINT`, the version, the platform and the settings from the engine; without
  the mod, the transcript's `entrypoint` and `version` and the user's and project's settings files
  (`idle-compaction.ts`), not managed settings, and not the platform.
- **A subagent's compaction point**: its agent file's `autoCompactWindow`, which the mod reads
  from the file. From 2.1.312 it lowers `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and never raises it;
  before, the variable stood over it.
- **Background subagents** without the mod: an Agent call answered `Async agent launched` sent
  its agent to the background, and the `<task-notification>` naming that call ends it
  (`transcript-parser.ts`).
- **A backgrounded MCP call and a workflow's stop or pause**: neither the mod API nor the hooks
  report them. An MCP call whose result says it was moved to or is running in "the background as
  task <id>" is kept running on the canvas; a `<task-notification>` naming its call or task ends
  it. The mod and the transcript parser read the same text (MCP_BACKGROUND in
  `plugin/hooks/register.ts` and `transcript-parser.ts`). With the mod only, as only it shows a
  workflow's agents: a Workflow call's result gives its run and task, and a notification for that
  task sets the run's status, `paused` where it says how to resume the run, else its `<status>`.
  All of it is read from the text Claude Code 2.1.322 writes. Between turns, the time horizon
  counts a main-agent MCP call in the background as tools at work, not waiting for you, until its
  notification or the session's end (`time-horizon.ts`).
- **What a turn left running**: Claude Code's Stop hook lists the main conversation's background
  tasks as its turn ends (`background_tasks`: shells, monitors, which are `monitor` since 2.1.329,
  MCP tasks, subagents, workflows). The host sends it on as `background_tasks`, from the command
  hook's Stop or the mod's `BackgroundTasks`, and the time horizon counts the time to the next turn
  as subagents' or tools' while any is running. Each list replaces the last; an empty one says it
  all ended.
- **A skill's inline shell commands** (mod only, 2.1.332): `PreSkillShellCommand` fires as a skill
  or command loads, before its `!` commands run. No tool call runs them and nothing says when they
  end, so each is sent as a shell call that has ended by then, or refused where a hook refused it.
  The mod reads it through its `classic.*` hook, not by name: naming an event an older engine
  doesn't know refuses the whole module. `pnpm run setup` doesn't add it to settings.json, as a
  settings file naming it opens a dialog at start on 2.1.331 and older.
- **Code Mode** (2.1.323+, experimental, `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`): the model
  writes a script and runs it with one `REPL` call, and the script calls the tools. The mod's
  `tool.call` hook hears each of those calls under its own name while the script runs, but only a
  matcher that spells `REPL` hears the script, so the mod has a second hook for it. Nothing in the
  API links a call to its script: the mod keeps the scripts running in each agent's loop and sends
  a call made while one runs with `script_tool_use_id`, and a script's end with its `toolsUsed`.
  The host passes both on with the call's own `toolUseId`; the web app ends such a call by its id,
  not as the oldest call of its tool (a script runs one tool many times at once), and draws it out
  of the script's card (`code-mode.ts`, `resolveEdgeSource`). Without the mod, a script is one
  `REPL` call: what the transcript records of the calls inside it hasn't been read yet.
- **Credentials** (mod only): the mod masks what it sends, its texts and its tool input's text
  values, with `$.session.redact` (2.1.332), as Claude Code masks its own logs. Older engines, and
  a text over its limit, send it as it was. The transcript path sends it unmasked.
- **A refusal without asking** (mod only): a call whose check asked, that no dialog showed for
  and that was refused, is sent `unasked` (`permissions.denyInsteadOfPrompting`, 2.1.319, or a
  session nobody can be asked in).
- **The system prompt's size**: estimated from the text of the `api-request-shape` records
  (2.1.300+), a flat 5,000 tokens before them.
- **Fast mode's price**: a request whose usage says `speed: "fast"` is priced at twice its model's
  card (`model-pricing.ts`), its usage kept apart in the totals as a long prompt's is. The
  transcript records the speed; the mod API's `TurnUsage` doesn't declare it, so a mod-fed
  subagent is priced fast only where the engine passes the API's field on. The session's total
  comes from Claude Code's own cost, which counts it either way.
- **The context window** without the mod: from the model's family (`context-window.ts`). An ID
  Claude Code doesn't recognize, such as a gateway's `claude-sonnet-latest`, gets 1M as Claude
  Code assumes since 2.1.326 (200K before), and `CLAUDE_CODE_MAX_CONTEXT_TOKENS` sets it for one
  that starts with `claude-`; `CLAUDE_CODE_DISABLE_1M_CONTEXT` caps every window at 200K. Both
  are read from the environment or the user's settings by the VS Code extension only. With the
  mod, `SessionMeasure` gives the real window.
- **A subagent's compaction** without the mod: from its own transcript, after the fact. Since
  2.1.326 a subagent that compacts also fires `SessionStart` with its `agent_id`, which the host
  ignores rather than take for the session starting.
- **Token counts of messages and tool results**: estimated from their text (`token-estimator.ts`).
- **Subagent names** without the mod: from the Agent call's description, or the transcript's
  `.meta.json` sidecar.

## A new Claude Code release

The fork follows Claude Code release by release. Each round goes the same way, on a
`contrib/bridge-2-1-<version>` branch:

1. **Read what changed.** The release notes, and the mod API's types, which the
   `plugin-authoring` skill writes for the installed version (`claude-code.d.ts`). Grep them for
   the events the mod hooks.
2. **The mod** (`plugin/hooks/register.ts`): send the new facts as fields on the hook-shaped
   payload, and only when present. The mod needs 2.1.300 or later: drop what only an older engine
   needed rather than keep a fallback for it. Type-check it against the new types, as the mod API
   is early access and changes between releases (2.1.308 dropped the verdict's `decider`). Test it in
   `plugin/tests/bridge.test.ts` (`claude plugin test plugin`).
3. **The host**: add the fields to `HookPayload` in `hook-server.ts` and pass them into the event's
   payload. If the transcript records the same thing, read it in `transcript-parser.ts` too, for
   sessions without the mod. Test in `extension/test/`.
4. **The web**: handle the payload in `web/hooks/simulation/`, add any field to `agent-types.ts`,
   and keep the logic that's worth testing in `web/lib/`, tested from `scripts/*.test.ts`.
5. **Show it**: add a scene to `mock-scenario.ts`, and a stop to its `DEMO_TOUR` if a view should
   point at it. Update the README's list if it's a feature a user would look for.

Check with `pnpm test`, `cd extension && npm test`, `claude plugin test plugin`, both type-checks
and `pnpm run build:all`, as CI does.

## Rules that hold everywhere

- **Nothing leaves the machine.** Hosts listen and post on `127.0.0.1` only. No telemetry,
  analytics or update checks: a change that adds an outbound request is a bug.
- **Older Claude Code keeps working.** A field a new release adds is optional all the way to the
  web app, and the hooks and transcripts remain a full fallback for the mod.
- **One event stream.** A source's quirks are handled in the host. The web app sees only
  `AgentEvent`s and doesn't know which source they came from.
