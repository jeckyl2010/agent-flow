# Agent Flow

See what your Claude Code (and Codex) agents are doing while they do it: who spawned whom, which
tools they reach for, what it costs, and where the context goes.

This started as a fork of [patoles/agent-flow](https://github.com/patoles/agent-flow) by Simon
Patole, and is now developed on its own. It follows each Claude Code release closely and adds cost, the prompt cache, compactions, a time
horizon, an environmental footprint and a bridge mod that reports a session from inside Claude
Code.

![The canvas: the main agent, a workflow's review agents and a test runner at work, with each agent's model and effort, and the session's footprint](docs/screenshots/canvas.jpg)

## What you see

- **The sky.** Every session on your machine at once, whichever folder it runs in. Each is a sun,
  and its subagents are moons. The more a session wants from you, the closer it is to
  the black hole in the middle: one waiting for your answer or permission turns amber and falls
  towards it, a working one orbits farther out, and a quiet one dims at the rim. The black hole
  counts those that wait; click it to go to the one that has waited longest. Each project keeps its
  own part of the sky, brightness is activity, and the ring is how full the context is. A red arc joins two sessions that changed the same file
  in the last half hour. Click a star to fly into its session, and press `Esc` to fly back out.
- **The canvas.** Each agent is a node, and its subagents, teammates and workflow agents branch
  off it. Tool calls fly out and return, answers stream in, and a heartbeat pulses with each model
  request. Click anything to inspect it.
- **Cost and the cache.** Each agent's spend, priced from the API's own usage (fast mode at its
  premium), and how much of each prompt the cache served. Its model and effort sit on its card.
- **Context.** How full each agent's context is, and of what: the system prompt and tools as
  Claude Code sent them, your messages, tool results, reasoning and subagent reports.
- **Compactions as wormholes.** When a conversation is compacted, its node opens a wormhole and
  jumps (`⟲ 967k → 13k`). The Wormhole log lists every compaction and forecasts the next. That
  includes an idle compaction, which Claude Code runs before a large, quiet conversation's prompt
  cache lapses.
- **The time horizon.** Where the session's time went, as a disk: thinking, tools, subagents,
  permission dialogs, waiting for you. Subagents are ships on a slingshot, and each compaction
  leaves a mark.
- **The footprint.** Energy and emissions of the requests, after
  [EcoLogits](https://ecologits.ai), at the grid of the region where they ran.
- **Timeline, transcript and files.** Every agent's activity over time, the conversation (with the
  images and documents you sent), and which files got the most attention.

![The sky: eight sessions in four projects, two of them waiting for an answer in the middle, and an arc between two that changed the same file](docs/screenshots/sky.jpg)

![The time horizon: where the session's time went, the prompt cache and when the context will compact](docs/screenshots/time-horizon.jpg)

Inside a session, the others show side by side as tabs. Claude Code is read from its hooks and transcripts,
and Codex from its rollout files.

| Key | | Key | |
|---|---|---|---|
| `Space` | play / pause | `h` | time horizon |
| `t` | timeline | `w` | wormhole log |
| `c` | transcript | `$` | cost overlay |
| `f` | file attention | `g` | hex grid |
| `F` | zoom to fit | `s` | stats |
| `1`–`4` | playback speed | `m` | mute |
| `a` | the sky: all sessions | `Esc` | close what is open, then out to the sky |

## Run it

The published `npx agent-flow-app` is Simon Patole's original build.
For the features here, run it from source:

```bash
git clone https://github.com/jeckyl2010/agent-flow.git
cd agent-flow
pnpm i
pnpm run setup      # adds Agent Flow's hooks to ~/.claude/settings.json (once)
pnpm run dev        # the web app on http://localhost:3000, and the event relay
```

Start Claude Code in any folder and the session appears in the sky, as does every session active in
the last hour. To follow only one folder and those below it, name it:
`AGENT_FLOW_WORKSPACE=~/Repos/shop pnpm run dev`, or `--folder ~/Repos/shop` with the standalone app.
A session outside your home folder is followed from its transcript alone, without the hooks or the
bridge mod. `pnpm run dev:demo` plays a demo session with a tour of the views, and a sky of made-up
sessions, without Claude Code.

## The bridge mod (recommended)

`plugin/` is a Claude Code mod that reports the session from inside Claude Code, where the hooks
and transcripts only let Agent Flow guess. With it you get:

- tool calls in order, and permission requests only when the dialog actually shows
- the context window, fill and usage as the API measured them, and your rate limits
- answers and thinking as they stream
- compactions as they start and end, and a subagent's own compaction point
- agent teams, workflow runs (and when one is stopped or paused, or one of its agents is stopped
  while the run goes on), resumed subagents, forks, background agents, messages between agents,
  and the advisor's calls
- MCP calls and shell commands that go on in the background (an MCP call still running after two
  minutes or run as an MCP task, a command started there or moved there while it ran), kept on
  the canvas until their result arrives; a dev server started there isn't counted as time you
  wait on
- each subagent's context window as Claude Code gives it, not guessed from its model
- why a permission asks (the rule, hook or setting, and whether only you can approve it), which
  calls were read-only, which were blocked before they ran (and which were refused without
  asking anyone, as `permissions.denyInsteadOfPrompting` does), and why a turn was refused
- what each compaction's summary cost, and what a resumed conversation's cache cost to rebuild
- the prompt cache as Claude Code keeps it: when it lapses, and why it last missed (the model,
  effort or tools changed, it expired...)
- who stopped an interrupted turn (you, another session or the system) and why, and what the
  session waits on you for, which the time horizon counts as your time
- Code Mode scripts (experimental): a script's card and the tool calls it makes, flying out of it,
  also while a script runs on after its call has returned
- a headless run (`claude -p`) waits at its exit until its last events are sent
- Agent Flow goes back to the hooks and transcripts if you turn the mod off mid-session
- a skill's inline shell commands as it loads
- keys and tokens masked in what it sends, as Claude Code masks its own logs
- a notification for a refused turn, a failed subagent, or a rate limit 90% used (turn it off
  with the mod's **Notifications** option in `/config`)

```bash
claude --plugin-dir /path/to/agent-flow/plugin
```

`/agent-flow` in Claude Code shows where it sends events. The mod needs Claude Code 2.1.300 or
later. Before 2.1.318, a mod that streams model output, as this one does, could make a `claude -p`
or Agent SDK run report success when the reply was stopped or cut off by an API error: run headless
jobs with the mod on 2.1.318 or later. Each feature arrives with the Claude Code release that
reports it, and the mod API is early access: sessions without the mod keep working from the
hooks and transcripts.

## Settings

| Where | Setting | |
|---|---|---|
| Environment | `AGENT_FLOW_WORKSPACE` | with `pnpm run dev`: follow only this folder's sessions, and those below it |
| Environment | `AGENT_FLOW_RUNTIME` | `auto` (both, the default), `claude` or `codex` |
| Environment | `CODEX_HOME` | a Codex install outside `~/.codex` |

## Development

Node.js 22+ and pnpm 12. `pnpm run dev:demo` runs the demo, and `pnpm run build:app` builds the
standalone app (`node app/dist/app.js`). [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) covers how it fits
together and how a new Claude Code release is taken in.

```bash
pnpm test                              # web and relay
pnpm --dir core test                   # hook server, parsers and watchers
claude plugin test plugin              # bridge mod
```

## Privacy

Agent Flow reports nothing anywhere: no telemetry, no analytics, no update checks. It reads your
sessions on your machine and serves them to your browser from `127.0.0.1`. The original's opt-in
telemetry has been removed here.

## Credits and license

Agent Flow was created by [Simon Patole](https://github.com/patoles) for
[CraftMyGame](https://craftmygame.com) ([demo video](https://www.youtube.com/watch?v=Ud6eDrFN-TA)).
This repository began as a fork of [patoles/agent-flow](https://github.com/patoles/agent-flow),
and its history up to the split is his project's. Thanks to Simon for building it and releasing it
as open source.
Apache 2.0, see [LICENSE](LICENSE). "Agent Flow" is a trademark of Simon Patole, see
[TRADEMARK.md](TRADEMARK.md).
