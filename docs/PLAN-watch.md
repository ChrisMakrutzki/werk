# werk: watch mode, plan

Today a driver runs until nothing is left and exits; new Ready issues wait for the next `/werk` or the next cron tick. This plan makes `werk run --watch` stay up and pick new issues up as they arrive, and turns `/werk` into a console for it.

The setup it is built for: one Rex tab, two panes. The **watcher** (`werk run --watch`) runs in one pane; the **steerer**, an agent chat (Claude Code, Codex, Pi, any harness), runs in the other. `/werk` in the chat starts the watcher pane, tells the user what it is doing, wakes on what needs them, and steers from chat until the user says stop. Work through the milestones in order; each ends on a completion criterion. Commit only when the user asks.

## Decisions

- **The watching lives in `werk run`, not in the chat.** A chat that polls `werk next` spends context on every tick and dies with the session. `werk run` already has the loop, signals, stall and loop stops, live logs and session resume; `--watch` only changes what it does when idle. The steerer starts no agent.
- **The watcher runs in its own terminal, not as the chat's background task.** Claude Code's background Bash tasks are reported to be killed in long sessions (SIGTERM/SIGHUP after minutes of idle, across compactions; open issues), and every harness has its own rules for background shells. A Rex pane is visible, outlives a chat restart or compaction, and is the same for every harness. Outside Rex: a detached process with its output in `.werk/state/driver.log`.
- **Everything the steerer does is a `werk` command.** That is what makes it harness-neutral: queue (`issue new --ready`, `issue move`), answer (`resume --answer`), `drop`, `spec edit`, `status`, `log`, plus the new `werk driver` and `werk events`. `SKILL.md` stays generic; how to wait and wake lives in the per-harness file, as today (`CLAUDE-CODE.md`, new `CODEX.md`, `PI.md` as needed).
- **Waking the steerer: werk offers two generic hooks, the harness file picks.**
  - `werk events --wait [--since <t>]`: blocks until the next event a person cares about, prints it, exits. Any harness can run a blocking shell command, so this is the lowest common denominator.
  - `[run] notify = "<command>"`: the watcher runs it per event with the lines on stdin. In this setup the watcher is a rex-crew **service** of the chat (`spawn.lua service=true`), and notify is `send.lua to="$REX_CREW_OWNER"`: the postman types the event into the chat pane (and holds it while the chat is blocked on a question), uncapped by the wake limit, so any harness in Rex wakes without a listener. The postman also tells the chat once when the watcher exits or its pane is closed, a hard kill included. notify still sends only events that need the user, batched, with text that stands alone (`werk: W-12 needs you: <question>. Answer with werk resume W-12 --answer "…"`).
  - Claude Code can also use Monitor on `werk events --follow` (re-armed every 30 minutes with `--since`). Claude Code channels (an MCP server pushing into the session) would fit best, but are a research preview, need `--dangerously-load-development-channels` for a custom server and do not exist in other harnesses: not now.
- **One driver at a time becomes enforced.** Today it is only documented. Both drivers take a driver lock; a second one refuses with who holds it.
- **The machine stays pure, the CLI stays model-free.** Pause is an input to `engine.next` (claim nothing), not a new job state. The watcher never calls a model outside agent actions.
- **Lessons from OpenAI's Symphony** (an always-on Linear→Codex orchestrator, same shape): reconcile before dispatch every tick (werk's `next` already does), stall detection on event silence (werk has it), capped exponential backoff for failed actions instead of a hot loop, re-read the config each tick and keep the last good one on an invalid edit, and the tracker as the steering surface. It has no single-instance lock; werk adds one.

## Milestones

### 0. `werk run` on werk itself (done 2027-01-02)

