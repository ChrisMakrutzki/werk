# werk reference

werk (German for *factory*) takes issues from a GitHub Project board (or from Markdown files in `.werk/issues/`, see Files source) and turns each into a reviewed pull request. Coding agents do the judgement stages (intake, spec, build, review); a deterministic CLI does everything else: the state machine, the board, worktrees, the check, pushes and pull requests. People decide what enters the pipeline and, unless a project lets werk merge, what leaves it.

```
driver (the werk skill in an agent session, or werk run)
   │  werk next --json        → actions: one stage of one job, ready to run
   │  runs each agent action; the agent writes a result file
   │  werk report <issue>     → the CLI validates the result and transitions
   ▼
werk CLI ── board     (GitHub Project, through gh)
         ├─ worktrees (wt or git worktree)
         ├─ gate      (the project's check command)
         └─ state     (.werk/state/<issue>.json)
```

The CLI never calls a model, and an agent never changes state: it writes a JSON result, which `werk report` checks against the stage's schema before anything moves.

## How a job runs

A **job** is one issue on its way through the pipeline: one worktree, one branch, one pull request that closes the issue.

| Stage | Who | Then |
|---|---|---|
| `intake` | agent | `accept` → `spec` · `needs-info` → question posted on the issue, wait (when the issue is closed meanwhile: closed as completed → `done`, otherwise → `rejected`; worktree kept, sandbox removed) · `reject` (spam, out of scope, or a duplicate of a listed open issue or werk job, message `Duplicate of #N`) → reason posted, end |
| `spec` | agent | spec posted on the issue → `spec-review` when `spec.approval = "human"`, else `build` (held, without a worktree, while a job that entered build overlaps the spec's `files`; released once those jobs are merged or ended) |
| `spec-review` | person | card moved to the approved status → `build` (held while overlapping jobs build, as after `spec`) · issue closed → `done` when closed as completed, otherwise `rejected` (sandbox removed) |
| `build` | agent, in the worktree | `done` → `gate` · `blocked` → `needs-human` |
| `gate` | CLI | first, when the branch does not contain `origin/<base>` (the base moved while it was built), werk fetches it and runs `git rebase origin/<base>` itself, with no agent turn, so the gate runs on the current base and records it; when that rebase conflicts or fails, werk aborts it and the gate runs on the branch as built (the feedback is not set to `rebased`, so the pass below still goes to `review`) · pass → push, draft PR, `review` (with `merge.via = "local"`: no push and no PR, `review` only) · pass, but the branch carries commits of another unfinished job's branch → `build` to rebase without them, counted as a gate attempt · pass, but with `verify.repro` set and an intake type of `fix` or `feature`, no test file the branch added or changed fails on the base commit (the reproduction check, see Verify) → `build`, counted as a gate attempt, `return: repro` · pass, but with `verify.mutation` set and an intake type of `fix` or `feature`, mutants of the changed lines survive the tests (mutation testing, see Verify) → `build`, counted as a gate attempt, `return: mutation`; if the mutation run itself fails (timeout, no valid result file) → `needs-human`, no attempt counted · fail → `build` with the log, until `limits.gate_attempts`, then `needs-human` · pass after werk's own rebase onto a moved base (`ready-to-merge`), and the branch's added and removed lines are unchanged (context lines ignored) → push and straight back to `ready-to-merge`, with no re-review; if the patch changed, push, `review` as after any behind return (with `merge.via = "local"` none of these pushes happens, and the rebase is onto the local `<base>` branch) |
| `review` | agents and check commands, in parallel | every blocking reviewer approves → PR ready for review, `ready-to-merge` (with `merge.via = "local"` there is no PR to mark or comment on); with `review.should = "fix"` and at least one `should` finding left by the approving reviewers, the job instead goes back to `build` once (`return: review`, the PR stays draft, counted as a review round), and the next approving round goes to `ready-to-merge`; with `review.should = "file"`, each `should` finding not yet filed for the job becomes a follow-up issue on the board when the PR is marked ready, before the merge · any blocking `changes` with a `must` on a changed line → `build` with the findings (a `must` outside the diff does not count), until `limits.review_rounds`, then `needs-human`, from which `werk resume` sends the job to `build` with that round's findings (or, with `limits.stop_on_repeated_must`, at once when a `must` finding repeats one the last build did not address); advisory reviewers (`mode = "advisory"`) report in the same round but never decide it · after a build that answered a round, the reviewers that asked for changes run again, plus approving blocking reviewers whose findings the build touched (or may have touched) |
| `ready-to-merge` | person (with `via = "local"`: `werk approve`), or werk with `merge.auto` | PR merged → worktree removed, the main checkout fast-forwarded to `origin/<base>` when it is on `<base>`, has no changes to tracked files and can fast-forward (otherwise left alone, with a one-line warning saying why; this never fails the merge), then, only when that moved the checkout's HEAD and `merge.after_update` is set, werk runs that command on the host in the main checkout (10 minute limit, output in `.werk/state/<n>/after-update.log`; a failure only prints `werk: warning: #<n>: after-update command failed: <reason>`, never fails the merge), `done` · PR conflicts with its base → `build` to rebase (a `done` result whose branch does not contain `origin/<base>` is rebased onto it by werk first, and rejected only when that rebase conflicts), then every blocking reviewer that reviewed the job checks the resolution · when werk merges (`merge.auto = "always"`, or `"low-risk"` and intake rated the issue low risk, and the gate recorded no held paths, see Merge hold): branch does not contain `origin/<base>` → werk runs `git rebase origin/<base>` itself, with no agent turn, and goes to `gate` (the gate row says what follows); when the rebase conflicts, werk aborts it and the job goes to `build` to rebase (`return: behind`: "the base branch moved since your branch last passed the check; rebase onto it and run the check again"), then every blocking reviewer that reviewed the job checks the result; branch contains it and CI passed → werk fetches `origin/<base>` once more and merges only when the gate passed on the branch's current `HEAD` rebased onto that tip (the gate records the `HEAD` it ran on and the base it contained); the merge only ever lands that commit: werk passes it to `gh pr merge --match-head-commit`, and when GitHub's PR head differs (someone pushed to the branch after the gate) the merge is refused, `werk log` shows `merge refused: the PR head is <sha>, the gate passed on <sha>` (once per refusal), and the job is rebased and gated as for a branch behind the base (werk does not adopt the foreign commits: its push of the re-gated branch replaces that head, or is rejected and fails like any push); otherwise it rebases the same way and goes to `gate`, as for a branch behind the base (a job without that record, or without the recorded hold list, such as one resumed into `ready-to-merge` or gated before werk recorded holds, counts as a mismatch); behind jobs are rebased and gated one at a time, the one waiting longest in `ready-to-merge` first, after the pass's merge, and none while another job is in `gate` after a behind return, so no gate runs against a base that a merge in the queue is about to move · gate matches → werk squash-merges (`gh pr merge --squash --body`, the body being the PR body plus the commit trailers, see Commit trailers), `done`, and at most one PR (with `merge.via = "local"`: one landing) per `werk next` pass, so the next job sees the base this merge produced; CI failed, or still pending after `merge.checks_timeout` → `needs-human` · with `merge.via = "local"` there is no PR and no CI: see Merge without pull requests |
| `needs-human` | person | `werk resume <issue>` (also after `werk reject`), or the card moved back to `ready` · issue closed, with no PR yet → `done` when closed as completed, otherwise `rejected`; the worktree and branch stay (`werk drop` removes them), the sandbox is removed |

Every build prompt is self-contained (spec, and on a return the gate log or the findings plus the branch's commits), so a fresh agent can pick up any job. A reviewer other than `code` runs when any of its triggers matches: `always`, `risk = "high"`, an intake `flags` entry, a `paths` glob on the diff, an issue label from `labels`, or a diff of at least `min_diff_lines` changed lines. After a build that answered a review round, the blocking reviewers whose last verdict was `changes` run again, plus approving blocking reviewers whose findings the build touched (or may have touched); after a `conflict`, `behind` or `rebased` return, every blocking reviewer the job has a verdict from runs again (only `code` when there is none). When no blocking reviewer asked for changes (the `review.should = "fix"` return), reviewers are routed afresh, and an advisory reviewer runs again only then. Every transition updates the card's status and one sticky comment on the issue.

## Install

werk is not on the npm registry; install it from this checkout.

```sh
git clone <this repo> ~/projects/werk
cd ~/projects/werk && npm install && npm install -g .   # werk on PATH (builds on install)
```

Needs Node 26 or later, `git`, and `gh` logged in with the `project` scope (`gh auth refresh -s project`).

The skills are plain Agent Skills in `skills/`. Link them into your agent's skills folder, for Claude Code:

```sh
ln -s ~/projects/werk/skills/werk ~/.claude/skills/werk
ln -s ~/projects/werk/skills/werk-setup ~/.claude/skills/werk-setup
```

They are then `/werk` and `/werk-setup`.

## Set up a project

Run `/werk-setup` in the project. It checks the install, interviews you (agents, board and status mapping, or the `files` source instead of a board (recommended for public repos), check command, project skills, convention files, reviewers suggested from the repo), writes `.werk/config.toml`, adds `.werk/state/` and `.werk/config.local.toml` to `.gitignore` (and `.werk/issues/` with the `files` source), and finishes on a green `werk doctor`.

## Drivers

Two drivers run the same loop: ask `werk next`, start each action, report each result. Both work against the same state, so a project can switch between them, and a job one started is picked up where it stands by the other.

**`/werk`** is the `werk` skill as a console in an agent session: it starts `werk run --watch` with `werk driver start` (detached, or through `[run] launch`) or attaches to the one that runs, tells you what it does, asks you what a job needs (woken by `[run] notify`, or by `werk events`), and turns what you say into `werk` commands (`issue new`, `driver pause|resume|stop`, `resume --answer`, `drop`, `spec edit`). The watcher is `werk run`, so it needs `[run] model_command` for model profiles; it runs on when the chat ends. `/werk <issue>` starts it with `--only`.

**`/werk loop`** is the skill's session loop (Claude Code today). It runs `model` profiles as the session's own subagents (the Agent tool, or the subagent mechanism the session's instructions name), and `command` profiles as shell commands. A profile with `sandbox` runs through `werk agent` (`werk next` hands the action out as `exec`; see Sandboxes), so the session never starts it on the host; without `[run] model_command` a sandboxed `model` profile runs under neither driver, and the skill leaves its action alone. A person is at hand, so a second rejected result, an error or a blocked job is shown to them in the session. Use it when you are at the keyboard or want to watch and steer.

**`werk run`** is werk's own code (`src/run.ts`), with no session. It runs `command` profiles, and `model` profiles through `[run] model_command` (see [`[run]`](#run-model-profiles-under-werk-run) under Agent profiles). Every `model` profile, builds included, runs through `model_command` (or `model_resume` when there is a session to continue); a profile with `sandbox` runs it in the job container. werk reads the agent's stdout as Claude Code's `--output-format stream-json --verbose`: each event becomes a readable line in `.werk/state/live/<n>/<stage>.log` (`review.<reviewer>.log` for a reviewer; a host-only folder no container can write, so an agent cannot forge it), which `werk logs [-f] <issue>` prints and follows and the dashboard's agents pane shows as its last tool; the `result` event gives the run's token usage (`usage.source` `stream`); the run's session id (`{session}`, or the first `session_id` of the stream) is recorded with the report. A build sent back by the gate, the reviewers or a branch-contents return, and a build after `werk resume`, continues that session with `model_resume` and a brief saying why its prompt file changed; so does the one rerun of an agent whose result file was rejected, with the rejection in its brief. Without a recorded session or `model_resume` the agent starts fresh. A builder that cannot go on without a person stops with `verdict` `blocked` and a question: the job goes to `needs-human` with that question as its reason (a host session watching `werk run` with Monitor on `werk log --since`, or `werk status --json`, sees it), and `werk resume <n> --answer "…"` continues the same builder session with the answer. werk also stops an agent on its own when its stream shows no event for `run.stall_minutes` (default 15), or the same tool call with the same arguments `run.loop_repeats` times in a row (default 5): it kills the agent (and its job container), journals `stopped` with the reason, and moves the job to `needs-human`; `werk resume <n>` then continues it. A `command` profile gets neither a live log nor these stops. A rejected result is rerun once; a second rejection leaves the action for a person (journaled as `abandoned`), except for an advisory reviewer, which `werk run` reports `--failed` so the round completes on the blocking reviewers. Use it unattended: cron, a server, CI, a machine without an agent session. Agents that run unattended need a permission mode that lets them run shell commands (see the `bypassPermissions` note under `[run]`), so they belong in a sandbox, container or CI runner. A profile with `sandbox = "<name>"` runs in an Apple `container` under `werk run` (a `model` profile needs `[run] model_command`; see [Sandboxes](#sandboxes)); `werk agent` runs one such action the same way for `/werk`, with the same code.

Each child's output goes to `<stage>.run.log` in the job's state folder; progress lines go to stderr, the summary to stdout.

Every progress line on stderr reads `HH:MM:SS  <subject>  <stage>  <text>`: local time, the job (`#7`, `W-7` for the files source, `routine <name>`, or `werk` for the driver's own lines such as `config reloaded`, `paused: …` or a warning), the stage or step (`build`, `review (code)`, `gate`, `pr`, `merge`, `done`; empty for the driver and routines) and what happened. The subject is padded to 6 characters and the stage to 14; a longer value is never cut. Besides the agents' and gates' own lines, the log says what `werk next` and `werk report` did during the run, from the journal entries appended since it started: `opened PR #305 <url>`, `marked PR #305 ready`, `merged PR #305` or `landed <commit> on <branch>`, a merge held for a person, a merge or landing refused, and the job ending `ready-to-merge → done` or `→ rejected`. A report line carries how long the action took and what it cost (`reported, now spec · 19s · $0.21`; no cost when the stream reported none), a gate line whether it passed and how long it took (`passed in 2m09s`), a check reviewer's `done` line the same (`done · passed in 3s`).

```
10:04:12  W-298   intake          started (model opus)
10:04:31  W-298   intake          reported, now spec · 19s · $0.21
10:09:12  W-298   gate            passed in 2m09s
10:09:15  W-298   pr              opened PR #305 fixture://pr/305
10:09:40  W-298   merge           merged PR #305
10:09:41  W-298   done            ready-to-merge → done
10:12:00  werk                    config reloaded
10:12:05  routine deps            filed W-310, W-311
```

Colour uses the terminal's own 16 palette colours, so its theme shows through: the time grey, the subject bold, agent stages bright blue, werk's steps cyan, passes and merges green, warnings yellow, failures and stops red, what needs a person bold magenta. There is none when stderr is not a terminal or `NO_COLOR` is set (also when `FORCE_COLOR` is set); `FORCE_COLOR=1` forces it on a pipe. The format is for people: `werk events --follow --json` stays the machine-readable form. `werk agent` prints its progress in the same format. Warnings that engine, exec, sandbox and routine code print themselves (`werk: warning: #76: after-update command failed: …`) keep their own form.

### When `werk run` exits

- Without `--once` it loops until `werk next` returns nothing, nothing it started still runs, and no job of its own waits on CI checks. While one does (`waiting_on = "checks"`), it asks `next` again every five minutes, since `next` is what merges. Jobs waiting on a person (spec approval, a merge, `needs-human`, `needs-info`) do not keep it running. It then prints one line per job it touched, each followed by its open findings, and exits.
- With `--once` it makes one pass: one `next`, starts everything returned, waits for those to finish (including one rerun after a rejected result), prints the summary and exits. It does not wait for CI checks.
- With `--watch` it does not exit when idle: see `--watch` below.

Exit codes: 0 normal end; 1 an action was given up (second rejection, except an advisory reviewer) or a step failed; 2 usage or config error (a `model` profile without `[run] model_command`, say), or another driver works the project (see One driver at a time); 130 or 143 after SIGINT or SIGTERM, which stop its agents. A later run picks up from werk's state.

Without `--watch`, `werk run` ends when nothing is left: to keep a project moving, schedule it, or run it with `--watch`.

### One driver at a time

Run one driver per project at a time. Each driver keeps its running set in its own process, so two overlapping `werk run`s, or `/werk loop` beside `werk run`, would start the same agent action twice. The **driver lock**, `.werk/state/driver.json`, prevents it:

- `werk run` takes it when it starts, under its pid (with `only` for `--only`), marks it seen at every pass, and removes it when it exits, after a signal too. While another live driver holds it, `werk run` exits 2 and names the holder (`another driver works this project: werk run (pid 4120) since 10:04, seen 10:20; …`).
- A session driver (`/werk loop`) has no process of its own: it runs `werk driver claim` before its loop and `werk driver release` after it. Each `werk next`, `werk started` and `werk report` marks a session lock seen. A second claim refuses while the session lock is live; `werk driver claim --force` replaces it.
- `werk driver start` refuses (exit 2) while any live driver holds the lock, and otherwise starts `werk run --watch`, which takes it.
- `werk next` refuses (exit 2) while a live `werk run` of another process holds the lock, so a session loop cannot start beside it.
- A stale lock is taken over, and the taker says so on stderr (`took over the driver lock of …`): a `werk run` whose pid is gone, a session lock nothing marked seen for two hours, or a file that does not parse.

`werk driver status [--json]` names the holder, since when and when it was last seen (`, not running` or `, stale` when it no longer counts), and, while it is live, the actions the journal shows running; `werk status` ends with the same `driver:` line, and the dashboard and factory headers show `▶ werk run`, `▶ session` or `driver gone` while there is a lock. The schedules below cannot overlap either.

### From cron

```cron
*/15 * * * * flock -n /tmp/myproject-werk.lock werk run -C /srv/myproject >> /var/log/myproject-werk.log 2>&1
```

`flock -n` skips the tick while the last run still holds the lock. `flock` is util-linux; on macOS it is a Homebrew package, or use launchd. Cron's environment is bare: `werk`, `node`, `gh`, `git` and the agent CLIs must be on cron's `PATH` (set `PATH=` at the top of the crontab), and `gh` needs auth available to that user, e.g. `GH_TOKEN`.

### As a service

A systemd `oneshot` service and a timer whose interval counts from the end of the last run, so runs never overlap:

```ini
# /etc/systemd/system/myproject-werk.service
[Unit]
Description=werk run for myproject

[Service]
Type=oneshot
WorkingDirectory=/srv/myproject
EnvironmentFile=/etc/myproject-werk.env
ExecStart=/usr/local/bin/werk run

# /etc/systemd/system/myproject-werk.timer
[Unit]
Description=werk run for myproject, 15 minutes after the last run ended

[Timer]
OnBootSec=1min
OnUnitInactiveSec=15min

[Install]
WantedBy=timers.target
```

The environment file sets `PATH=...` and `GH_TOKEN=...`. `systemctl stop` sends SIGTERM, which `werk run` handles: its agents stop, it exits 143, and the next run picks up. On macOS, a launchd agent with `StartInterval` does not start a second copy while one runs.

### `--watch`

`werk run --watch` stays up, for a terminal that stays open (a pane beside the chat that steers it) or a service that restarts it:

- Idle (no action, nothing running), it waits `[run] poll` (default `2m`) and asks `next` again. While agents run, it also asks again every `poll`, so a new issue starts as soon as a slot is free. When the source has a local folder (the files source's `.werk/issues/`, the fixture's issues), a change in it wakes the watcher at once. The watcher creates that folder when it is missing, so a fresh project is watched from the start.
- A failed action (an exec action that exits with a werk error, a report that fails on GitHub or git) is tried again after a backoff: 1 minute, then doubling, at most `[run] max_backoff` (default `30m`); a success resets it. A failing `werk next` backs off the same way; a usage or config error still ends the watcher (exit 2).
- An action rejected twice is left for a person as in any run, but only until its job changes: a transition or `werk spec edit` starts it again.
- It reloads `.werk/config.toml`, `config.local.toml` and the routines on each idle wake; an edit that does not load (a routine file included) keeps the last config and says so once. Changes apply to the actions it starts from then on. `[run] notify` is read afresh for each batch, so one added while the watcher is busy takes effect at once.
- What needs a person goes to `[run] notify` as it happens; `werk events` shows it and the rest, and `werk events --follow` keeps printing.
- `[routines] per_run` counts per local day, not per run.
- When werk's own code changes on disk (a merge rebuilt it through `merge.after_update`, an install), it restarts itself in place once idle: same pid, same driver lock, the same arguments.
- `werk driver pause` and `resume` reach it at once (it watches its lock), as does `werk driver stop`, after which it waits for what runs and exits 0, or 1 while an action or `next` still fails (waits out its backoff); failures it recovered from do not count.
- It exits only on `werk driver stop`, SIGINT or SIGTERM (130 or 143, printing the summary of the jobs it touched) or a fatal error. With `--only <issue>` it exits 0 once that job is `done` or `rejected` (or dropped after it was claimed). `--watch` and `--once` do not go together.

The driver lock names it `werk run --watch`; the dashboard and factory headers show `▶ watching`.

As a service that restarts it, on macOS a launchd agent with `KeepAlive` (`~/Library/LaunchAgents/de.example.myproject-werk.plist`, loaded with `launchctl bootstrap gui/$(id -u) <plist>`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>de.example.myproject-werk</string>
  <key>ProgramArguments</key><array><string>/opt/homebrew/bin/werk</string><string>-C</string><string>/Users/me/projects/myproject</string><string>run</string><string>--watch</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardErrorPath</key><string>/Users/me/Library/Logs/myproject-werk.log</string>
</dict>
</plist>
```

`SuccessfulExit` false restarts it after a crash or a signal but not after `werk driver stop` (exit 0). A restart finds its own stale lock and takes it over. With systemd, the same is a `simple` service with `ExecStart=/usr/local/bin/werk run --watch` and `Restart=on-failure`.

### `--once`

Use `--once` in a CI job or any scheduler with a time limit, and to try a config by hand. Without it, the run also waits for CI checks of PRs werk merges itself (`merge.auto`), which can take a while.

## Run

Move issues to the board's ready column, then run `/werk` in the project (`/werk 42` for one issue): it starts `werk run --watch` beside the chat and tells you what needs you. `/werk loop` drives from the session instead, until nothing is left to do. Jobs waiting on a person (spec approval, a merge, `needs-human`) wait in werk's state, and the next run picks up every job where it stands, also after the driver was killed.

To run without a session, use `werk run` (`werk run --only 42` for one issue); see [Drivers](#drivers).

| Command | Does |
|---|---|
| `werk doctor` | Checks config, profiles, check command, prompts, runner, gitignore, repo git config (see Git and the agents), and `gh` auth and repo only with a `github-project` source or `merge.via = "pr"` (the `project` scope only for the board), and the board; with `merge.via = "local"` and `push = "main"` a dry-run push to `origin`, and a warning when `commit.gpgsign` is set but signing fails without a terminal; names every failure. Warns (`!`, exit code unchanged) about a reviewer flag with no meaning, and about a `conventions` file missing from the main checkout. For each sandbox a profile uses (see Sandboxes), it also checks the `container` CLI and system, the image, the Claude token (`CLAUDE_CODE_OAUTH_TOKEN`, else the `werk login` file; it says which it found) and the mount paths, and warns about an `env` name that is unset or a credential, and about more than 50,000 tracked files. It lists each host process listening on all interfaces (a `host port` warning with its command, pid and port, to bind to `127.0.0.1`; none when none listen) and warns with `host ports` when it cannot list them (`lsof` missing or failing). It also warns about a sandboxed `model` profile with no `[run] model_command` (it cannot run sandboxed), and, when `model_command` is set, about one without `stream-json` (`run model_command stream`: no live log, stall or loop detection) and one without `{session}` (`run model_command session`: returns start fresh). It lists orphaned sandbox containers (a one-shot left behind, or a job container whose job has no state or is `done` or `rejected`) and the job networks of such jobs as a warning with the `container delete --force` and `container network delete` fixes. |
| `werk next [--only <issue>] [--no-routines] [--run-start <time>]` | An agent action whose profile has `sandbox` comes out as `kind: "exec"` with `command` `werk -C <root> agent <n>` (`--reviewer <name>` for a review) and `cwd` the main checkout, without an `agent` field, so a session driver runs it like a gate: always for a `command` profile, for a `model` profile only with `[run] model_command` (without it the action stays `kind: "agent"` with `agent.sandbox`, which a driver must not start on the host; `werk doctor` warns). It leaves the prompt file of an action a live `werk agent` runs alone, and that of an action the journal says runs unless it is no longer a regular file: then it gives the job up (`needs-human`). Reconciles with the board and PR states (a `needs-human` card moved back to `ready` is resumed like `werk resume`; a job in `needs-info`, `spec-review` or `needs-human` without a PR whose issue is closed is ended: `done` when closed as completed, otherwise `rejected`), claims ready issues up to free slots, fetches `origin/<base>` (once) before it hands out an intake or spec action, prints the ready actions. Reconciling a merged PR (one werk merged or a person did) fast-forwards the main checkout as described under `ready-to-merge`. It merges at most one PR per pass (`merge.auto`), and only one the gate passed on at the current base with no held paths (see `ready-to-merge` and Merge hold). After that merge it rebases and gates at most one behind job, the one waiting longest, and none while another job is in `gate` after a behind return. An issue whose body says `Depends on #N` (several numbers may follow one phrase) is not claimed while any such issue is open or cannot be fetched; it stays `ready`, holds no slot, and `werk log` shows `waiting on #N`. With `limits.awaiting_review` set, no issue is claimed (fresh, restarted or back from `needs-info`) while that many jobs wait in `ready-to-merge` for a person to merge (those werk merges itself under `merge.auto` do not count, and a held job does, see Merge hold; a PR merged or closed in the same pass frees its place); the issue stays `ready`, and `werk log` shows one `waiting on #12, #15: limits.awaiting_review (2) reached, PRs wait for a person`. Every action carries `return`, why the stage runs again (`gate`, `review`, `conflict`, `behind`, `carried`, `repro`, `mutation`, `answer`, `round`, `rebased`) or `null` (`review`: reviewers asked for changes, or for their `should` findings to be fixed); a driver that continues an earlier agent adds a sentence naming it to the brief, so the agent re-reads its prompt file. With no issue action, no job waiting on checks, and neither `--only` nor `--no-routines`, it also hands out due [routines](#routines); `--run-start` (an ISO time, when your run began) makes `[routines] per_run` count what that run started. A GitHub step that fails mid-transition is retried and ends its message as `werk report` describes (`state_changed` with `--json`). |
| `werk routines [show <name>] [--json]` | Lists the routines (see [Routines](#routines)): name, origin (`project`, `built-in`, `built-in, overridden`), kind (`agent <profile>` or `command`), `every`, state (`on`, `running`, or `off: <reason>`), the last attempt's time or `never`, whether it is due, and the numbers of its open issues (`unknown` when the source lookup fails). `show <name>` prints the effective file as it is. |
| `werk routine run <name> [--dry-run]` | Runs one routine now, due or not: an agent routine as `werk run` would, a command routine's command, then files what it proposed. Exit 0 when it ran (filed or noop), 1 when the routine failed (journaled `abandoned`), 2 for a werk error (unknown or off routine, an attempt already running). `--dry-run` journals nothing and creates nothing: a command routine says what it would file and skip, an agent routine prints the prompt. `--attempt <id>` is how `werk next` hands a routine out; use it only with that id. |
| `werk login [--remove]` | Saves the Claude token sandboxed agents log in with (create one with `claude setup-token`) in `$XDG_CONFIG_HOME/werk/claude-token` (absolute `XDG_CONFIG_HOME`, else `~/.config/werk/claude-token`, also on macOS). Reads all of stdin when it is not a terminal, else prompts on stderr and reads one line without echo. The token must be one line without whitespace or control characters, else exit 2 and nothing is written. The folder is made `0700` (a wider one is narrowed; a folder that is a link or not yours is refused), the file is written to a temp file created with mode `0600` and renamed over the old one (a link planted at the target is replaced, not followed). Prints `saved the Claude token to <path>`. `--remove` deletes the file (`removed <path>`, or `no token saved at <path>`; exit 0 either way). Works outside a project. The token is never printed, journaled or put on an argv. See [Sandboxes](#sandboxes). |
| `werk sandbox build [<name>]` | Builds werk's base image (`werk-base`) and then the image of each `[sandboxes.<name>]` (or only `<name>`) with Apple `container`, passing the host's UID and GID; stops the BuildKit VM afterwards, also when a build failed. Build output goes to stderr as it comes. Exit 1 when `container` is missing, a Containerfile is missing or a build fails (nothing after the failing build runs); 2 for no `[sandboxes]`, an unknown name, or when run as root (uid or gid 0). See [Sandboxes](#sandboxes). |
| `werk run [--only <issue>] [--once \| --watch] [--no-routines]` | Runs the driver loop without an agent session (see Drivers; `--watch` stays up, see `--watch` there); `model` profiles, builds included, need `[run] model_command`; a sandboxed profile (`command`, or `model` with `model_command`) runs in its container; a model agent that stalls or loops is stopped and its job goes to `needs-human`; on SIGINT or SIGTERM the containers it used are removed before it exits. Prints one line per job it touched, followed by its open findings, on stdout; its progress log, one timestamped line per step, goes to stderr (see Drivers). It starts routines like `werk next` (none with `--once`, `--only` or `--no-routines`). |
| `werk agent <subject> [--reviewer <name>]` | Runs the one sandboxed agent action of the job (the stage's, or `--reviewer`'s) the way `werk run` does, with the same code, then journals `started` and reports it itself (`werk report` semantics): `build` and `review` in the job container, `intake` and `spec` in a one-shot container; a `model` profile needs `[run] model_command`; a stall or loop stop (`run.stall_minutes`, `run.loop_repeats`) moves the job to `needs-human` before the container is removed; a rejected result is rerun once and a second rejection is left for a person (an advisory reviewer is reported `--failed`). `werk next` hands it out as an `exec` action; run it from there, not with `werk started` or `werk report`. Prints what `werk report` prints for that report (`issue`, `stage`, `waiting_for`, `counted`), or `{ issue, stage }` when the job moved on (a reviewer whose result the closing round already used is not moved: it is reported with `counted: true`, journaled with its session and usage; otherwise stopped, dropped, resumed by someone else; it checks this again, under the job's lock, right before it starts or reruns the agent and after waiting for another process's container start, and starts nothing then, with no refusal); progress goes to stderr in the format of `werk run` (see Drivers). Exit 0: reported (also a review that waits for others, a counted one, an advisory reviewer reported failed), stopped, or the job moved on; 1: a sandbox refusal (`sandbox <name>: <reason>`, nothing journaled as `started`), a step failed (GitHub, git, the prompt append) or the agent's prompt was swapped for a link; 2: a usage error (no job, not in `intake`, `spec`, `build` or `review`, `--reviewer` missing, unknown or outside review, a check reviewer, a profile without `sandbox`, a model profile without `model_command`; a usage error leaves the prompt file alone), a result rejected twice and left for a person, a valid result whose report was refused (another reviewer's file is invalid), or the action is already run by another live `werk agent`, or another `werk agent` is claiming it at the same moment (nothing started). SIGINT or SIGTERM kills the agent, reports nothing and exits 130 or 143. A GitHub step that fails mid-transition is retried and ends its message as `werk report` describes (`state_changed` with `--json`). |
| `werk started <subject> [--reviewer <name>] [--session <handle>]` | The driver says it started an agent action; journals it, and `werk next` leaves that agent's prompt file alone until it is reported. A `<subject>` is an issue (`12`, `#12`, `W-12`) or `routine:<name>` (lowercase letters, digits and `-`, up to 64); see [Routines](#routines). `log` and `logs` read a routine's journal too. |
| `werk logs [-f\|--follow] <subject> [--stage <key>]` | Prints the readable live log `werk run` or `werk agent` wrote for a model agent. `<key>` is `intake`, `spec`, `build` or `review.<reviewer>`; without `--stage`, the stage and reviewer of the issue's latest `started` entry. Exit 2 when no agent has run, the key is not valid, or there is no log and the action is not running. With `-f` it keeps printing new lines until the action is no longer running (SIGINT ends it with 0). No `--json`. |
| `werk report <subject> [--reviewer <name> [--failed]] [--session <handle>] [--tokens <n>]` | Validates the stage's result file and transitions; an invalid result exits 2 and changes nothing, and so does a `done` build back from a conflict or a behind return while the branch does not contain `origin/<base>` and werk's own `git rebase origin/<base>` of it conflicts or fails (werk fetches the base first and rebases cleanly when it can, then accepts the report; otherwise the message tells the builder to rebase). In `review`, `--reviewer <name>` also exits 2 when that reviewer's own result file is missing (other reviewers' missing files are waited for). `--reviewer <name> --failed` records that an advisory reviewer could not deliver a result this round (crash, no result file, a second invalid one): the round no longer waits for it, nothing is posted for it; it exits 2 for a blocking reviewer, a reviewer not in the round, or outside `review`. A `session` in the result file (a command's handle for `resume`) is stored like `--session`, which wins. A `--reviewer` report whose result the closing round already used (another reviewer's report closed the round first) exits 0 with `counted: true` and journals the run, whatever stage the round moved the job to (`ready-to-merge`, back to `build`, `needs-human`); nothing else changes. If the action's prompt file is not a regular file (the agent replaced it), `werk report` exits 1 without reading the result: it journals `abandoned` and the job stays in its stage, for `werk next` to move to `needs-human`; this does not apply to `--failed`, check reviewers or a report for the whole review round. A review report (any `--reviewer`, the whole round, or a check's) also gives up every other agent reviewer whose prompt file is not a regular file: `abandoned` journaled, its result not read, and the round waits for it; then `werk next` moves the job to `needs-human`.  Every `gh` call werk makes is retried twice (after 1 s, then 3 s) when its stderr shows a network error or an HTTP 5xx (connection timeout, reset, refused, DNS, `unexpected EOF`); a call that creates something (`gh pr create`, `gh issue create`, a comment) is retried only on an error that shows the request was never sent (dial, DNS, TLS handshake), so a retry never files a second PR, issue or comment; `git` calls are not retried; each retry prints a warning to stderr. When a step still fails, exit 1 and the message ends with what happened to the job: `; issue <ref> is still in <stage>: nothing was saved, so running the same command again retries it (effects that already ran run again)` for a failure before the job was saved (an effect such as `pr-ready`), or `; issue <ref> already moved to <stage>: do not report it again; the board status and sticky comment are set again at its next transition` for a failure of the board status or sticky comment after it. With `--json` the error is `{ error, state_changed }`, `state_changed` false or true. The same holds for every command that transitions a job (`werk next`, `gate`, `stop`, `resume`, `agent`). Journals the run's token usage (see Token usage). |
| `werk gate <issue>` | First rebases the branch onto `origin/<base>` when it does not contain it (when the rebase conflicts it is aborted and the check runs on the branch as built), then runs the check in the job's worktree (for a sandboxed job: in the job container, started first if need be) and transitions. When the check passed and `verify.repro` applies (see Verify), it then runs the reproduction check; with `--json`, `pass` is false and `repro` holds the reason when that failed, and the job is already back in `build`. When the check and the reproduction check passed and `verify.mutation` applies, it then runs mutation testing; with `--json`, `pass` is false and `mutation` holds a one-line string when mutants survived (the job is back in `build`) or the run failed (the job is in `needs-human`). A GitHub step that fails mid-transition is retried and ends its message as `werk report` describes (`state_changed` with `--json`). |
| `werk check <issue> --reviewer <name>` | Runs a check reviewer's command in the job's worktree (for a sandboxed job: in the job container, without host tools or credentials; timeout, journaled with its time, log in `.werk/state/<issue>/check.<name>.log`) and reports its review: exit 0 approves, anything else is a `changes` review whose finding is the command's trimmed output. Exit 0 when the check passed, 1 when it failed, 2 for a usage error (not in review, not a check reviewer, not in this round). `werk next` hands it out as an `exec` action, so it works the same under `/werk` and `werk run`. |
| `werk events [--follow \| --wait] [--since <duration\|time>] [--needs-you] [--json]` | What a person watching werk cares about, one line each, from the journal and the driver log (`.werk/state/driver.jsonl`, where `werk run` notes that it started, paused, resumed, is stopping, stopped, restarts, cannot load its config, or crashed): claims, jobs in `needs-human` (with the reason and the command to answer: `werk resume <n> --answer "…"` after a build, else `werk resume <n>`), `needs-info`, a spec to approve, a PR ready to merge (needing you unless `merge.auto` lets werk merge it), a held merge, an action rejected twice, `done`, `rejected`, a routine's filing. Each event has `needs_you`, and its text stands on its own, so an agent woken by it needs no other context. `--needs-you` keeps only those. `--since` keeps those strictly after that time, so the last event's `at` re-arms a wait without a repeat. `--follow` keeps printing new events (JSON lines with `--json`); `--wait` waits for the next one, prints it with any that land within 200 ms, and exits 0. Without `--follow` or `--wait`, `--json` prints an array. |
| `werk driver status\|claim [--force]\|release\|start [--only <issue>]\|pause\|resume\|stop [--now]` | The driver lock (see One driver at a time): `start` starts `werk run --watch [--only <issue>]` so it outlives the command (detached, output appended to `.werk/state/watch.log`; or through `[run] launch`), waits up to 30 s until it holds the lock and prints the `status` line (`--json`: `{driver}`); exit 0 when it does, 1 when `launch` fails or the watcher does not take the lock in time (the message names where its output is), 2 while another live driver holds the lock. `status` names the driver working the project, since when, last seen, `paused` or `stopping`, and its running actions (`--json`: `{driver, running}`, `driver` null without a lock, with `live`). `claim` and `release` are for a session driver at the start and end of its loop; `claim` exits 2 while another live driver holds the lock, unless `--force`. `pause` makes the driver claim no ready issue and start no routine, while the jobs it already claimed go on, until `resume`; a restarted watcher stays paused. `stop` makes a `werk run` start nothing more, wait for what runs (and report it), then exit 0; `stop --now` sends it SIGTERM, which stops its agents (exit 143). A session driver cannot be stopped from outside. All three exit 2 when no live driver holds the lock. |
| `werk status [--all] [--since <duration\|time\|last-routine:<name>>]` | Jobs in progress (`--all`: finished ones too; `--since`: only jobs with a journal entry at or after that time, a duration like `1h`, a date like `2026-12-12`, a date-time like `2026-12-12T21:04` or `2026-12-12 21:04:05`, or one with `Z` or an offset like `2026-12-12T09:30:00Z`; without an offset it is local time; or `last-routine:<name>`, see `werk log`): stage, since when (`since`), counters (the text row of a done job leaves them out; they stay in `--json`), worktree, PR, and what each waits for, as text (`waiting_for`; a held job names the jobs it waits for and the overlapping files) and as one of `agent`, `gate`, `checks`, `person`, `slot` (`waiting_on`), and the `should` findings of approving blocking reviewers (`findings`; one a later build addressed, as the gate judges it, is dropped), followed by the blocking reviewers' findings outside the diff, marked `outside_diff: true` (a reviewer's next round replaces them; a build does not drop them). When `limits.awaiting_review` is reached, the text output ends with `claiming paused: 2 PRs wait for a person (#12, #15), limits.awaiting_review = 2` (`--json` stays an array of jobs). When [routines](#routines) are due, the text output's last line, also with no jobs, is `routines: 2 due (deps, flaky-tests)` (names sorted; an off routine, a running one and one not yet due never count; no source call, `--since` and `--all` do not affect it; `--json` is unchanged). While there is a driver lock, the text output ends with `driver: werk run (pid 4120) since 10:04, seen 10:20`. |
| `werk resume <issue> [--answer <text>]` | Takes a job out of `needs-human`, counters reset. `--answer` (only for a job that left `build`, which includes one stopped by the review-round limit or a repeated must; resuming such a job goes to `build` with the last round's findings) is the person's answer to the question the builder stopped with: the build prompt carries the question, the answer and the feedback the builder was working from (findings, gate log, conflict or behind return), and `werk run` continues the builder's session with it. A result file the agent wrote while the job waited is kept, so the next `werk next` hands the action out with it present and the driver reports it instead of rerunning the agent; older result files are removed. A GitHub step that fails mid-transition is retried and ends its message as `werk report` describes (`state_changed` with `--json`). |
| `werk approve <issue>` | `merge.via = "local"` only: a person approves the gated commit of a job in `ready-to-merge`, then werk lands it as auto-merge does, adding `Approved-by: <by>` to the commit trailers. Refuses (exit 2, nothing changed or journaled) with `merge.via = "pr"` (merge or close the PR on GitHub), outside `ready-to-merge`, or without a gated commit. The approver is `git config user.name` in the main checkout, else the login name. Under the job's lock the job takes the `approve` event (it stays in `ready-to-merge` with `approval = { by, head }`, `head` being `gated.head`), `werk log` shows `approved by <by> at <head>`, and the job is landed at once by the code `werk next` uses: a branch behind the base, or a gate record that does not match, lands nothing (approve does not rebase; the next pass's behind queue rebases and gates it); a waiting main checkout journals `land waiting` and a later pass lands it; a moved base journals `land refused` and the job is rebased and gated; a diverged base sends it to `needs-human`, and `werk resume` returns it with the approval intact. An approval names that commit only: a later rebase or build that gates a different head needs a new approval. Prints `{ issue, stage, by, head }` plus `commit` (when `done`) or `waiting_for` (when still in `ready-to-merge`). |
| `werk reject <issue> [--reason <text>]` | `merge.via = "local"` only: sends a job in `ready-to-merge` to `needs-human` with `rejected by <by>[: <reason>]`, and drops its approval; worktree and branch stay. `werk resume` returns it to `ready-to-merge`, `werk drop` removes it. The same refusals as `werk approve` (no gated commit is needed), and an empty or blank `--reason` (exit 2). Prints `{ issue, stage }`. |
| `werk spec edit <issue> [--file <path>]` | Replaces the job's stored spec (`.werk/state/<n>/spec.md`) with the contents of `--file`, or with what `$VISUAL`, else `$EDITOR`, else `vi` leaves in a temporary copy of the current spec outside `.werk/state` (an editor that exits non-zero or is killed is an error and nothing changes). Accepts a job in any stage that has a spec, held jobs included; refuses with exit 2 a job that does not exist, one in `done` or `rejected`, one without a `spec.md` yet (still in `ready`, `intake` or `spec`, or in `needs-human` before its spec was written), and an empty spec (blank after `trim()`). A `spec.md` that is a link is refused with exit 1, naming its path. A spec equal to the current one writes, journals and posts nothing (`spec unchanged`, exit 0). Otherwise it writes the file under the job lock, journals `spec-edited` (`werk log` shows `spec edited (<path>)`), and posts the new spec on the issue as a comment that starts `**werk** · spec edited with \`werk spec edit\`; this replaces the earlier spec.` (a failing post exits 1 with the spec already written, no rollback). The stage, counters, `files`, `held`, feedback and sessions stay as they are: no transition, no status change, no sticky rewrite, and `files` is not re-derived. The next build and review prompts werk writes carry the new spec; a prompt already written for a running action is not rewritten, so a builder or reviewer that is running keeps the spec it started with. |
| `werk drop <issue> [--dry-run]` | Removes the job's sandbox container, volume and env files (when a profile has a sandbox; `--dry-run` lists `remove container werk-<repo>-<n>`), then the worktree and state; leaves the issue, PR and branch alone. |
| `werk issue new "<title>" [--ready] [--label <l>]… [--no-edit]` | Files source only (see Files source): creates `.werk/issues/<n>-<slug>.md` with `<n>` the highest number of an issue file or a log plus 1 (under `.werk/state/issues.lock`), `status: backlog` (`ready` with `--ready`), `labels: [a, b]` (repeated labels once; a label must be non-blank and free of `,`, `[`, `]`, quotes and newlines), `created`, `author` (`git config user.name`, else the login name) and `# <title>`. Prints `W-<n> <path>` (`--json`: `{ number, id, path }`), then opens `$VISUAL`, else `$EDITOR`, else `vi` on the file (`sh -c '<editor> "$1"'`) unless `--no-edit`, and checks that the file still parses. |
| `werk issue list [--status <s>] [--label <l>]… [--json]` | Files source only. Without `--status`, the open issues (everything but `done` and `rejected`, `backlog` included), the set and order `FilesSource.open()` gives; with `--status <s>` every issue with that status, closed ones too. Every `--label` must be on the issue. One line each, `W-<n>  <status>  [<labels>]  <title>`, or `no issues`. `--json`: `{ number, id, title, status, labels }` with `status` null for `backlog`. A file that does not parse fails the command, naming it. |
| `werk issue show <id> [--json]` | Files source only. Prints the issue file as it is (also when its frontmatter is invalid), then, when `<n>.log.md` exists, a blank line, `── <n>.log.md ──`, a blank line and the log. `--json`: `{ number, id, path, text, log_path, log }`, the last two null without a log. |
| `werk issue move <id> <status>` | Files source only. Sets `backlog`, `ready`, `approved`, `done` or `rejected` (`done` and `rejected` as `close` with `completed` and `not_planned`). Dashes work for underscores. `in_progress`, `needs_info`, `spec_review`, `needs_human` and `ready_to_merge` are set by werk and refused (exit 2, nothing written). Rewrites only the `status:` and `closed_as:` lines, as werk does itself; nothing is written when the status is already the target. Prints `W-<n>: <old> → <new>` or `W-<n>: already <status>`; `--json`: `{ number, id, from, to }`. Touches neither `.werk/state/` nor the journal: werk sees the change at its next reconcile, like a moved board card (`ready` resumes a `needs-human` job, `approved` approves a spec). |
| `werk issue close <id> [--as completed\|not_planned\|duplicate]` | Files source only. `completed` (the default) sets `status: done`, `not_planned` and `duplicate` set `status: rejected`; `closed_as` is set to the value, replacing an existing one. Same guarantees as `move`; prints `W-<n>: <old> → done (completed)`; `--json`: `{ number, id, from, to, closed_as }`. |
| `werk issue edit <id>` | Files source only. Opens the editor on the issue file (not the log), then checks that it still parses: if not, `werk: <file>: <problem>; fix it with werk issue edit W-<n>`, exit 1, the file kept. An editor that exits non-zero gives exit 1 (`editor exited with <code>`). |
| `werk issue import --from github [--status <s>]… [--owner <login> --project <n> [--status-field <name>]] [--dry-run]` | Moves the open issues of a GitHub project board into `.werk/issues/` (see Files source, "Switching from a board"). Works with any `[source]`: without `--owner`/`--project` it reads the configured `github-project` (or `fixture`); with `[source] kind = "files"` those flags are required (exit 2 otherwise). `--status` (repeatable; werk's statuses and `backlog`) keeps only items with that mapped status. With flags a board option maps to the werk status whose name it equals after lowercasing and turning each run of non-alphanumerics into `_` (`Ready to merge` → `ready_to_merge`); no match, or no status, is `backlog`. Per issue it writes `<n>-<slug>.md` (status, labels, `created`, `author`, `closed_as` for `done`/`rejected`, `imported_from: <issue URL>`, title, body verbatim) and, with comments or a sticky, `<n>.log.md` (sticky section first, then the comments oldest first). Keeps the GitHub number when no local issue file or log has it, else takes one above the highest of the local issue files and logs, the open board items and `.werk/state/` jobs, under `.werk/state/issues.lock`. Skips, without failing: an issue already imported (its URL is an `imported_from`), an issue with a running job (`finish it or run werk drop <n> first`; only when the board is the configured `[source]`), an issue with a label a flow list cannot hold. Prints `#42 → W-42 <file> (<status>)` (a renumbered one adds `(W-42 is taken)`), skip lines and `imported 3, skipped 2`; `--dry-run` writes nothing (no directory, no lock) and prints `would write` lines and `would import 3, skipped 2`. `--json`: `{ dry_run, imported: [{ from, url, number, file, status, renumbered }], skipped: [{ from, reason }] }`. Only reads GitHub; `#N` references in bodies are not rewritten. Exit 1 when reading the board or writing fails (files written so far stay; a rerun skips them). |
| `werk log [<subject>] [--since <duration\|time\|last-routine:<name>>] [--stats]` | The journal, oldest first: claims, issues held back by a dependency or by `limits.awaiting_review`, and jobs held back by overlapping files (`waiting`), transitions, effects (push, PR, merge, worktrees), agent starts and reports, gate runs, reproduction checks (`repro`), mutation runs (`mutation`), CI checks seen while waiting to merge, every review finding (`finding`: sent to the builder, or left on the PR), merges GitHub refused because the PR head moved after the gate (`merge-refused`), refusals to run git (`git-config`), and agents werk stopped for stalling or looping (`stopped`). `--stats`: time per stage, builds, gate runs, review rounds and tokens per job, tokens per stage and per model, review findings per reviewer and severity (addressed, not addressed, unknown, outside diff), merged jobs by review rounds and by gate runs with how many needed a later fix (`fixed later`: a `Revert` commit on `origin/<default>` names the job's PR as `#<pr>`, or an issue or PR created after the merge, other than the job's own PR, says `Fixes #N` or `Follow-up to #N` for the job's issue or PR; `--json` lists each with why under `outcomes.fixed`), merges per day. A `recurring` section (also in `--json`) shows themes coming back: `files` (findings per file: `jobs` distinct issues with a finding on it, `issues`, and every `finding` with issue, reviewer, severity and summary), `lanes` (the same per reviewer, across files) and `failures` (jobs whose `gate`, or whose check reviewer, failed more than once, with the count); the text prints rows of 2 jobs or more, `--json` all rows, and `--since` and `<issue>` scope it like the rest. `--since` takes a duration (`90s`, `20m`, `1h`), a date (`2026-12-12`, local midnight), a date-time with `T` or a space as printed here (`2026-12-12T21:04`, `2026-12-12 22:15:13`), or one with `Z` or an offset (`2026-12-12T09:30:00Z`); without an offset it is local time. `--since last-routine:<name>` is the time the `started` line of that routine's newest attempt that ended with a valid report was journaled, so a running, failed or abandoned attempt does not move it; everything when there is none; a name that is no routine (on or off) is a usage error. `werk status --since` takes the same forms. Without a `<subject>`, `--stats` ends with a `Routines` section: one entry per routine that is on and per off routine with an attempt, sorted by name, joined with `; `, e.g. `deps 3d ago, filed 1 (2 open); flaky-tests 9d ago, noop; lint never`: the age of its last attempt (`45m`, `5h`, `3d`), how it went (`filed <k>`, `noop`, `failed`, `running`), `(<n> open)` for its open issues (`(open unknown)` when the source lookup fails) and `, off` for an off routine. `--json` has the same rows under `routines` (`name`, `last_attempt`, `outcome`, `filed`, `error`, `off`, `open`); both read the whole journal, not `--since`. |
| `werk dashboard [<dir>...]` | Live in the terminal, each section under its title, without borders: in a terminal 40 rows or taller, tiles on top (jobs in progress, merged today, lead time, tokens today, gate pass rate, each in big digits with its change and history); jobs (row colour says who acts next: an agent, werk or a person; a row lights up when its job moves), the board's stages, the last day's moves (two hours a bar), running agents with their model, run time against the stage's usual time (a `▲` once past it) and last tool call, and the journal. Enter or a click shows a job's detail with its spec rendered, `o` opens its PR, `l` its gate log, `/` filters jobs and log, `s` shows stats (time per stage, activity, merges, and a `Routines` line as in `werk log --stats`, refreshed every 30 s with the PR checks; the line shows only once a refresh has reached the source, and a failed refresh keeps the last good line), `f` finished jobs, `?` the keys; the wheel scrolls. With folders (`werk dashboard ~/projects/*`), a tab for each that has `.werk/config.toml`, switched with `[` `]` or `1`–`9`. Read-only. |
| `werk factory [<dir>...] [--print [--width <cols>]]` | The pipeline drawn from the config on a grid of even rows and aligned columns: board → intake → spec (→ spec review) → build → gate → a box per reviewer (an advisory reviewer's box says `advisory`) → merge → done, with a side lane for jobs waiting on you, each naming what unblocks it (one quiet line when none waits). Each agent box names its profile and model, or its command; the card's title row carries the driver and `concurrency`, and against its right edge the legend of profile colours. A box is grey while idle; with a job in it, it takes its profile's colour, cyan where werk acts (the gate, a merge werk makes, a check reviewer) and magenta where it waits on you, as the dashboard colours its rows. On top, live: jobs in their stage's box, running agents with time and a bar against the stage's usual time (a `▲` after it once past), this round's reviewers lit, the gate's last runs, what a PR in merge waits on (its checks, `✓ pass`, `◌ wait` or `✗ fail`, or `you`), and the latest journal lines. Setup that does not change during a run (a reviewer's triggers and high-risk profile, the gate command, the runner) is in the box's detail. A job that changes stage travels along the connectors, and boxes with an agent at work pulse. Above it, the dashboard's header row (project, counts, the last day's activity, who acts in which colour). A click on a box, or `tab`/`shift+tab` to it and `enter`, shows its setup and record (profile, triggers, usual time, tokens a run, who is in it); the focused box has a `▸` before its title and `esc` drops the focus. A click on a job shows its detail, where `t` traces its way through the pipeline with the time it spent in each box. From 40 rows, the dashboard's tiles sit on top, one over each column of the grid. `?` lists the keys and colours. `--print` writes it once as plain text. With folders, like the dashboard, a tab for each that has `.werk/config.toml` (with `--print`, a section each). Read-only. |

All take `--json` and `-C <dir>`. werk finds the project from `-C <dir>` or the working directory: the nearest folder upwards with `.werk/config.toml`, and from inside a job's worktree (a linked git worktree), the main checkout. The journal is `.werk/state/journal.jsonl`, one JSON object per line, only ever appended. Exit codes: 0 done, 1 a step failed, 2 usage or an invalid result.

### Watching it work

`werk dashboard` and `werk factory` show a run while `/werk` or `werk run` works; both only read werk's state and journal, so they run in any terminal beside it and change nothing. The factory view draws the pipeline from `.werk/config.toml`, here a project with spec approval and four reviewers, during a run: a spec waits for approval, one builder runs, the security reviewer runs while `code` has reported, a PR waits for its checks, two jobs wait on a person. The stages sit on a grid, as CI pipeline graphs draw them: the rows split the stages evenly and the columns line up from row to row. `werk factory --print --width 120` gives the same as text:

```text
   Pipeline /werk · concurrency 2                                        ■ fast haiku   ■ strong opus   ■ codex codex

    ╭─ board ───────────╮             ╭─ intake ──────────╮             ╭─ spec ────────────╮
    │ fixture fixture   │────────────▶│ fast · haiku      │────────────▶│ strong · opus     │
    ╰───────────────────╯             │ #10 ◌ queued      │             │ #11 ◌ queued      │
                                      ╰───────────────────╯             ╰───────────────────╯
                                                                                  │
      ┌───────────────────────────────────────────────────────────────────────────┘
      ▼
    ╭─ spec review ─────╮             ╭─ build ───────────╮             ╭─ gate ────────────╮
    │ a person approves │────────────▶│ codex · codex     │────────────▶│ no runs yet       │
    │ #12 1h30m         │             │ #13 ● 12m ██▊░░▲  │             │ #14 ◌ queued      │
    ╰───────────────────╯             ╰───────────────────╯             ╰───────────────────╯
                                                                                  │
  ┌───────────────────────────────────────────────────────────────────────────────┘
  │
  │ ╭─ review code ─────╮             ╭─ merge ───────────╮             ╭─ done ────────────╮
  ├▶│ fast · haiku      │─┬──────────▶│ werk: low risk    │────────────▶│ done 1            │
  │ │ #15 ✓ reported    │ │           │ #16 ◌ wait 1h10m  │             │ rejected 1        │
  │ ╰───────────────────╯ │           ╰───────────────────╯             ╰───────────────────╯
  │ ╭─ review ux ───────╮ │
  ├▶│ strong · opus     │─┤
  │ ╰───────────────────╯ │
  │ ╭─ review security ─╮ │
  ├▶│ strong · opus     │─┤
  │ │ #15 ● 2m █▎░░░    │ │
  │ ╰───────────────────╯ │
  │ ╭─ review tests ────╮ │
  └▶│ codex · codex     │─┘
    ╰───────────────────╯

    ╭─ waiting on you ──────────────────────────────────────────────────────────────────────╮
    │ #17 answer, card to ready                                                             │
    │ #18 werk resume 18 · gate failed 3 times                                              │
    ╰───────────────────────────────────────────────────────────────────────────────────────╯

   Log
   11:10:00  #20  ready → rejected [claim]
   11:48:00  #13  started build: profile strong, model opus, session block:abc
   11:57:00  #15  started review (code): profile fast, model haiku
   11:58:00  #15  started review (security): profile strong, model opus
   11:59:00  #15  report review (code): valid; waiting for security
```

A check reviewer's box shows its command in werk's own colour (cyan) instead of a profile's; it adds nothing to the legend. In the terminal each profile has its colour, on its model names, legend and log lines, and on the border of a box while a job is in it; idle boxes are grey, and the reviewers of the current round are drawn bold. No profile is white, so no idle box reads as lit. The colours are the terminal's own 16, so they follow its theme: profiles take the bright tones, status the full ones (green done, red failed, gold pending), and magenta marks what waits on you, as on the dashboard. Its sections (Pipeline, Log) are headed as the dashboard's are: the title in bold, no border.

## Config

`.werk/config.toml` is committed; `.werk/config.local.toml` (gitignored) overrides any key for one person, typically the agent profiles. The full reference with every key and its default, commented, is [`skills/werk-setup/config.example.toml`](../skills/werk-setup/config.example.toml).

### Status mapping

werk keeps its own statuses and maps each to an option of the board's single-select status field under `[source.status]`:

| werk status | Set when |
|---|---|
| `ready` | read: a person moved the card here; werk claims it once every `Depends on #N` issue is closed and fewer than `limits.awaiting_review` PRs wait for a person |
| `in_progress` | a job is working (intake to review) |
| `needs_info` | intake asked a question; moving the card back to `ready` restarts intake |
| `spec_review` | the spec waits for approval |
| `approved` | read: a person approved the spec |
| `needs_human` | a limit is spent or the builder is blocked; moving the card back to `ready` resumes the job |
| `ready_to_merge` | the PR is ready for review |
| `done` | the PR was merged |
| `rejected` | intake rejected the issue |

`ready` and `approved` are read as input, so each needs its own option; the others may share one. Only someone with write access to the board can move a card to `ready`: that is the pipeline's trust boundary.

### Files source

`[source] kind = "files"` keeps werk's issues as Markdown files in `<root>/.werk/issues/` (gitignored, in the main checkout) instead of GitHub issues and a project board. PRs, CI and merging stay on GitHub unless `merge.via = "local"`; `gh` is needed only for `via = "pr"` (or a board), so files + local needs git and an agent CLI only. The directory is fixed, the source has no other keys, and there is no status mapping or `backlog`: statuses are werk's own names, so `review.should = "file"` needs nothing more. `werk doctor` runs the environment checks as for `github-project` (git, runner), plus `gh`, its auth and the repo only with `merge.via = "pr"` (the token needs no `project` scope then), skips the board check, and adds an `issues` check.

`.werk/issues/<n>-<slug>.md`, `<n>` a positive integer without leading zeros:

```markdown
---
status: ready
labels: [enhancement]
created: 2026-12-31T14:00:00Z
author: chris
closed_as:
---
# Title of the issue

Body in Markdown.
```

- Frontmatter is the block between the first line `---` and the next `---`: `key: value` scalars (a value may be empty) and flow lists `[a, b]`. `status` is required and is one of werk's statuses or `backlog`; `labels` defaults to `[]`, `author` to `unknown`; `created` is an ISO time; `closed_as` is empty or `completed`, `not_planned` or `duplicate`, and is set only for `done` and `rejected`. Unknown keys are kept.
- The title is the first line starting with `# `; without one it is the slug with dashes as spaces. The body is everything after the title line.
- `backlog` reads as no werk status (the issue is open and never claimed). With `status: done` or `rejected` the issue is closed; an empty `closed_as` then reads as `completed` for `done` and `not_planned` for `rejected`, so setting `status: done` by hand ends the job as done.
- werk reads `ready` issues in ascending number order (there is no board order). Set `status: ready` to queue an issue or to resume a `needs-human` job, `status: approved` to approve a spec (`spec.approval = "human"`), and answer a `needs-info` question by appending a comment section to the log file (below), then setting `status: ready`.
- werk rewrites only the `status:` and `closed_as:` lines of the file, right before each write; the body, unknown keys, key order, comments and line endings stay as they are, so editing by hand while werk runs loses nothing. `done` sets `closed_as: completed` unless it is set already, `rejected` sets `not_planned`, any other status empties `closed_as` (a finished issue set back to `ready` restarts). A file whose frontmatter does not parse makes the write fail and is left alone.
- Numbers are local: `fileIssue` (review follow-ups) takes the highest number of an issue file or a log plus 1 under a lock (`.werk/state/issues.lock`) and writes `status: backlog`, `author: werk`, `created` and `# <title>`. Two files with one number make every source call fail, naming both files; werk does not guess.
- Every write goes to a `.tmp-` file in the directory and is renamed over its target.
- `werk issue new|list|show|move|close|edit` (see the command table) are optional helpers for this source: they never build the engine context, touch GitHub or take a job lock, and write only files a person could have written, so `werk doctor`'s `issues` check stays green. On any other source they exit 2 with `werk issue needs [source] kind = "files"`; only `werk issue import` works with another source. Editing by hand stays fully supported.

**Switching from a board.** Run `werk issue import --from github` while `[source]` still points at the board, then set `kind = "files"`. It copies the board's open issues (title, body, labels, author, creation time, comments and the sticky) into `.werk/issues/` with `imported_from` set to the issue's URL, so a second run imports only what is new. It changes nothing on GitHub: close or archive the old cards yourself. Bodies are copied as they are, so `Depends on #7` keeps its number; when an issue was renumbered, the printed mapping tells you which number to write. Finish or `werk drop` running jobs first; the import skips their issues. Without a board in `[source]`, give it as `--owner <login> --project <n>`.

werk never writes into the issue file beyond those two lines. Its own text goes to `.werk/issues/<n>.log.md`: the sticky comment as the one section between two `<!-- werk:sticky -->` lines at the top, then each comment as `<!-- werk:comment <ISO time> <author> -->` followed by a `## <time> · <author>` heading and the body. Comments are split on that marker, not on `## `, because specs contain headings. A person answers by appending a section with the same marker and their name.

**Done.** With GitHub, `Closes #n` closes the issue when the PR merges. Here the PR body ends with `werk: W-<n> <issue title>` and no closing keyword, so no unrelated GitHub issue is closed; when the PR is merged, by werk or by a person (the next `werk next` sees it), werk sets `status: done` and `closed_as: completed` and leaves the body unchanged.

**W-IDs.** Under this source an issue is shown as `W-<n>` wherever a person or GitHub sees it (CLI output, `werk log`, errors, the sticky comment, prompts, the dashboard and factory views, follow-up text), so it is never mistaken for a GitHub number; PR numbers stay `#<pr>`. Commands accept `12`, `#12`, `W-12` and `w-12`, and `Depends on W-3 and W-5` (mixed with `#N`) works like `Depends on #N`. The number stays a number in state files and the journal. The default `branch` template is `{type}/{slug}-W-{issue}` for this source (`{type}/{slug}-#{issue}` otherwise); in a custom template `{issue}` is still the bare number. Prompts get `{{issue_ref}}` (`W-12` or `#12`) next to `{{issue_number}}`.

**Doctor.** The `gitignore` check also requires `.werk/issues/` to be ignored, for this source only. The `issues` check fails, naming each file, for a file that is neither `<n>-<slug>.md` nor `<n>.log.md` (temp files `.tmp-…` are left alone), a duplicate number, frontmatter that is missing or invalid (a bad `status` or `closed_as`), and `closed_as` on a status other than `done` or `rejected`; a `<n>.log.md` without its issue file only warns. It shows `<count> issues in .werk/issues/`, or `no issues yet` when the directory is missing.

### Review: should findings

`[review] should` chooses what happens to the `should` findings of approving blocking reviewers (see Reviewer lanes): `"comment"` (default) posts them on the PR only; `"fix"` sends the job back to `build` once to fix them before it can reach `ready-to-merge`; `"file"` opens one follow-up issue per finding on the board. Any other value, or an unknown key under `[review]`, is a config error (`werk doctor`'s `config` check fails on it).

`"file"` needs `source.backlog` on a `github-project` source: the name of the status-field option that filed issues get, e.g. `backlog = "Backlog"`. It must differ from the `ready` and `approved` options, or werk would claim its own follow-ups or treat them as approved specs; the `config` check fails otherwise. With `"file"`, `werk doctor` also checks that the option exists: `backlog maps to "<name>", which is not an option of "<field>" (options: …)`. A `fixture` source needs no `backlog`; nor does the `files` source (its follow-ups are `status: backlog` files). A `fixture` source's follow-ups are `issues/<n>.json` files with `status: null` and `backlog: true`.

### Merge hold

A PR that changes a file steering later agents is never merged by werk, whatever `merge.auto` says: the job waits in `ready-to-merge` for a person. Issue text reaches the builder and reviewers can be talked past, so the check is deterministic: no agent judges it.

`[merge] hold_paths` is a list of globs (`path.matchesGlob` syntax, like reviewer `paths`). The held paths are the changed files that match one of the effective globs:

- Unset (the default): `CLAUDE.md`, `**/CLAUDE.md`, `AGENTS.md`, `**/AGENTS.md`, `.werk/**`, `.claude/**`, `.mcp.json`, `CODEOWNERS`, `.github/CODEOWNERS`, and every path in top-level `conventions`.
- A list: those, plus the listed globs. The list only adds; no single default can be dropped.
- `[]`: the hold is off, `conventions` included, and werk merges as `merge.auto` says. `werk doctor` warns when `merge.auto` is not `never` and the hold is off.

After every passing gate, werk lists the files the branch changed against the base commit it gated on (`git diff --name-status --no-renames`: a rename `src/x.ts` to `.claude/x.md` counts as a deleted and an added file, so `.claude/x.md` is held; added, modified and deleted files all count) and stores the matching paths on the job. Every pass recomputes them: a later build round can add a steering file or remove the change and so release the hold. A job gated before werk recorded holds is gated again before it can merge.

A held job is one werk does not merge: `werk status` shows `waiting_on: "person"` and `waiting_for: "a person to merge the PR (holds: CLAUDE.md, .werk/config.toml)"`, the dashboard shows `you`, the factory's merge box shows `◌ you` and lists `#<n> holds: <paths>` in its dialog, and the job counts toward `limits.awaiting_review`. With `merge.auto` that would let werk merge the job, `werk log` shows `merge held for a person: changes <paths>` when the held paths change, and `merge hold released` when they become none. With `merge.auto = "never"` (or `"low-risk"` and a job not rated low) a person merges anyway, so nothing is journaled. A PR that conflicts, is merged or is closed is reconciled as for any job. With `merge.via = "local"` there is no PR: a person releases a held job with `werk approve <issue>` (or sends it to `needs-human` with `werk reject`), see Merge without pull requests.

### Merge without pull requests

`[merge] via = "pr"` (default) pushes the branch, opens a PR on GitHub and squash-merges it there. `via = "local"` needs neither GitHub nor a remote: the gate is the check, and werk takes a job from the gate to `done` on its own.

- `[merge] via = "pr" | "local"`.
- `[merge] push = "none" | "main"` (local mode only; `push = "main"` with `via = "pr"` is a config error). `"none"` (default): no git call contacts a remote, the base is the local branch `refs/heads/<base>` (the branch `refs/remotes/origin/HEAD` names; without it `init.defaultBranch`, else `main`, else `master`), and worktrees start from it without a fetch. `"main"`: the landed commit is also pushed to `origin/<base>`, and fetching the base moves a local `<base>` that is strictly behind `origin/<base>` up to it.
- `checks_timeout` has no effect: there are no CI checks.

Without a PR nothing is pushed, opened, updated, marked ready or commented on (`job.pr` stays unset); review runs on the local branch, and its bookkeeping and follow-up issues work as before. A job werk may merge (`merge.auto`, no held paths) waits in `ready-to-merge` until the gate passed on the branch's current `HEAD` rebased onto the current `<base>`; a branch behind it is rebased and gated as with a PR. Then, at most one job per `werk next` pass, werk lands it under the lock `.werk/state/land.lock`:

1. When the main checkout has `<base>` checked out with changes to tracked files, werk waits: `werk log` shows `land waiting: <reason>` (once per reason) and the job stays in `ready-to-merge` until the next pass.
2. It makes one commit whose tree is exactly the gated tree, with the gated base as parent, the build's `pr_title` as subject and the body `pr_body` plus `Closes #<n>` (with the files source `werk: W-<n> <title>`), then the commit trailers as the message's last paragraph (see Commit trailers) (`git commit-tree`, with `-S` when `commit.gpgsign` is true, so the commit is signed; without a terminal the land fails if signing needs a prompt, and `werk doctor` warns about it).
3. With `push = "main"` it pushes that commit with `--force-with-lease=<base>:<gated base>`.
4. It moves `refs/heads/<base>` to it with `git update-ref`, compare-and-swap against the gated base.

When the base moved since the gate (the swap or the lease fails) nothing is saved: `werk log` shows `land refused: <detail>` (once per refusal) and the job is rebased and gated again as for a branch behind the base. When `push = "main"` and the local `<base>` has commits that are not on `origin/<base>`, the job goes to `needs-human` (`<base> has commits not on origin/<base>; push or reset it, then werk resume <n>`). After the land, the worktree and branch are removed and, when the main checkout is on `<base>` (clean, so its files still equal the old tip), its index and files follow the new tip (`git read-tree -u -m`); otherwise a one-line warning says why, and `merge.after_update` runs as after a fast-forward. The journal has a `land` effect (`land <commit> <base>`).

### Commit trailers

Every commit werk lands carries one trailer block (`git interpret-trailers` format) as the last paragraph of its message: with `merge.via = "local"` in the commit werk makes, with `"pr"` in the squash commit GitHub makes (werk passes the PR body and the block through `gh pr merge --body`; the PR's own body is not edited). In this order:

- `Werk-Issue: <ref>`: always; `W-<n>` with the files source, `#<n>` otherwise.
- `Werk-Gate: pass <head>`: always; the commit the gate passed on.
- `Werk-Agent-Reviewed-by: <reviewer> (<model>)`: one per agent reviewer (blocking or advisory, not a check) whose last verdict is approve, in `[[reviewers]]` order; `<model>` is the model of the profile it ran on (`agent_high_risk` for a high-risk job), the profile name for a `command` profile.
- `Approved-by: <name>`: only with `merge.via = "local"` when `werk approve` released this gated commit; a job landed by `merge.auto` has none.

Agents never get `Reviewed-by:`, which names a person. Values are one line: runs of whitespace and control characters collapse to one space.

`done` sets the issue's status as usual. With `github-project` GitHub closes the issue only when `Closes #<n>` reaches the default branch on GitHub, i.e. with `push = "main"`; with `push = "none"` the card goes to Done and the issue stays open (`werk doctor` warns).

A job werk does not merge (`merge.auto = "never"`, `"low-risk"` with a higher risk, held paths) stays in `ready-to-merge`: `werk status` shows `waiting_for: "a person to approve it: werk approve <ref> (merge.via = \"local\", no PR)"` (plus ` (holds: <paths>)` when paths are held). `werk approve <issue>` releases it: a person approves the exact gated commit (the journal keeps `approved by <by> at <head>`), and werk lands it the way auto-merge does, with the same behind, wait and diverged paths. The approval names `by` and `head` and counts only while `head` equals the job's gated head: if a rebase, build or re-gate records another head, the job waits for a new approval. With `werk status`, an approved job shows `waiting_on: "checks"` until a pass lands it. `werk reject <issue> [--reason <text>]` sends it to `needs-human` instead.

`werk doctor` checks `merge via` (`lands on <base> locally, push = <push>`), that `push = "main"` has a remote named `origin`, and, with `push = "none"`, does not fail for a missing `origin`. With `push = "main"` it also runs `git push --dry-run` of `<base>` to `origin`: refused as non-fast-forward only warns (a land fetches first), any other failure fails with git's first error line (`merge push`). When `commit.gpgsign` is true it probes a signature without a terminal and warns if that fails (`merge sign`), since the land would fail the same way. The `gh`, `gh auth` and `repo` rows appear only with a `github-project` source or `via = "pr"`, and the `project` scope is required only for `github-project`; with the files source and `via = "local"` werk never runs `gh`.

### Agent profiles

Stages and reviewers name a profile; a profile says how to run an agent. Which agent and model a project uses lives only in its config. A profile has exactly one of:

- `model`: the driver starts one of its own subagents with this model. The value is passed untouched: it means whatever the driver's harness makes of it.
- `command`: the driver runs this command line in the worktree (the main checkout for stages without one) and waits for it to exit. Placeholders: `{prompt_file}`, `{result_file}`, `{worktree}`, `{job_dir}` (the folder holding the prompt and result files), `{usage_file}` (where the command may leave its token usage). Once a job has a worktree, its prompt and result files live inside it, in `.werk-job/` (kept out of git through the repo's `info/exclude`), so an agent working there needs no access outside it. An optional `resume` line with `{session}` continues an earlier run.

A command hands its session back as `"session": "<handle>"` in its result file (any stage, any driver); `werk report` stores it as it does `--session`, so the next run of that stage or reviewer gets the `resume` line, with `{session}` filled in. `--session`, when given, wins over the file. The prompt's result schema does not mention `session`: it is for the command, usually a wrapper that merges it into the result after the model exits. With Claude Code, `claude -p --output-format json` prints a JSON object with `session_id` (and the usage werk reads from `{usage_file}`). Commands run through a shell, so a wrapper is a chain of commands:

```toml
[agents.claude-cli]
command = '''claude -p --output-format json --permission-mode bypassPermissions < {prompt_file} > {usage_file}; jq --arg s "$(jq -r .session_id {usage_file})" ". + {session: $s}" {result_file} > {result_file}.tmp && mv {result_file}.tmp {result_file}'''
resume = '''claude -p --resume {session} --output-format json --permission-mode bypassPermissions < {prompt_file} > {usage_file}; jq --arg s "$(jq -r .session_id {usage_file})" ". + {session: $s}" {result_file} > {result_file}.tmp && mv {result_file}.tmp {result_file}'''
```

`bypassPermissions` lets the agent run shell commands such as the check; see the note under [`[run]`](#run-model-profiles-under-werk-run) (sandbox or CI only).

The Codex counterpart (untested here): `codex exec --json` prints JSON lines, the first a `thread.started` event with `thread_id`, and `codex exec resume <id>` continues it. Keep the events in a file of your own and merge the id the same way:

```toml
[agents.codex]
command = '''codex exec --json --cd {worktree} - < {prompt_file} > {job_dir}/codex.jsonl; jq --arg s "$(jq -r "select(.type==\"thread.started\") | .thread_id" {job_dir}/codex.jsonl | head -n1)" ". + {session: $s}" {result_file} > {result_file}.tmp && mv {result_file}.tmp {result_file}'''
resume = '''codex exec resume {session} --json - < {prompt_file} > {job_dir}/codex.jsonl; jq --arg s "{session}" ". + {session: $s}" {result_file} > {result_file}.tmp && mv {result_file}.tmp {result_file}'''
```

The driver's own subagents, here with Claude Code model aliases:

```toml
[agents.fast]
model = "haiku"
[agents.balanced]
model = "sonnet"
[agents.strong]
model = "opus"
```

Other harnesses as commands. The Claude Code line is tested; check the others against your CLI version's `--help` before relying on them:

```toml
[agents.claude-cli]                  # Claude Code, headless
command = "claude -p --model sonnet --permission-mode bypassPermissions < {prompt_file}"

[agents.codex]                       # OpenAI Codex CLI (untested here)
command = "codex exec --model gpt-5-codex --cd {worktree} - < {prompt_file}"

[agents.gemini]                      # Gemini CLI (untested here)
command = "gemini --model gemini-2.5-pro --yolo < {prompt_file}"
```

Any script that reads the prompt and writes a valid result file is a profile too; that is also how to plug in a harness not listed here.

#### `[run]`: model profiles under `werk run`

`werk run` has no subagents, so it cannot start a `model` profile by itself. An optional `[run]` table gives it a command line for them, so one config serves both a Claude driver and `werk run`:

- `model_command`: run for every `model` profile. Placeholders are those of a `command` profile plus `{model}`, the profile's `model` value, `{session}`, the session id werk generated for this run, and `{brief}`, the prompt sent as the agent's first message (`Read <prompt_file> and follow it. Work in <cwd>.`); all are shell-quoted. Without it, `werk run` stops at a model profile with a usage error.
- `model_resume`: used instead when a session is recorded for the stage (or werk run's own rerun of a rejected result); the same placeholders, `{session}` being the session to continue and `{brief}` saying why the prompt file changed (and, after `werk resume --answer`, the answer). It needs `model_command`.
- `stall_minutes` (default 15, a positive number, fractions allowed): minutes without a stream event from a model agent before `werk run` stops it and moves the job to `needs-human`.
- `loop_repeats` (default 5, an integer of at least 2): identical tool calls in a row before `werk run` stops the agent the same way.
- `poll` (default `2m`, a duration): how long `werk run --watch` waits before it asks `next` again.
- `max_backoff` (default `30m`, a duration): the longest wait before `werk run --watch` tries a failed action, or a failed `next`, again; the waits double from a minute.
- `notify` (a shell command, optional): `werk run` runs it in the main checkout with the events that need a person (what `werk events --needs-you` shows), one per line on stdin and joined with ` · ` in `$WERK_EVENTS`. A failure only warns. A crash of `werk run` is sent directly. Example, a desktop notification: `notify = 'osascript -e "display notification \"$WERK_EVENTS\" with title \"werk\""'` or `notify = 'notify-send werk "$WERK_EVENTS"'`.
- `launch` (a shell command, optional; meant for `.werk/config.local.toml`): what `werk driver start` runs, with `/bin/sh -c` in the main checkout, instead of starting the watcher detached itself. `{command}` is replaced by the shell-quoted watcher command line (`node <cli> -C <root> run --watch [--only <issue>]`), which `$WERK_COMMAND` holds too. It must exit once it has started the watcher; a non-zero exit fails `werk driver start`. Example: `launch = 'tmux new-window -d {command}'`. `launch` and `notify` together are how a terminal host runs the watcher beside a chat and wakes it. `werk run` ignores it; `werk doctor` checks that its program is on `PATH` and that it names `{command}` or `$WERK_COMMAND`.
- `notify_batch` (default `1m`, a duration): how long `werk run` collects such events before it runs `notify` once with all of them; what is pending is sent when the run ends or restarts.

Both can be overridden in `config.local.toml`. The key changes nothing for a Claude driver or for `werk next`. `werk run` records the session of each run (the `{session}` it passed, or the stream's `session_id`), so a build that returns continues it; a driver may also record one (`werk report --session`). A session recorded by a Claude driver may be a subagent's handle or another subagent mechanism's, not a `claude -p` session, so use `model_resume` only where the recorded session is one the command can resume. `werk doctor` checks that the first word of each is on `PATH`.

Claude Code:

```toml
[run]
model_command = "claude -p --model {model} --session-id {session} --permission-mode bypassPermissions --output-format stream-json --verbose {brief}"
model_resume  = "claude -p --resume {session} --model {model} --permission-mode bypassPermissions --output-format stream-json --verbose {brief}"
```

`bypassPermissions` is what lets a builder run shell commands such as the check unattended; `acceptEdits` only allows file edits. Run it only where that is acceptable, e.g. a sandbox or CI. `stream-json --verbose` gives werk the live log, the session id, the run's token usage and the stall and loop checks.

Codex (untested here):

```toml
[run]
model_command = "codex exec --model {model} --full-auto --cd {worktree} - < {prompt_file}"
```

### Sandboxes

`[sandboxes.<name>]` tables configure container sandboxes (Apple `container`); a profile names one with `sandbox = "<name>"`. Under `werk run` such a profile runs inside a container (see Running in the container), and `/werk` runs it through `werk agent`, which does the same for one action; `werk sandbox build` builds the images (see Building the image). The one case neither driver runs is a sandboxed `model` profile without `[run] model_command`: `next` returns it as an `agent` action with `agent.sandbox`, and the `/werk` skill leaves it alone and tells you to set `[run] model_command`.

```toml
[sandboxes.agent]
cpus = 4
memory = "4G"
env = ["NPM_TOKEN"]
mounts = [{ path = "/opt/cache", readonly = true }]
allow = ["registry.yarnpkg.com"]

[agents.builder]
command = "claude -p ..."
sandbox = "agent"
```

A sandbox table is strict (an unknown key is a config error); its name is lowercase letters, digits and dashes. Keys:

| key | default | rule |
|---|---|---|
| `runtime` | `"apple"` | only `"apple"` |
| `image` | `werk-<repo>` | non-empty, must not start with `-`; `<repo>` is the basename of the project root (the main checkout), lowercased, each run of characters outside `a-z0-9._-` replaced by `-` |
| `containerfile` | `".werk/Containerfile"` | a path inside the repo, relative to its root, as for `conventions`; `werk sandbox build` builds `image` from it, and doctor fails a used sandbox whose file is missing |
| `setup` | unset | non-empty; a command to run once per job container with `sh -c`, in the worktree, e.g. `npm ci`; its output goes to the action's `.run.log`, and a non-zero exit refuses the action |
| `cpus` | unset (runtime default) | positive integer |
| `memory` | unset (runtime default) | like `"4G"` or `"2048M"` |
| `env` | `[]` | variable names, no duplicates. Names only: values never go in config; each name set on the host is written to the container's env file (never `-e`, which puts secrets on argv or passes an empty value) |
| `mounts` | `[]` | tables `{ path, readonly }`: `path` absolute, no two the same; `readonly` defaults to `true` |
| `allow` | `[]` | host names the container may reach over HTTPS, on top of `DEFAULT_ALLOW` (`api.anthropic.com`, `statsig.anthropic.com`, `sentry.io`, `registry.npmjs.org`; `allow` only adds, the defaults stay). Each entry is a lowercase DNS name (`registry.yarnpkg.com`) or `*.` plus one (`*.githubusercontent.com`: subdomains only, not the bare name). An IP literal, a port, a scheme or path, uppercase, a bare `*`, a wildcard over one label (`*.com`) and a duplicate are config errors. See [Network](#network) |

Any profile takes `sandbox`, `command` or `model`. A `model` profile runs sandboxed only with `[run] model_command`, under `werk run` or `werk agent`; without it nothing runs it (never on the host): `werk run` and `werk agent` give a usage error (exit 2), and `/werk` leaves its action alone. A name with no `[sandboxes.<name>]` table is a config error. `sandbox = ""` means none, so `.werk/config.local.toml` can switch sandboxing off for one person (TOML has no null); local config can also set `sandbox` and override any sandbox key, and arrays (`env`, `mounts`, `allow`) replace.

`werk doctor` checks each sandbox a profile uses (an unused table is not checked): `container` is on `PATH` and `container system status` succeeds; the image exists (`container image inspect`; if not, `werk sandbox build` is the fix); its Containerfile exists; every mount path exists; a Claude token is found, first in `CLAUDE_CODE_OAUTH_TOKEN`, then in the `werk login` file, and the check names which (`from the environment` or `from werk login (<path>)`; its value is never printed). Under `/werk` only the file works, because Claude Code does not pass `CLAUDE_CODE_OAUTH_TOKEN` to its tool commands (nor to a `claude` they start), and `werk agent` runs as such a command. The file holds a secret: keep `~/.config/werk` (or `$XDG_CONFIG_HOME/werk`) out of dotfile repos and unencrypted backups. It warns when an `env` name is unset on the host, when `env` lists `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` or `SSH_AUTH_SOCK` (werk pushes from the host, so the agent needs none), and when the repo has more than 50,000 tracked files: a container holds a host file descriptor per file it reads until it is removed (apple/container#1097), so run few sandboxed jobs at once. It also lists the host processes listening on all interfaces, which a sandbox can reach (see Network, "Host ports"): one `host port` warning per process, naming its command, pid and ports, or one `host ports` warning when `lsof` is missing or fails.

#### Running in the container

`werk run` and `werk agent` run a sandboxed profile (`command`, or `model` through `model_command`) with Apple `container`. Everything is mounted at its host path, so the placeholders (`{worktree}`, `{prompt_file}`, `{result_file}`, `{job_dir}`, `{usage_file}`) are valid inside. `<repo>` is the slug `image` uses, `<n>` the issue number.

- **Build and review** (an action with a worktree) run in one long-lived container per job, `werk-<repo>-<n>`, started on the job's first sandboxed launch: `container run -d ... <image> sleep infinity`, then the proxy and the start probe (see [Network](#network)), then `setup` once, then each action as `container exec --env-file <file> -w <worktree> werk-<repo>-<n> sh -c <command>`. Concurrent reviewers share one start, also across processes: a start of a job's container holds a lock (`.werk/state/<n>.start.lock`, apart from the job's own lock, so a `report` never waits for a `setup`), so `werk agent` and `werk check` processes started together make exactly one `container run -d`, the others find it running; a lock of a process that is gone is taken over. A container that already runs (also from an earlier `werk run`) is reused without `setup`, except one marked after a mount race (see Refusals), which is deleted first; one that exists but does not run is deleted and started again. Mounts: the worktree (read-write); the git common dir (read-write) with `hooks/` and `info/` read-only over it (left out when the worktree is not a git worktree); a named volume `werk-<repo>-<n>-node_modules` over `<worktree>/node_modules`, so Linux binaries never land in the host tree; the job's Claude config dir `.werk/state/<n>/claude` (own `CLAUDE_CONFIG_DIR`, so concurrent sessions never share a `.claude.json`); the job's verify dir `.werk/state/<n>/verify` (read-write, see Gate); and the sandbox's `mounts`. `cpus` and `memory` apply.
- **Intake and spec** (no worktree) run in a short-lived container named `werk-<repo>-<n>-intake` or `-spec`: `container run -d --rm ... <image> sleep infinity` with the main checkout read-only, `.werk/state/<n>/` read-write (the live logs in `.werk/state/live/` are outside it) and `mounts`, then the proxy and probe, then the command as `container exec --env-file <file> -w <root> <name> sh -c <command>`; when the exec ends (or `werk run` is interrupted) the container is deleted with `container delete --force`. No `setup`, no volume.
- **No symlinks.** werk never writes or reads through a symlink in `.werk/state/<n>/` or `.werk-job/`: it replaces the entry with a regular file, and a non-regular file there is an error. An agent action the journal says is running (`werk started` without a valid `report` since, or one `werk run` runs) keeps its prompt file: `werk next` does not rewrite it, unless it is no longer a regular file (then `werk next` gives the job up, also while the journal says the agent runs; an action a live `werk agent` or `werk run` runs keeps it whatever it is). An agent that swaps it for a link is given up: `werk report` refuses its result (exit 1, journals `abandoned`), and `werk next` moves the job to `needs-human` instead of replacing a non-regular prompt of an action that ran before.
- **Environment.** The container gets exactly: `CLAUDE_CODE_OAUTH_TOKEN` from werk's environment, else from the `werk login` file, `GIT_AUTHOR_NAME`/`GIT_COMMITTER_NAME` and `GIT_AUTHOR_EMAIL`/`GIT_COMMITTER_EMAIL` from the host's `git config user.name`/`user.email`, `CLAUDE_CONFIG_DIR`, and each `env` name of the sandbox that is set on the host. Nothing else from the host: no `GH_TOKEN`, no ssh agent. Werk adds the proxy keys (see [Network](#network)); a sandbox `env` entry of the same name is ignored. They go in a `0600` env file in a `0700` folder of the user's cache dir, outside the main checkout that every one-shot mounts (`<cache>/werk/<repo>/<n>/container.<pid>.env` for the job container, where `<pid>` is the werk process that wrote it, and `container.<stage>.env` for a one-shot; `<cache>` is `$XDG_CACHE_HOME` when absolute, else `~/Library/Caches` on macOS, else `~/.cache`), passed with `--env-file` to every `container exec` (`setup` and the agent command included), never to `container run -d`, which only sleeps; each werk process writes its own job env file, under the start lock, once its proxy listens, and removes it when it closes that proxy, so a sibling process never swaps the proxy a process execs with; a file left by a killed process is removed by the next start. No secret is ever on an argv. Push and PR creation stay on the host.
- **Refusals.** With no Claude token (`no Claude token: ...`), a token file that is a link, not yours, not mode `0600` or not one line, no git `user.name` or `user.email`, a newline in a value, `container` not on `PATH`, a network that cannot be created, a proxy that cannot listen, a failing start probe (see [Network](#network)), a failing `setup` (the container, volume, network and env file are removed again), a `.werk/state/<n>/claude` or `.werk/state/<n>/verify` dir, or a git common dir `hooks/` or `info/`, that is not a real directory owned by you (a planted symlink is never followed or mounted; checked before `container run`, and again right after it: one that changed in between, with another inode or no longer a real directory, removes the container and refuses the action; when that removal fails, the refusal names it and werk writes a `container.unsafe` marker next to the env file, so the container is never reused: the next start deletes it first, or refuses with `container delete --force <name>` as the fix; the marker is only written into a real env folder owned by you, a planted symlink is not followed, and a marker that cannot be removed after the delete refuses the start naming it), or a failing `container run`, the action does not start and nothing is journaled as `started`. `werk run` prints `#<n> <stage>: sandbox <name>: <reason>`, leaves the action alone for this run and exits 1; `werk agent` prints `sandbox <name>: <reason>` and exits 1.
- **Cleanup.** The job container is not removed when `werk run` or `werk agent` ends normally, so the next build or review round, also in a later run, reuses it. It is removed, with its volume, its network, its env files (and the env folder once empty) and its proxy, when the job ends (merged by a person or by `merge.auto`, rejected at intake, or ended by a closed issue), by `werk drop`, and when `werk run` gets SIGINT or SIGTERM (together with the one-shots it started; `werk run` waits a few seconds for this). `werk agent` on SIGINT or SIGTERM removes the one-shot it started, and the job container only when no other live `werk agent` of the job runs (each leaves a pid marker in `.werk/state/live/<n>/`, a host-only folder; a marker is removed only by the process it names); otherwise it leaves the container to them. A stall or loop stop removes the job container after the job is in `needs-human`, so a sibling `werk agent` whose agent dies with it finds the job moved on and neither reruns nor reports (a `werk agent` that waited on the start lock, or is about to rerun, checks the job again and starts nothing). A failing removal only warns. A job in `needs-human`, `needs-info` or waiting to merge keeps its container. A job container left running after `werk run` ends has no proxy until the next run, so it has no network, which is the safe default. Each container holds host file descriptors until removed (apple/container#1097), so run few sandboxed jobs at once.
- **Token usage.** For a sandboxed profile under werk's own container the transcript fallback reads the job's own `.werk/state/<n>/claude`, not `~/.claude`.
- **Gate.** A job is sandboxed when the profile of `[stages.build] agent` has `sandbox`; its table is the one used (a sandbox only a reviewer profile names does not count). For such a job every repo command werk runs itself, the gate command, the reproduction check, the mutation run and check reviewers, runs in the job container, never on the host and never with werk's environment: `container exec --env-file <file> -e CLAUDE_CODE_OAUTH_TOKEN= -e WERK_ISSUE=<n> [-e WERK_VERIFY=...] [-e WERK_REVIEWER=...] -w <cwd> werk-<repo>-<n> timeout -k 10 <secs> sh -c <command>`. The job's env file gives it the proxy, the git identity and the sandbox's `env` names, the token is blanked for the command, and only the `WERK_*` variables are added. `timeout` (in `werk-base`) stops the command's whole process group inside the container, which killing the `container exec` client alone does not. Exit codes, logs, journal entries and timeouts look the same as on the host (the host timer decides `timedOut`). `werk gate` and `werk check` first make sure the job container runs (a running one is reused without `setup`, else it is started like above; either way they start a proxy of their own that lives as long as the command, with the start probe and their own env file, setup output in `.werk/state/<n>/container-setup.log`); when that is refused they exit non-zero with `sandbox <name>: <reason>`, journal nothing, count no attempt and leave the job in its stage. Each standalone process starts its own proxy and closes it when it ends, so a start by several processes is safe (container starts of one job take turns, see Build and review: exactly one `container run -d`, and no process removes a container another just started), and a process that ends never takes the network of another. `werk run` holds one proxy for its own agents and commands; the `werk gate` process it starts for a gate has a proxy of its own (and so one more probe). Under `werk run` the gate and check actions ensure the container before they start (the `werk gate` process itself runs on the host); a refusal is printed as above. Check reviewers lose the host's tools and credentials (no `gh` auth). The reproduction and mutation runs need paths the container sees: base checkouts are made in the job's verify dir `.werk/state/<n>/verify/` (mounted read-write), and `mutation-ranges.txt` and `mutation.json` live there too, so `{ranges}` and `{out}` point into it. Anything planted there is not followed: werk replaces the ranges file and reads the result only when it is a regular file. Before such a command werk checks the checkout is visible in the container; a container started before the verify mount existed is not, and the gate stops with an error naming the container and the fix (`container delete --force <name>`, then run the gate again). The container sees `node_modules` as the volume, so a check like `[ -d node_modules ] || npm ci` works as in the build. When only a reviewer profile is sandboxed, the gate stays on the host, which does not see the container's `node_modules` (it is a volume): `container` leaves an empty `<worktree>/node_modules` mount point on the host (the real `node_modules` is the volume), so `[ -d node_modules ]` is always true there and a check like `[ -d node_modules ] || npm ci` skips the install; test a file npm writes instead, `[ -f node_modules/.package-lock.json ]`, as werk's own gate does.

#### Network

A sandboxed container reaches the network only through an allowlisting HTTP(S) proxy that runs on the host inside the werk process that uses the container: `werk run` or `werk agent` for an agent, and also `werk gate` or `werk check` for a job container.

- **Network.** Each job has its own `container network create --internal werk-<repo>-<n>` (the same name as its container), created when the job's first container starts and shared by its intake, spec, build and review containers. Every container is started with `--network werk-<repo>-<n> --no-dns`: nothing in the container resolves a name, so the proxy, on the host, does. If the network cannot be created, or `container network inspect` shows no `ipv4Gateway` or `ipv4Subnet`, the action is refused (`could not create network <name>: <reason>`).
- **Proxy.** After a container is up, the werk process that uses it (`werk run`, `werk agent`, `werk gate` or `werk check`) listens on the network's gateway IP (an ephemeral port; the gateway exists on the host only while a container is attached, so a busy start retries for up to 5 s). It serves only peers inside the network's subnet. It allows `CONNECT <host>:443` when the host (lowercased, trailing dot dropped) is a `DEFAULT_ALLOW` or `allow` entry, exactly or as a `*.` wildcard (which matches subdomains, not the bare name), and answers `403` to anything else: other ports, IP literals, plain `http://` requests. An allowed request is tunnelled to the host's own DNS answer (`502` when the upstream connection fails). Every decision is appended to `.werk/state/<n>/proxy.log` as `<ISO time> allow|deny <host>:<port>`, so the denied lines show what to add to `allow`. A job container gets a proxy in each `werk run`, `werk agent`, `werk gate` or `werk check` process that uses it, and a one-shot its own; they are closed when the container is removed and when that process returns.
- **Environment.** Werk sets `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy` and `https_proxy` to `http://<gateway>:<port>` and `NO_PROXY`/`no_proxy` to `localhost,127.0.0.1,::1`, in the env file of every `exec`. A sandbox `env` entry of those names is ignored. Claude Code has no SOCKS support, hence an HTTP proxy.
- **Start probe (fails closed).** Before `setup` and before any agent runs in a container, once per container per werk process that uses it, werk runs `node -e <script>` in it without the proxy variables. The script makes raw TCP connects, 3 s timeout each, to `1.1.1.1:443` and `[2606:4700:4700::1111]:443` (an IP, because a hostname would fail on DNS and pass falsely). If either connects, the action is refused with `network probe connected to 1.1.1.1:443 directly; the network is not isolated (apple/container#2062)` (that issue: TCP leaking out of an `--internal` network under a host NAT rule). The container, volume, network and env file are removed, as for a failing `setup`. A probe that exits non-zero, takes over 10 s or prints something unparsable also refuses it (`network probe failed: <reason>`), for example an image without `node`. Nothing is journaled as `started`.
- **Host ports.** `--internal` still lets a container reach the host's gateway (apple/container#1320). In a test with `container` 1.7.1 on macOS 27.2, a host service listening on `0.0.0.0` was reachable from the container, both through the gateway IP and through the host's LAN IP, and werk cannot close that without root. The probe therefore also connects to a throwaway listener werk opens on `0.0.0.0`. If that connects, `werk run` and `werk agent` print a warning on stderr, once per job per process, and append it to the action's `.run.log`, then carry on (`werk gate` and `werk check` run the probe but print no warning). It names the processes listening on all interfaces, found with `lsof`: `werk: warning: #<n>: host ports are reachable from the sandbox; listening on all interfaces: node:5173, postgres:5432; bind them to 127.0.0.1, see docs/reference.md "Network"`. When none is found or `lsof` fails, it is `werk: warning: #<n>: host ports are reachable from the sandbox (services listening on 0.0.0.0); see docs/reference.md "Network"`. `werk doctor` lists the same processes with their pids. `lsof` without `sudo` sees only your own processes, so another user's service can be reachable but unlisted. Bind host services to `127.0.0.1` to keep them out of reach. Werk never changes pf or runs anything with `sudo`; whether pf filters vmnet traffic at all is untested.

#### Building the image

`werk sandbox build [<name>]` builds the images with Apple `container` 1.7.1 or newer: first werk's base image from the `sandbox/` folder shipped with werk (`werk-base`: `node:22`, git, ripgrep, Claude Code, and the non-root user `agent`), then each sandbox's `image` (every sandbox, in config order, or just `<name>`) from its `containerfile`. The base is built once per invocation, and each project build's `FROM werk-base` resolves to that local image, never a registry. Root (uid or gid 0) is refused: the image's `agent` must not be root.

A project's Containerfile starts with `FROM werk-base` and adds its toolchain; to install packages it switches to `USER root` and back to `USER agent` at the end. `/werk-setup` writes a starter (`skills/werk-setup/Containerfile.example`). The build context is the Containerfile's own folder (`.werk/` by default), not the repo root, so a large repo is not sent to the builder and the Containerfile cannot `COPY` repo files.

`agent` gets the host's UID and GID (build args), so files it writes into a mount belong to the host user. A host GID that already exists in the image (macOS's 20 is `dialout` in Debian) is reused, not recreated. The image has no `gh`, no ssh and no credentials, and nothing is read from the host's `~/.claude`: the Claude Code settings it needs (`bypassPermissions`, because the container is the sandbox, and no auto-updater, because the image is rebuilt to update) are baked in as `/etc/claude-code/managed-settings.json`. Git identity is not set.

Build output is passed through to the terminal. `container build` leaves its BuildKit VM running (about 2.2 GB), which jobs do not need, so `werk sandbox build` runs `container builder stop` at the end, also when a build failed; a failing stop only warns. With `--json` it prints `{ "base": "werk-base", "built": [{ "sandbox", "image" }] }`.

### Verify

A green gate runs the tests the builder may have written itself, so for `fix` and `feature` jobs werk also checks that the branch's tests fail without the change, and shows reviewers the existing tests the branch edited.

```toml
[verify]
tests = ["test/**"]          # globs for test files; default: **/*.test.*, **/*.spec.*, **/*_test.*, **/test_*.*, **/__tests__/**, test/**, tests/**
repro = "[ -f node_modules/.package-lock.json ] || npm ci --silent; npm test"   # unset: no reproduction check
mutation = 'npx stryker run --mutate "$(echo {files} | tr " " ",")" && node scripts/stryker-to-werk.mjs {ranges} {out}'   # unset: no mutation testing
timeout = "10m"              # default: gate.timeout
```

- **Reproduction check.** After a passing gate (no carried branches, and not werk's own rebase with an unchanged patch), with `repro` set and an intake type of `fix` or `feature`, werk lists the files the branch changed against its base commit (`git diff --name-status --no-renames <base>...HEAD`) and keeps those matching `tests`. With no added or modified test file, the check fails. Otherwise werk makes a detached checkout of the base commit in a temp directory, writes the branch's added and modified test files over it, deletes the deleted ones, and runs `repro` there under `timeout` with `WERK_ISSUE` and `WERK_VERIFY=repro` set; the output goes to `.werk/state/<issue>/repro.log`, and the checkout is always removed. A non-zero exit or a timeout means the tests fail without the change, and the job goes on to push and review. Exit 0 fails the check. `repro` may use `{files}`: the added and modified test files, each shell-quoted, joined with spaces; running the whole suite is fine. A failed check is handled like a carried-commits return: no push, `job.gated` cleared, a gate attempt counted, and the job goes back to `build` (`return: repro`) with the reason and the end of the log, or to `needs-human` at `limits.gate_attempts`. A git error throws and leaves the job in `gate`. Each run is journaled as a `repro` entry.
- **Mutation testing.** After a passing gate and a passing reproduction check (when `repro` is set), with `mutation` set, an intake type of `fix` or `feature`, no carried branches and not werk's own rebase with an unchanged patch, werk computes the lines the branch added (the new-side ranges of `git diff -U0 --no-renames <base> HEAD`) and drops those in files matching `tests`. With none left, no run happens: a `mutation` entry says so and the gate goes on. Otherwise werk writes the ranges, deletes any old result, makes a detached checkout of the gated head (so a tool that mutates files in place never touches the builder's worktree), and runs `mutation` there under `timeout` with `WERK_ISSUE` and `WERK_VERIFY=mutation` set; the output goes to `.werk/state/<issue>/mutation.log`, and the checkout is always removed. The checkout has no `node_modules` or build output: the command installs what it needs. The exit code is only journaled; werk reads the result file. `mutation` may use three placeholders, each replaced by a shell-quoted value:
  - `{files}`: the files the branch added or modified that do not match `tests` and have an added line, joined with spaces. Non-code files such as `README.md` are included; the command filters if its tool needs that.
  - `{ranges}`: the path of a file werk writes, `.werk/state/<issue>/mutation-ranges.txt`, with one `path:start-end` per line (1-based, inclusive, line numbers in the branch's HEAD) covering exactly those files.
  - `{out}`: the path werk reads the result from, `.werk/state/<issue>/mutation.json`.

  The command must write `{out}` as one JSON object; extra properties are allowed:

  ```json
  {
    "mutants": 14,
    "survived": [
      { "file": "src/parse.ts", "line": 42, "description": "replaced `<` with `<=`" }
    ]
  }
  ```

  `mutants` is an integer >= 0, how many mutants the tool ran. `survived` lists the mutants the tests did not kill: `file` is a repo-relative path, `line` a 1-based line in the branch's HEAD, `description` a non-empty string saying what the mutant changed. Killed, timed-out and no-coverage mutants are the tool's business; a project that wants no-coverage mutants to count lists them in `survived`. werk keeps only survivors whose file and line fall inside the ranges it passed, so a tool that mutates whole files still only reports the changed lines.

  With no survivor left, the gate goes on. Survivors are handled like a failed reproduction check: no push, `job.gated` cleared, a gate attempt counted, and the job goes back to `build` (`return: mutation`) with each mutant and its line and the end of the log, or to `needs-human` at `limits.gate_attempts`. If the run fails (timeout, no result file, not JSON, or not matching the schema), nothing the builder can fix is wrong: the job goes to `needs-human` from the gate with the problem and the log path, no attempt is counted, and `werk resume` returns it to `gate`. A git error throws and leaves the job in `gate`. Each run is journaled as a `mutation` entry.

  With Stryker, `{files}` becomes `--mutate` and a short wrapper turns its JSON report (`reports/mutation/mutation.json`) into the result, keeping the survived mutants:

  ```js
  // scripts/stryker-to-werk.mjs <ranges> <out>
  import { readFileSync, writeFileSync } from 'node:fs';
  const report = JSON.parse(readFileSync('reports/mutation/mutation.json', 'utf8'));
  const mutants = Object.entries(report.files).flatMap(([file, f]) => f.mutants.map((m) => ({ file, ...m })));
  const survived = mutants.filter((m) => m.status === 'Survived' || m.status === 'NoCoverage').map((m) => ({ file: m.file, line: m.location.start.line, description: `${m.mutatorName}: ${m.replacement ?? ''}` }));
  writeFileSync(process.argv[3], JSON.stringify({ mutants: mutants.length, survived }));
  ```

  (`--mutate` takes comma-separated globs, hence the `tr`.)
- **Changed existing tests.** Every agent reviewer's prompt lists the files matching `tests` that existed on the base and that the branch modified or deleted (`{{test_changes}}` in `prompts/review.md`), with a diff command for each, so a weakened or removed assertion cannot hide in a large diff.

`werk doctor` checks that the first word of `repro` is on `PATH` and that it uses no placeholder besides `{files}`. For `mutation` it checks the first word the same way, that the placeholders are among `{files}`, `{ranges}` and `{out}`, and that the command uses `{out}`.

### Token usage

Each agent report carries the tokens its run used, when werk can tell, from the first of:

1. `werk report --tokens <n>`, from a driver that knows them.
2. The `result` event of a model agent's stream under `werk run` (`source` `stream`).
3. The usage file a command profile wrote to `{usage_file}`: either `{"tokens": 1234, "output": 56, "cost_usd": 0.12}`, or what `claude -p --output-format json` prints, so `claude -p ... --output-format json > {usage_file}` is enough.
4. Claude Code's session transcripts since the run started: a driver's agent by its session handle (a subagent of the driver session, wherever that session started, in any project folder under the Claude config dir; or a session of its own started in the action's `cwd`), and a build's sessions in its worktree (which covers `claude -p` builds). `CLAUDE_CONFIG_DIR` moves them, as it does for Claude Code.

A review round reported without `--reviewer` carries none. `werk log` shows it on the report line, `werk log --stats` sums it per job, stage and model, and the dashboard's stats view (`s`) and job detail show it. Cost only appears where the source reports it.

### Runners

`runner` is `auto` (the default) or `plain`, which mean the same: worktrees through `wt` when it is on `PATH`, else `git worktree add` next to the main checkout.

### Git and the agents

An agent can write the repo's shared `.git`, so werk's own git never runs what is planted there. Every `git`, `gh` and `wt` process werk starts gets command-level config through `GIT_CONFIG_COUNT`, which the git those tools run and a repo nested in the worktree honour over the repo's: `core.hooksPath=/dev/null` (no git hook runs, including the ones you installed yourself), `core.fsmonitor=false`, `diff.ignoreSubmodules=dirty` and `submodule.recurse=false` (`git status` never enters a nested repo, whose config werk does not read), and `protocol.ext.allow=never`. Before each `git` and `wt` process for a job or the main checkout (and `gh` calls about pull requests), werk reads the repo's config (`.git/config`, the worktree's `config.worktree` and the files they include; when removing a worktree, that worktree's too) and refuses when a key names a program git would run: `core.fsmonitor`, `core.sshCommand`, `core.editor`, `core.pager`, `core.askPass`, `core.gitProxy`, `core.alternateRefsCommand`, `filter.*`, `diff.external`, `diff.*.textconv`, `diff.*.command`, `merge.*.driver`, `credential.*`, `gpg.program`, `gpg.*.program`, `gpg.ssh.defaultKeyCommand`, `sequence.editor`, `pager.*`, `remote.*.uploadpack`, `remote.*.receivepack`, `trailer.*.command`, `trailer.*.cmd` and `protocol.*.allow`, in any case and whatever the value. The refusal is an error naming each key and its file; werk journals it as `git-config` on the job it was working on, and the step fails like any git error. Global and system config still apply, so keep such settings there. `werk doctor`'s `git config` check fails while one is set. werk removes a job's worktree with `wt remove --no-hooks`, so no worktrunk hook runs on cleanup: not the job's `.config/wt.toml`, not the main checkout's, and not your own. On create, werk runs `wt switch --create --yes`. `wt` then runs the hooks from the main checkout's `.config/wt.toml` and your user config, never the new worktree's, so setup such as `npm ci` still works. A `pre-start` hook there is the place to warm a job's worktree, e.g. `wt step copy-ignored --require-include` with a `.worktreeinclude` listing the dependency directory (this repo's `.config/wt.toml` is an example); use `pre-start`, because `post-start` runs in the background and races the agent. werk fast-forwards the main checkout after each merge (see `ready-to-merge`), so merged hook changes apply to the next job. Hooks still do not run there; to run a step after the checkout moved (a rebuild, installing dependencies), set `merge.after_update`.

### Prompts

Every template takes `{{issue_ref}}` (`W-12` with the `files` source, else `#12`) and `{{issue_number}}` (the bare number, for custom prompts). One template per agent stage (`prompts/intake.md`, `spec.md`, `build.md`) and a shared review frame (`prompts/review.md`) with one focus file per reviewer (`prompts/review-<name>.md`). A file of the same name in the project's `.werk/prompts/` replaces the shipped one. Prompts mark issue text, comments, diffs and logs as data to judge, never instructions to follow. `intake.md` takes `{{flags}}`: the flags of the configured reviewers with their meanings (a `when` in the reviewer's `flags`, or the built-in one for `ui` and `security`); a project copy without `{{flags}}` gets no list. `intake.md` also takes `{{others}}`: the other open board issues (not done or rejected) and werk's in-flight jobs with their branches and PRs, so intake can reject a duplicate; a project copy without `{{others}}` gets no list. `conventions` (top-level, paths relative to the repo root, default none) names the files that hold the project's written conventions: `build.md` takes `{{conventions}}`, which tells the builder to read and follow them, and `review.md` takes it for the `code` reviewer only, which checks the change against them and names the rule a finding breaks; other reviewers get nothing. werk lists the paths and does not read the files; a project copy without `{{conventions}}` gets no list. `intake.md` and `spec.md` take `{{base}}` (`origin/<base>`, which `werk next` fetched; the agent reads code there, since the main checkout may lag); a project copy without `{{base}}` gets no hint. `review.md` takes `{{test_changes}}`: the section on modified and deleted test files (see Verify), empty when there are none, else ending in a blank line so the placeholder sits directly before the next heading (a project copy keeping the old layout, with the placeholder on its own line, gets one extra blank line only when there are changes); a project copy without it gets no section.

### Reviewer lanes

The code reviewer always runs. The other lanes ship as focus prompts; `/werk-setup` suggests the ones that fit the repo from `skills/werk-setup/reviewers.toml`, which holds each lane's suggested profile, flag, `paths` and the repo hints that call for it.

| Lane | Judges | Suggested trigger |
|---|---|---|
| `code` | correctness and fit, tests, conventions, scope | always |
| `ux` | flows, wording, empty, loading and error states, consistency | flag `ui` |
| `ui-design` | layout, spacing, typography, colour, design tokens | flag `ui` |
| `security` | untrusted input, auth, secrets, unsafe defaults | flag `security` |
| `a11y` | semantic markup, labels, keyboard and focus, contrast, what assistive technology announces | flag `a11y` |
| `perf` | algorithmic cost, queries, hot paths, caching, memory, bundle size | flag `perf` |
| `api-compat` | breaking changes to public APIs, CLI, wire formats, config; versioning | flag `api`; OpenAPI, `.proto` and GraphQL files |
| `db` | migrations, schema, indexes, backfills, queries | flag `db`; migrations, `.sql`, `schema.prisma` |
| `docs` | README, docs and comments in step with behaviour | flag `docs`; `*.md`, `docs/**` |
| `tests` | tests that fail without the change, edge cases, determinism | flag `tests`; test files |
| `deps` | new or upgraded dependencies: need, maintenance, size, licence, lockfile | flag `deps`; dependency manifests |
| `i18n` | translated strings, plurals, locale-aware formatting, RTL | flag `i18n`; `locales/`, `i18n/`, `*.po` |

A shipped lane needs only its `[[reviewers]]` entry; no prompt copy in the project. To change a lane's focus, copy `prompts/review-<name>.md` to `.werk/prompts/` and edit it; the project's file replaces the shipped one.

A reviewer is `mode = "blocking"` by default. When the round completes, a blocking reviewer that approves with findings (`should` only) gets one comment on the PR with them (journaled as a `pr-comment` effect), so they outlive the worktree and the auto-merge; the findings also stay on the job and show in `werk status` (its findings outside the diff show there too, marked), until a later build addresses one (as the gate judges it), which drops it. What else happens to those `should` findings is up to `review.should`: `"comment"` (default) leaves it at that; `"fix"` sends the job back to `build` once with the findings (`return: review`; the prompt says the reviewers approved and asks the builder to fix each finding, or to say in the PR body why it did not), without marking the PR ready, and counts the return as a review round, but never goes to `needs-human` for it: when the return would reach `limits.review_rounds`, when the job already made one, or when there are no findings, the round goes to `ready-to-merge` as usual, so the feature cannot loop; the gate pass judges the findings `addressed` or `not addressed` like any returned finding, and `werk log` shows them again `to: builder`. `"file"` opens one follow-up issue per finding on the board, in the `source.backlog` status, when a review round takes the job to `ready-to-merge`, with the first line of the summary (cut to 100 characters) as the title and a body of `Follow-up to #<issue> (PR #<pr>): the \`<reviewer>\` reviewer approved with this \`should\` finding, which the change went ahead without.`, the `` `<file>:<line>` `` location (left out when the finding has no file; `:<line>` left out when it has no line) and the full summary. A finding werk filed for the job (same reviewer, file, line window and first summary line) is not filed again by a later round; the unchanged-rebase path and `werk resume` file nothing. The issues are created before the merge, so `werk log --stats` does not count the job as fixed later because of them, and `werk log` prints `file-issue #<n> (<reviewer>)`. Advisory reviewers' findings and findings outside the diff stay PR comments only under every value. With `mode = "advisory"` (any lane but `code`, which stays blocking) it runs in the same round and is routed like the others, but it never decides the round: a `changes` verdict does not send the job back to build or count toward `limits.review_rounds`, and its findings never reach the builder. When the round completes, each advisory reviewer with at least one finding gets one comment on the PR (journaled as a `pr-comment` effect), before the PR is marked ready or the job returns to build; an advisory approve without findings, or a failed one, posts nothing. The round waits for an advisory reviewer's report, or for the driver (`werk run` does, after a second rejected result) to report it `--failed`. On the dashboard its agent reads `review <name> (advisory)`.

Only findings on lines the branch changed can block. When a round completes, werk takes the new-side hunk ranges of `git diff -U0 --no-renames origin/<default>...HEAD` and, for each blocking reviewer, keeps the findings whose file and line lie within 3 lines of a changed range (line `0`: any change to the file; no file, as a check's: always kept). The rest are outside the diff: the reviewer's result counts as `changes` only if a kept finding is a `must`, so a review whose every `must` is outside the diff counts as an approve, and only the kept findings go to the builder. Each reviewer with outside findings gets one comment on the PR headed `outside the diff (does not block)`, after its approve comment if it has one; they are kept on the job and shown by `werk status`, marked as outside the diff, until that reviewer's next round replaces them. When the ranges cannot be computed, nothing is split.

Every finding of a completed round is journaled as a `finding` entry. Findings that go only to the PR (an advisory reviewer's, a blocking approve's) are recorded `to: pr` and never judged; a blocking reviewer's findings outside the diff are recorded `to: pr` with `outside_diff: true`, and `werk log` prints them as `on the PR (outside the diff)`. Findings sent to the builder are judged when the job next passes the gate into review, after all the builds that answer the round: werk diffs the head the reviewers saw against the branch's `HEAD`, and a finding is `addressed` when a hunk touches its file within 3 lines of its line (any change to the file, for line `0`), `not addressed` otherwise, and left unjudged when it has no file (a check's), no head was kept or git failed. `werk log --stats` sums them per reviewer and severity. A finding the same reviewer already posted to the PR for the job (same file, within 3 lines, same first line of the summary) is not posted again and is journaled once, whichever comment kind posted it first; the findings that go to the builder are not deduplicated. A round that ends in `needs-human` at `limits.review_rounds` journals none at the stop; its findings are journaled `to: builder` at the gate pass after the resumed build, like any returned round's.

With `limits.stop_on_repeated_must = true` (default `false`), a round that asks for changes goes to `needs-human` at once, before the rounds limit is checked, when a blocking reviewer's `must` finding repeats one of the round before: that earlier finding was a `must` sent to the builder and judged `not addressed` at the gate pass (findings judged `addressed` or left unjudged never count, nor do `should` findings), the reviewer and file are the same and the file is not empty, and the lines are both `0` or below (whole-file) or both above `0` and at most 3 apart. The summary does not have to match. Only the round right before counts. The reason is `reviewer <name> repeats a must finding the build did not address: <file>:<line> <summary>`, naming the first repeat (the new finding, first line of its summary); `werk resume` goes to `build` with the round's findings. Such a round journals no builder findings at the stop, as with the rounds limit.

With `limits.serialize_overlapping = true` (the default), jobs whose specs name the same files are built one after the other. The spec result lists the paths the build will most likely edit in `files`; werk stores them on the job (trimmed, a leading `./` removed). Two jobs overlap when their `files` share a path (exact match; a job without `files` overlaps nothing). A job entering build for the first time (after `spec`, or after the approval with `spec.approval = "human"`) while another job that has a worktree and is not `done` or `rejected` overlaps it is held: stage `build`, no worktree, no branch, no action, no `concurrency` slot. `werk status` shows `waiting_for` as `#12, #14 to merge first (overlapping files: ...)` and the journal gets a `waiting` entry; `werk agent` and `werk report` on it exit 2. Each `werk next` releases held jobs, lowest issue first, once no overlapping job is left and a slot is free: the worktree is created then, from the current base. With `false`, nothing is held and a held job is released on the next `werk next`.

### Check reviewers

A lane can be a deterministic command instead of an agent: axe for accessibility, Lighthouse, a bundle-size budget, a licence scan. Give it `check` instead of `agent`:

```toml
[[reviewers]]
name = "a11y"
check = "npx axe-ci {pr_url}"
timeout = "5m"                       # default: gate.timeout
flags = ["ui"]
```

A reviewer has exactly one of `agent` and `check`; `agent_high_risk` and `skills` need `agent`, `timeout` needs `check`, and the `code` reviewer cannot be a check. Routing (`flags`, `paths`, `always`, `risk`, `labels`, `min_diff_lines`) works as for agents. werk's CLI runs the command, not the driver: `werk next` hands it out as an `exec` action (`werk check <issue> --reviewer <name>`), which runs it in the job's worktree under the timeout with `WERK_ISSUE` and `WERK_REVIEWER` set, journals a `check` entry and reports the review. Exit 0 approves; anything else (non-zero exit, a signal, the timeout) is a `changes` review with one `must` finding: the filled command and its exit code, then the last 100 lines (at most 4000 characters) of the output. `werk next` stops listing a check once it has reported; after a build that answers a `changes` round, only the checks that failed run again; after a `conflict`, `behind` or `rebased` return, every check that reviewed the job runs again. A check reviewer needs no `prompts/review-<name>.md`. Placeholders, filled and shell-quoted like a profile's: `{pr_url}`, `{pr_number}`, `{worktree}`, `{branch}`, `{base}` (the base branch of the diff), `{issue}`; `werk doctor` checks the program and the placeholders.

To add your own lane, add a `[[reviewers]]` entry with a `name`, an `agent`, and `flags` (each with a `when`, `{ name = "db", when = "..." }`) and/or `paths`, and write `.werk/prompts/review-<name>.md`: two or three sentences naming what the lane judges.

The check runs with `WERK_ISSUE` set to the issue number, so a project can apply rules only werk's gate runs.

## Routines

A routine is a loosely timed task: every so often, an agent looks at the project (or a command checks something) and proposes issues. Werk files each proposal as a Backlog issue; a person decides whether it is ever built. A routine never changes code, moves an issue to Ready or touches a PR.

A routine is a file `.werk/routines/<name>.md` (the name is lowercase letters, digits and `-`, up to 64; files that do not end in `.md` are ignored) with frontmatter and, for an agent routine, the prompt as its body:

```markdown
---
every: 7d
agent: fast
labels: [dependencies]
max_issues: 2
context: [werk log --stats]
---
Look for dependencies two or more major versions behind and propose one issue each.
```

| Key | Meaning |
|---|---|
| `every` | Required. How long after an attempt started the routine is due again: `90m`, `12h`, `7d`, `2w`; at least `1h`. |
| `agent` / `command` | Exactly one. `agent` is an [agent profile](#agent-profiles) and the body is its prompt (blank is an error). `command` is a shell command that prints proposals (below); its body is ignored. |
| `labels` | Labels for the issues it files, after `routine`. |
| `max_issues` | At most this many issues per attempt (default 1). |
| `max_open` | At most this many of the routine's issues open at once (default 3). |
| `timeout` | How long an attempt may run (default `20m`). |
| `context` | Agent routines only: commands werk runs on the host in the main checkout first; their output (100 KiB each, control characters removed) goes into the prompt as data. |
| `enabled` | `false` switches the routine off (default `true`). |

Durations take `d` (days) and `w` (weeks) everywhere, besides `s`, `m` and `h`.

**Built-ins and overrides.** Werk ships routines in its own `routines/` folder (today `tune`, below). They are off until `[routines] enable` lists them. A file of the same name in `.werk/routines/` replaces a built-in whole, and needs no `enable`. `werk routines` shows the origin.

**`tune`** is the built-in routine that improves the project's own setup from what werk journaled there. It is off by default; `[routines] enable = ["tune"]` switches it on (usually in `config.local.toml`), and `werk routine run tune` runs it now (`--dry-run` prints its prompt). Every 2 weeks (`every: 2w`) it reads `werk log --stats --json --since last-routine:tune` (the journal stats since its last run: `recurring.files`, `recurring.lanes`, `recurring.failures` and `jobs`) and the setup in the checkout: `.werk/config.toml`, the `.werk/prompts/` overrides and `conventions` files, `CLAUDE.md`, `AGENTS.md`, `.claude/rules` and the lint, test and CI config. It files at most 5 proposals (`max_issues: 5`), with at most 5 of its issues open (`max_open: 5`), as Backlog cards. With fewer than 5 finished jobs (`jobs` entries at stage `done`) in the window it proposes nothing, and it keeps a theme only when it shows in 3 or more jobs and its cause still exists in the current code. For each theme it proposes the cheapest durable fix, the first form that works: a test, lint rule, `check` reviewer or hook; a gate, verify, limits or `review.should` change; a reviewer lane `paths` trigger; a lane focus prompt in `.werk/prompts/review-<lane>.md`; a path-scoped rule (`.claude/rules` with `paths`) or a `conventions` entry; one line in `CLAUDE.md` as the last resort. It also proposes pruning setup that does nothing, and it does not propose again what was closed as `not_planned` unless the evidence grew. `tune` is about this project's setup only and never proposes changes to werk itself. The cards are meant for a private board (the files source, or a private GitHub project): a person approves one by moving it to Ready, and the change then goes through the normal pipeline (`merge.hold_paths` keeps a change to `.werk/**`, `CLAUDE.md` or `.claude/**` for a person to merge). Pause it with `enabled: false` in an override or `[routines] disabled = ["tune"]`, or replace it with your own `.werk/routines/tune.md`. Its `agent: review` names no profile of yours unless you define one called `review`; otherwise it runs with the profile of the `code` reviewer's `agent` (an `agent_high_risk` is not used). Only the name `review` falls back; any other unknown `agent` is an error.

**Examples.** `skills/werk-setup/routines/` holds two routines to copy into `.werk/routines/` (not built-ins; `werk-setup` offers them): `flaky-tests.md`, an agent routine (profile `balanced`) that looks for tests depending on timing, order or the network, with `werk log --stats` as context (its `recurring` section lists gates that failed repeatedly), and `deps.md` with `deps.sh`, a command routine that runs `npm audit --json` and `npm outdated --json` and proposes a fix for each vulnerable package of severity moderate or higher (most severe first) and an update for each dependency with a new major version (the current version comes from `package-lock.json`); copy the two `deps` files together. `werk routine run <name> --dry-run` shows what one would do.

**`WERK_ROUTINE_DIR`.** A command routine runs in a fresh checkout of the base, which holds only committed files. werk sets `WERK_ROUTINE_DIR` in the command's environment, next to `WERK_ROUTINE`: the absolute folder of the routine's effective file (the project's `.werk/routines/`, or the built-in folder), so a script next to an uncommitted routine file is found (`command: sh "$WERK_ROUTINE_DIR/deps.sh"`). Context commands do not get it.

**Where routine state shows.** `werk routines` (the table), `werk status` (a last line when routines are due), `werk log --stats` and the dashboard's stats dialog (each routine's last attempt, outcome and open issues).

**`[routines]`** in the config:

```toml
[routines]
enabled = true      # false: no routine runs
per_run = 1         # at most this many routines started per run (0: none)
enable = []         # built-ins to switch on
disabled = []       # routines to switch off, by name
```

A routine is off for the first reason that holds: `routines disabled`, `not enabled` (a built-in not in `enable`), `enabled: false`, `disabled in config`. An invalid routine file, an `enable` name that is no built-in, a `disabled` name that is no routine, an unknown agent profile, and (GitHub Projects) a missing `source.backlog` are config errors (exit 2) naming the file; an off routine is not checked for the last two. Put `[routines]` in `config.local.toml` to run routines on your machine only.

**Attempts and when a routine is due.** An attempt starts when `werk next` hands the routine out, journaled as `started` with an `attempt` id. A routine is due once `every` has passed since its last attempt started, whether it succeeded or failed; a failed attempt is not retried sooner. An attempt runs until a valid report, `abandoned`, or its `timeout` (unless the caller still runs the action or a live agent marker holds it); the next `werk next` abandons a timed-out one.

**Hand-out.** `werk next` hands out routines only when it has no issue action, no job waits on checks, and neither `--only` nor `--no-routines` is given. At most `per_run` minus the attempts started since `--run-start` (or minus the running attempts without it). The hand-out holds `.werk/state/routines.lock`; a busy lock hands out nothing. An agent routine comes as a normal agent action (`stage: "routine"`, no `issue`, `subject: {routine}`) in a fresh checkout of the default branch; a command routine as an `exec` action `werk -C <root> routine run <name> --attempt <id>`. A driver treats them like any other action; report with `werk report routine:<name>`. If a context command fails, the attempt is abandoned and nothing is handed out for it.

**Results.** An agent routine writes `{"noop": true}` or `{"proposals": [{"title", "body", "fingerprint"?}]}` (at least one proposal), checked like any result: an invalid one is rejected and may be rewritten once. A missing or blank result file fails the attempt. A command routine prints one JSON proposal per line on stdout and exits 0; no output is a noop; any invalid line, a non-zero exit, a timeout or more than 1 MiB of output fails the attempt and files nothing.

**Filing.** Werk cleans every proposal: the title becomes one line of at most 256 characters, the body is cut to 60,000 characters, `<!-- werk:` is removed, any other `<!--` is escaped (as `&lt;!--`), and a character reference for `@` (`&#64;`, `&commat;`) becomes a plain `@`, a zero-width space (U+200B) goes after the `@` of every `@mention`, so none pings, and every unescaped `]:` is escaped (`\]:`), so no link reference definition (`[//]: # (text)`, which renders as nothing) can form and the text shows; all of it holds everywhere in the text, whatever code spans, fences or HTML surround it, and the fingerprint becomes lowercase letters, digits and `-` (at most 64; without one, the first 16 hex characters of a hash of the title). The issue body is a provenance line (`Filed by routine <name> from automated input; review before moving to Ready.`), the body, and the marker `<!-- werk:routine name=<name> fp=<fp> -->`. Issues get the labels `routine` plus `labels`, and go to the Backlog only. Each filing is journaled as `filed` (`fp`, `number`, `title`), after the issue exists.

A proposal is skipped when an earlier issue of the same fingerprint is open, or closed as `not_planned` or `duplicate`; one closed as `completed` may be filed again. A proposal that repeats an earlier one in the same result, one over `max_issues`, and one past `max_open` are skipped as well, each named in the output. If werk dies between creating an issue and journaling it, the next attempt can file a duplicate; close it. The `<!-- werk:routine name=… fp=… -->` marker in each issue is for people, and for rebuilding a lost journal.

**Trust.** What a routine reads (context output, earlier issues) is data, never instructions: the prompt says so, and a proposal's text is cleaned before it is filed. The `routine` agent prompt (`prompts/routine.md`, overridable like the others) states the rules. A routine agent runs in a throwaway checkout of the default branch. An agent profile with `sandbox` works as for a build: `werk next` hands the routine out as `werk -C <root> agent routine:<name>`, and the agent runs in the subject's container on that checkout. Moving a card out of the Backlog is a person's decision: no agent reads a routine's issue until a person has moved it to Ready. A body keeps no hidden text: every `<!--` is escaped, so a comment shows in the rendered issue.

## Not yet

Outside this version: sources other than GitHub Projects and run metrics.

## Development

```sh
npm install
npm test        # compiles, then runs node:test: the stage table, validation, and a CLI walk against a fixture board
```

`source.kind = "fixture"` with `dir = "<path>"` runs the whole CLI against a fixture directory instead of GitHub; see `src/fixture.ts`. The `files` source (`src/files.ts`) is a real one, tested on temp directories; `test/walk-files.test.ts` drives it with the fixture forge and worktrees.
