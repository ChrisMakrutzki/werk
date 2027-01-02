# werk

werk (German for *factory*) turns issues on a GitHub Project board into reviewed pull requests (or, with `[merge] via = "local"`, into commits on the local base branch): coding agents do the judgement stages, and a deterministic CLI does everything else.

werk is a personal experiment in running coding agents through a pipeline. It is not a product and is not meant for production use.

![werk factory during a run: the pipeline drawn as boxes from board through intake, spec, build, gate, the code, security and ux reviewers and merge to done, with live jobs in the boxes, tiles on top, a "waiting on you" lane holding a blocked job with the builder's question, a legend and a log](docs/werk-factory.png)

This README is the short version. Every stage, config key and command is described in the [reference](docs/reference.md).

## Why

Coding agents are good enough now that I let several work on issues at the same time. Around each one there is a lot of bookkeeping: pick the issue, make a worktree and a branch, run the tests, push, open the PR, get it reviewed, send the findings back, move the card, clean up. Doing that by hand for every issue is slow, and leaving it to the agent means trusting it to follow the process.

werk is my attempt to hand that bookkeeping to a CLI. It runs the project's check command on each branch and sends the PR to at least one reviewer before marking it ready. I decide what goes in and, unless I let werk merge, what comes out.

## How it works

The input is a GitHub Project board (or, as an alternative for public repos, one Markdown file per issue in `.werk/issues/` with `[source] kind = "files"`; PRs stay on GitHub unless `[merge] via = "local"`, issues show as `W-12`). A person moves a card to the Ready column, and werk claims it. Only someone with write access to the board can do that, so this is the pipeline's trust boundary. An issue whose body says `Depends on #N` is not claimed while that issue is open.

A job is one issue on its way through the pipeline: one worktree, one branch, one pull request that closes the issue (with `[merge] via = "local"`: no pull request, werk lands the branch as one commit on the local base branch). It moves through these stages:

| Stage | Who | What happens |
|---|---|---|
| `intake` | agent | accepts the issue, asks a question on it, or rejects it with a reason |
| `spec` | agent | writes a spec and posts it on the issue |
| `build` | agent, in the worktree | implements the spec, or stops with a question |
| `gate` | CLI | runs the project's check command; a pass pushes the branch and opens a draft PR (none with `via = "local"`), a fail goes back to `build` with the log |
| `review` | agents and check commands, in parallel | when every blocking reviewer approves, the PR is marked ready; a `must` finding on a changed line goes back to `build` |
| `ready-to-merge` | person, or werk with `merge.auto` | the PR is merged (with `via = "local"`: the branch is landed on the base), the worktree removed, the job is `done` |

The full table, with every return path, is under [How a job runs](docs/reference.md#how-a-job-runs).

The CLI never calls a model, and an agent never changes state. An agent writes a JSON result file, and `werk report` validates it against the stage's schema before anything moves. An invalid result changes nothing. The CLI owns the state machine, the board, the worktrees, the gate, pushes and pull requests.

A person steps in at four points:

- Moving a card to Ready, which is what starts a job.
- Approving the spec, when the project sets `spec.approval = "human"`. The job waits in `spec-review` until the card is moved to the approved status.
- A job in `needs-human`: the builder is blocked, or the gate or the reviewers sent it back more often than `limits.gate_attempts` or `limits.review_rounds` allow. `werk resume <issue>` puts it back to work.
- Merging the PR. With `merge.auto` set to `"always"` or `"low-risk"`, werk squash-merges it itself once CI has passed, unless the branch changes a file that steers later agents (`CLAUDE.md`, `.werk/`, `.claude/`, …): that PR waits for me.

### Drivers

A driver runs the loop: it asks `werk next` for actions, starts each one, and reports each result. There are two, and they work against the same state, so a job one started is picked up by the other. One driver works a project at a time: a driver lock makes a second one refuse to start.

- `/werk` is a skill in an agent session. It starts `werk run --watch` beside the chat and steers it from there: it tells you what runs, asks you what a blocked job needs, and turns what you say into werk commands. `/werk loop` is the loop in the session itself, with agents as the session's own subagents; use it without `[run] model_command`.
- `werk run` is werk's own code, with no session. Use it unattended, from cron or as a service; `werk run --watch` stays up and starts new issues as they turn ready. For model profiles it needs `[run] model_command`, the command line it starts an agent with.

See [Drivers](docs/reference.md#drivers) for cron and systemd examples and for what `werk run` does when an agent stalls.

### Profiles and reviewers

Each stage and each reviewer names an agent profile. A profile is either a `model`, which the driver runs as one of its own subagents, or a `command`, a command line that reads the prompt file and writes the result file such as a headless agent CLI. Which agent and model a project uses lives only in its config. A profile can also name a sandbox, and then runs in an Apple `container` that reaches the network only through an allowlist; see [Agent profiles](docs/reference.md#agent-profiles) and [Sandboxes](docs/reference.md#sandboxes).

Reviewers are lanes with one focus each. The `code` reviewer always runs. The others, such as `security`, `ux`, `db` or `docs`, run when one of their triggers matches, usually a flag that intake set on the issue or a path glob on the diff. A lane can also be a check command instead of an agent, such as an accessibility scan. See [Reviewer lanes](docs/reference.md#reviewer-lanes).

For `fix` and `feature` jobs the gate can also check that the branch's tests fail without the change; see [Verify](docs/reference.md#verify).

### Routines

A routine is a loosely timed task in `.werk/routines/<name>.md`: every week, say, an agent looks for flaky tests or stale dependencies, or a command checks something, and proposes issues. Werk files each proposal as a Backlog issue for a person to read; a routine never builds anything. `werk next` hands a due routine out when no issue needs an action, so both drivers run them. Two examples to copy (flaky tests, dependencies) are in `skills/werk-setup/routines/`. werk also ships `tune`, off by default (`[routines] enable = ["tune"]`): every 2 weeks it reads the journal stats and your setup, and files up to 5 proposals for changing that setup (checks, gate, config, review lanes, rules) as Backlog cards; you approve one by moving it to Ready. See [Routines](docs/reference.md#routines).

## How I use it

1. I move the issues I want built to the board's Ready column.
2. I run `/werk` in the project (`/werk 42` for one issue). It starts the watcher beside the chat, which works every issue that turns ready until I say stop.
3. I watch the run with `werk factory` or `werk dashboard` in a terminal beside it.
4. When a builder stops with a question, its job waits in `needs-human` and `/werk` asks me in the chat. My answer goes back with `werk resume 42 --answer "..."`, and the next build gets the question and my answer. When intake asks a question on the issue, I answer there and move the card back to Ready.
5. When the reviewers have approved, the PR is marked ready and I merge it. The next run sees the merge, removes the worktree and marks the job `done`. In projects with `merge.auto`, werk merges for me.

Jobs that wait on me stay in werk's state, and the next run picks up every job where it stands, also after the driver was killed.

### Watching a run

`werk dashboard` and `werk factory` only read werk's state and journal, so they run in any terminal beside a driver and change nothing. The factory view, at the top of this page, draws the pipeline from the project's config. The dashboard shows the jobs and who acts next on each:

![werk dashboard: tiles for jobs in progress, merged today, lead time, tokens today and gate pass rate, the board's counts per stage, a jobs table coloured by who acts next (an agent, werk or you), the running agents with model, run time against the usual time and last tool call, and the journal](docs/werk-dashboard.png)

Both use the terminal's own 16 colours, so they follow its theme.

## Install

werk is not on the npm registry; install it from a checkout:

```sh
git clone https://github.com/ChrisMakrutzki/werk ~/projects/werk
cd ~/projects/werk && npm install && npm install -g .
```

It needs Node 26 or later, `git`, and an agent CLI. `gh` is needed only for a GitHub Project board (logged in with the `project` scope: `gh auth refresh -s project`) or for `[merge] via = "pr"` (logged in); the files source with `via = "local"` needs neither. Worktrees are made through [worktrunk](https://github.com/max-sixty/worktrunk) (`wt`) when it is on `PATH`, and with `git worktree add` otherwise.

The skills are plain Agent Skills in `skills/`. Link them into your agent's skills folder, for Claude Code:

```sh
ln -s ~/projects/werk/skills/werk ~/.claude/skills/werk
ln -s ~/projects/werk/skills/werk-setup ~/.claude/skills/werk-setup
```

They are then `/werk` and `/werk-setup`.

## Set up a project

Run `/werk-setup` in the project. It checks the install, interviews you (agents, board, status mapping, check command, reviewers suggested from the repo), writes `.werk/config.toml`, and finishes on a green `werk doctor`.

`.werk/config.toml` is committed. `.werk/config.local.toml` is gitignored and overrides any key for one person, typically the agent profiles. Every key and its default is in [`skills/werk-setup/config.example.toml`](skills/werk-setup/config.example.toml), and [Config](docs/reference.md#config) explains them.

## Commands

| Command | What it does |
|---|---|
| `werk doctor` | checks the config, profiles, check command, and `gh` auth, repo and board where the board or PR mode needs them, and names every failure |
| `werk run [--only <issue>] [--once \| --watch]` | runs the driver loop without an agent session; `--watch` stays up and starts new issues as they turn ready |
| `werk events [--follow\|--wait] [--needs-you]` | what needs you and what happened, one self-contained line each; `[run] notify` gets the ones that need you |
| `werk driver status\|pause\|resume\|stop` | who drives the project (the driver lock); pause claiming, or stop a `werk run`; `claim`/`release` for a session driver |
| `werk status [--all]` | jobs in progress: stage, PR, and what each waits for |
| `werk log [<issue>] [--stats]` | the journal, oldest first; `--stats` sums time, gate runs, review rounds and tokens, and recurring findings and repeated failures |
| `werk logs [-f] <issue>` | the readable live log of a model agent |
| `werk resume <issue> [--answer <text>]` | takes a job out of `needs-human` |
| `werk drop <issue>` | removes the job's worktree and state; leaves the issue, PR and branch alone |
| `werk issue new\|list\|show\|move\|close\|edit` | with the `files` source: manage the issue files in `.werk/issues/` without typing frontmatter |
| `werk issue import --from github` | move a board's open issues into `.werk/issues/` |
| `werk dashboard [<dir>...]` | jobs, running agents and the journal, live in the terminal |
| `werk factory [<dir>...] [--print]` | the pipeline drawn from the config, with live jobs in it |

`werk next` and `werk report` are what the drivers call; you rarely run them yourself. All commands take `--json` and `-C <dir>`. The [command table](docs/reference.md#run) in the reference has the rest.

## Status

werk is an experiment that builds itself: its own issues go through werk, from board project #6 with the config in `.werk/config.toml`. Between 2026-12-12 and 2026-12-16 it merged over 120 of its own PRs.

It changes often, and there are no releases and no stability promise: commands, config keys and behaviour can change with any commit. GitHub Projects is the only source, and `/werk` runs in Claude Code only. Agents that run unattended need a permission mode that lets them run shell commands, so run them only in a sandbox, a container or a CI runner.

## Development

```sh
npm install
npm test
```

`npm test` compiles and then runs the tests, among them a walk of the whole CLI against a fixture board. `source.kind = "fixture"` runs werk against a fixture directory instead of GitHub; see `src/fixture.ts`.

## License

[MIT](LICENSE)