As done: `[run] model_command` and `model_resume` from `config.example.toml` (`claude -p`, `bypassPermissions`, on the host). `werk run --only W-295` took the issue from claim through intake, spec, build, gate, code review and merge (PR #302) alone in 7 minutes, then exited 0; `werk logs` showed the agent live. The repo has no CI checks, so the merge did not wait.

- `.werk/config.local.toml`: `[run] model_command` and `model_resume` as in `config.example.toml`.
- One live `werk run --only W-<n>` on a small issue, end to end; `werk logs -f` works while it runs.

*Done when* that issue is merged by `werk run` alone and the journal shows every stage.

### 1. Driver lock (built 2027-01-02)

- `.werk/state/driver.json`: `{mode: "run"|"session", pid, only, started, seen}`, created exclusively (temp file linked into place). A stale lock is taken over and the taker says so on stderr: a run whose pid is gone, a session lock unseen for 2h, a file that does not parse. `paused` and the `watch` mode come with milestones 2 and 3.
- `werk run` takes it for its lifetime, marks it seen each pass, and removes it on exit, signals included; a live holder makes it exit 2. The session loop runs `werk driver claim [--force]` and `werk driver release`; its `next`, `started` and `report` mark it seen. `werk next` refuses while another process's live `werk run` holds it.
- `werk driver status [--json]`: holder, since, last seen, and the running actions while it is live.
- `werk status` ends with a `driver:` line; the dashboard and factory headers show `▶ werk run`, `▶ session` or `driver gone`.
- Deferred to milestone 4: journaling driver events. Journal entries need an issue or routine subject today; events will add one for the driver.

*Done* (`test/driver.test.ts`, a dashboard header test; full suite green).

### 2. `werk run --watch` (built 2027-01-02)

As built: sources may name a local folder to watch (`Source.watchDir`: the files source's issues, the fixture's), so the wake-up is tested through the fixture. A given-up action starts again when its job's journal shows a transition, a spec edit or a claim. Config reload happens on each idle wake and applies to actions started afterwards. `handled`/`givenUp` are not pruned (small). Tests: `test/watch.test.ts`.


- When idle (no action, nothing running, no reported result pending) it sleeps `[run] poll` (default `2m`) and asks `next` again; the checks wait folds into the same sleep.
- Files source: `fs.watch` on `.werk/issues/` wakes it early. GitHub source: polling only.
- The config is re-read each tick; an invalid one keeps the last good config and emits a `driver` event. Running agents keep the config they started with.
- A failed action no longer ends anything: it is journaled and retried with backoff (1m, 2m, 4m … capped at `[run] max_backoff`, default 30m); `givenUp` stays as today for second rejections.
- Routines: due routines run like in any run; `per_run` counts per local day in watch mode.
- werk on werk: a watcher whose own `dist/` changed (the merge's `after_update` rebuilt it) re-execs itself when idle, so it never runs half-old code.
- Exit only on a signal, `werk driver stop`, or a fatal error (auth, no config at start). `--watch` with `--once` is a usage error; with `--only` it exits when that job is done.

*Done when* a fixture walk (short poll via an option like `checksIntervalMs`) shows: idle, an issue set ready, claimed and driven to done, idle again, a failing action backed off, exit 0 on `werk driver stop`.

### 3. Control (built 2027-01-02)

As built: `paused` and `stopping` live in the lock, written through a serialised update (`updateDriver`) so the watcher's heartbeat never loses a pause. Pause also starts no routine. The watcher watches the state folder for `driver.json` and wakes only when `paused` or `stopping` changed (its own heartbeat rewrites the file). A plain `werk run` honours both at its next pass; a paused session lock makes `werk next` claim nothing. Tests in `test/watch.test.ts` and `test/driver.test.ts`.


- `werk driver pause|resume`: claim nothing new / claim again; jobs in flight keep moving. Written to `driver.json`, journaled.
- `werk driver stop`: start nothing more, wait for running actions, exit 0. `stop --now`: SIGTERM, as today.
- The watcher sees changes through `fs.watch` on `driver.json`, with the poll as fallback. `engine.next` takes `claims: false`.

*Done when* walk tests cover pause (a ready issue stays unclaimed, an in-flight job still reaches done), resume, stop and stop --now.

### 4. Events and notify (built 2027-01-02)

As built: driver notes go to their own log, `.werk/state/driver.jsonl`, not the journal (no driver subject needed). There is no `idle` driver event: a watcher goes idle after every job, and the chat has nothing to do about it. `src/events.ts` holds the kind table and turns journal entries and notes into self-contained lines; `EventReader` tails both files by byte offset. `--since` is strictly after. `werk run` (every mode) collects needs-you events every second and runs `notify` per batch, flushing at the end and before a restart; a crash is sent directly. Tests: `test/events.test.ts`, doctor's `run notify` row in `test/validation.test.ts`.


- One table in code of event kinds a person cares about: claimed, needs-human (with the question), needs-info, spec-review, PR ready to merge, held merge, merged, given up, routine filed, driver started/paused/idle/stopped/crashed/config-invalid. Each marked `needs_you` or not.
- `werk events [--follow | --wait] [--since <t>] [--json]`.
- `[run] notify`: run per `needs_you` event (batched within `[run] notify_batch`, default 1m), the lines on stdin, failures only logged. `doctor` checks the command exists.

*Done when* a fixture walk gives exactly the expected event lines, `--wait` returns on the next one, and a fake notify command receives the batched lines.

### 5. `/werk` as console (written 2027-01-02; the live check is open)

As built: `SKILL.md` is the console, the old loop moved unchanged to `LOOP.md` (`/werk loop`), and `CLAUDE-CODE.md` has a console part (detached start with `nohup`, Monitor on `werk events --follow --needs-you`) before its loop part. A new issue from chat is created in backlog, given its body, then moved to ready, since a ready issue is claimed within seconds. `notify` goes in `.werk/config.local.toml` once the user agrees.


- `/werk`: `werk driver status`. No driver: in Rex, start `werk run --watch` as a rex-crew service beside the chat (`spawn.lua service=true name="werk watch" split=right`); outside Rex, detached. Another driver: say so and attach to it.
- Then, per harness file: Claude Code waits with Monitor on `werk events --follow` or relies on notify; other harnesses rely on notify in Rex, else a `werk events --wait` loop.
- On start and on "status?": one line per job from `werk status --json`, plus the driver line.
- Each event: one line; a needs-human question is asked and answered with `werk resume <n> --answer`.
- Chat steering: "build X" → `werk issue new "X" --ready --no-edit` with the body from chat; "do W-12" → `issue move W-12 ready`; "pause"/"go on" → `werk driver pause|resume`; "stop" → `werk driver stop`, "stop now" → `--now`; "drop W-12" → `werk drop`; "change the spec" → `werk spec edit`.
- After a compaction or a new chat, the skill rebuilds its view from `werk driver status`, `werk status` and `werk events --since <driver started>`, never from chat memory.
- `/werk <issue>` = a watcher with `--only`. The old session-driven loop stays as `/werk loop` for projects without `model_command`.
- `config.example.toml` gains a commented `notify` for rex-crew; `.werk/config.local.toml` here sets it.

*Done when* live in a Rex tab, once with Claude Code and once with Codex: `/werk` opens the watcher pane, an issue filed from chat is built and merged, a blocked build's question wakes the chat and is answered there, pause and stop work, closing and reopening the chat reattaches, and a second `/werk` refuses to start another watcher.

### 6. Docs (built 2027-01-02)

As built: no "not a daemon" line was left to drop. The reference gained a launchd `KeepAlive` example (and the systemd equivalent) for `--watch`; doctor warns when model profiles exist without `[run] model_command`; `/werk-setup` asks about `/werk` versus `/werk loop`.


- `docs/reference.md` Drivers: `--watch`, the lock, `werk driver`, `werk events`, `notify`; drop "`werk run` is not a daemon"; a launchd `KeepAlive` example.
- README drivers and "How I use it"; `config.example.toml` (`[run] poll`, `max_backoff`, `notify`, `notify_batch`); `doctor` for `notify` and a missing `model_command`.

## Not in this plan

Claude Code channels, an HTTP status API (Symphony has one; werk's CLI and state files are the API), spend limits per day, several projects in one watcher.

## Settled

- The session loop stays as `/werk loop`.
- `[run] poll` default `2m`.
- The milestones are built by hand in sessions, not through werk.
- Pause stops new claims only.
- Waking the chat in Rex: rex-crew services (built in rex-crew 2027-01-02, uncommitted at the time).
