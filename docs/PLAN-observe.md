# werk: observing the factory, plan

werk works the board; nobody can watch it work. This plan adds three things on top of the existing CLI: a **journal** of what happens, a live **dashboard** in the terminal, and a **factory view** that draws the pipeline's architecture from the config with the live state on top. Work through the milestones in order; each ends on a completion criterion. Commit only when the user asks.

## Decisions

- **werk moves to Node 26** (active LTS, end of life April 2029), from Node 22, which reaches end of life in April 2027. One minimum for the whole package, which also covers `tui`.
- **Terminal only.** No web dashboard in this plan; the journal is plain JSON lines, so one can read it later.
- **Read-only.** The dashboard and factory view change nothing: no resume, drop or spec approval from them; those stay CLI commands.
- **The terminal UI uses [tui](https://tui-sdk.dev)** (`tui` on npm, Vercel Labs, Apache-2.0, 0.4.x, experimental, Node 24+). It draws the whole screen from state each frame (`runApp({ view, keys })`, `split`/`inset` for layout, Table, Tabs, ScrollArea, Dialog), and `createTestApp` renders off-screen for tests.
- **Only the new views use it.** `tui` is a normal dependency, but only `werk dashboard` and `werk factory` import it (from their own modules, loaded when those commands run). `next`, `report`, `gate`, `status`, `log`, `resume`, `drop` and `doctor` stay plain text and JSON for drivers and scripts, so an API change in `tui` can only break the views.
- **The views read state, they never write it.** They read werk's state and journal, and the board, PRs and agents only through the same ports the CLI uses. Their keys only move between panes, show detail, open a PR in the browser or jump to an agent's pal space.
- **The factory view is drawn from the config.** Stages, agent profiles and models, reviewers and their routing, gate, runner and merge policy come from `.werk/config.toml`; the live overlay (jobs per stage, running agents, the latest events) comes from state and journal. Nothing in it is hard-coded to one project or vendor.

## Inspiration

A terminal screenshot of a Claude Code session drawn as a diagram: an advisor column on the left, the lead session in a box at the top, a fork layer below it with confidence bars, a fan-out into three subagent boxes (model name, progress bar, `done` / `running`), the arrow back into the lead, a **session log** of timestamped lines at the bottom, and a one-line status bar (`haiku [swarming] subagents [3/3] opus [advising]`). The colours mark roles: one colour per model or role, used for box borders, legend chips and log names alike.

What the factory view takes from it: boxes per role with the model in them, the fan-out of parallel agents with a live state each, connectors that show the flow, a timestamped log underneath, a status line, and a legend with one colour per profile.

## Milestones

### 0. Node 26

- `package.json`: `engines.node` `>=26`, `@types/node` `^26`; `tsconfig.json` target `es2024`.
- README "Install": Node 26 or later. `werk doctor` checks the running Node and names the minimum.
- Nothing else changes; this milestone only moves the floor.

*Done when* `npm test` passes on Node 26, `werk doctor` fails by name on an older Node, and a live job still runs end to end.

### 1. Journal

The data everything else shows.

- `.werk/state/journal.jsonl`, one JSON object per line, appended (never rewritten) by the CLI: `{"at": ISO time, "issue": n, "kind": ..., ...}`. Kinds: `claimed`, `transition` (from, to, event type), `effect` (push, pr created/updated/ready, merge, worktree created/removed, with the PR or path), `report` (stage, reviewer, valid or the validation error), `gate` (pass, duration, log path), `checks` (state seen while waiting to merge).
- `werk started <issue> [--reviewer <name>] [--session <handle>]`: the driver says it started an action. The CLI cannot see agents start otherwise (subagents live inside the driver), and the dashboard needs it for running agents and their duration. The `werk` skill calls it right after starting each agent or exec action; `PAL.md` passes the pal agent id.
- `werk log [<issue>] [--since <duration>] [--json]`: the journal, filtered.
- `status --json` gains `since` (when the job entered its stage) from the journal.

*Done when* a fixture walk from ready to done produces a journal whose lines tell the whole story in order (table-driven test on the kinds and their fields), and a live run's `werk log` shows every stage, every agent start and finish, the gate and the merge with times.

### 2. Dashboard

`werk dashboard`: one screen per project, live.

- **Jobs**: a Table, one row per job in progress (finished ones behind a key): issue, title, stage, time in stage, gate and review counters, `waiting_on`, PR and its checks. The row's colour says who acts next: an agent, werk, or a person.
- **Board**: the stages as columns with job counts, like the project board but read from werk's state.
- **Agents**: running agents from the journal's `started` without a matching `report`: issue, stage or reviewer, profile and model, how long it has run; with the pal runner also `pal agent list` status (`working`, `needs you`), refreshed every few seconds.
- **Log**: a ScrollArea sticking to the end, the journal's latest lines.
- **Detail** (Enter on a job): spec, last gate log tail, findings, sessions, worktree and space, PR link.
- Keys: `q` quit, Tab between panes, Enter detail, `o` open the PR in the browser, `g` jump to the job's pal space (`pal go`), `l` the full gate log, `?` help. No key changes a job.
- Updates: watch `.werk/state/` (fs.watch) and redraw on change; GitHub (checks) and pal (agent status) on a slow timer, never per frame.

*Done when* `createTestApp` snapshot tests render the dashboard for a fixture with a job in every stage, keys move focus and open detail, and during a live run in the sandbox it shows each stage change within two seconds and a builder that needs the user as `needs you`.

### 3. Factory view

`werk factory`: the pipeline as a diagram, live.

- Layout from the config: board (ready) → intake → spec (→ spec review when `spec.approval = "human"`) → build → gate → review fan-out (one box per reviewer, with its routing: always, flags, paths) → merge (person, or werk with `merge.auto`) → done. Side lanes for `needs-info` and `needs-human`. Each agent box shows the profile and its model or command. The driver and runner (pal spaces, wt, git worktree) as a frame around it.
- Live overlay: jobs as markers in the box of their stage, running agents with elapsed time and state (`working`, `needs you`), reviewer boxes lit for the reviewers of the current round, gate pass and fail counts, a timestamped log strip at the bottom from the journal, and a status line (`builders [2/3] reviewers [1] waiting on checks [1] needs you [0]`).
- Colour per agent profile (`fast`, `balanced`, `strong`, command profiles), with a legend, used for box borders and log names.
- `werk factory --print [--width <cols>]`: the same view rendered once off-screen and written as text, for the README and for bug reports.
- The layout is a pure function from (config, state, journal tail, width) to boxes and connectors, tested without a terminal; the tui view only paints it.

*Done when* the factory view renders the sandbox's and pal's configs correctly (snapshot tests, including a config with a command profile, `spec.approval = "human"` and four reviewers), narrows sensibly at 80 columns, and during a live run shows jobs moving through the boxes and agents lighting up.

### 4. Polish

- One dashboard across projects: `werk dashboard ~/projects/*` reads every folder with `.werk/config.toml`, a tab per project.
- `werk log --stats`: time per stage, gate attempts and review rounds per job, merges per day: the first run metrics.
- README section with a `werk factory --print` snapshot.

*Done when* the dashboard shows pal and the sandbox side by side and `--stats` matches a hand count over the journal.

## Later, outside this plan

- A web dashboard reading the same journal.
- Keys that change state from the dashboard (resume, drop, approve a spec), each running the CLI command after showing it.
