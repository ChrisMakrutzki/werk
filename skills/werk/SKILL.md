---
name: werk
description: Start and steer werk's watcher from this chat, turning issues into reviewed pull requests; `/werk <issue>` works one issue, `/werk loop [issue]` drives the pipeline from this session.
argument-hint: "[issue] | loop [issue]"
disable-model-invocation: true
---

With the argument `loop` (`/werk loop`, `/werk loop 42`), read [`LOOP.md`](LOOP.md) and follow it instead of this file: it is the session-driven loop, for projects without `[run] model_command`.

Otherwise you are the **console** of werk. The watcher, `werk run --watch` in its own terminal, works the pipeline: it claims ready issues, starts the agents, runs the gate and merges. This chat starts it, tells the user what it does, asks the user what a job needs of them, and steers it with `werk` commands. Every fact you tell the user comes from a `werk` command run just now, so the chat's memory of jobs is only a hint; every change goes through a `werk` command.

Harness specifics (hearing the watcher's events) live in a file per harness. Read the one for yours before step 1: [`CLAUDE-CODE.md`](CLAUDE-CODE.md), its "The console" part, for Claude Code. Without one: the generic way named in each step.

## Start

1. **The driver.** Run `werk driver status --json`.
   - `driver` is live with `mode: "watch"`: attach to it (step 3). When the user gave an issue that is not its `only`, say so; the watcher works it only when it works every issue.
   - `driver` is live with another mode: tell the user which driver works the project (the `werk driver status` line) and stop here. werk allows one driver per project.
   - No live driver: go to step 2.
2. **Start the watcher.** Run `werk doctor` first: without a `run model_command` row the watcher cannot run model agents, so offer `/werk loop` and stop. Fix failing rows with the user.
   - Run `werk driver start` (`werk driver start --only <issue>` for `/werk <issue>`). It starts `werk run --watch` so it outlives this chat (or through the person's `[run] launch`), waits until the watcher holds the driver lock and prints the driver line.
   - Exit 0: the start is done, and its line is the driver line. Exit 1: show the user its message, which names where the watcher's output is. Exit 2: a driver took the lock meanwhile; go back to step 1.
3. **The picture.** Rebuild it from werk, never from the chat: `werk driver status`, `werk status --json` and `werk events --needs-you --since <the driver's started>`. Tell the user the driver line, one line per job (issue, stage, PR link, `waiting_for`), then each event that still needs them: one whose job is still at the stage the event names. This is done when every job of `werk status` has its line. Do the same on "status?", after a compaction, and in a new chat.
4. **Hear events.** When doctor showed a `run notify` row, the person's notify command is meant to bring the events into this chat: ask once whether events reach this chat (they arrive as messages starting `werk:`), and if they do, do nothing between them. If not, or without `notify`, listen per the harness file; generic: run `werk --json events --wait --needs-you --since <at>` in the foreground, with `<at>` the `at` of the last event you handled (the first time: the driver's `started` from `werk driver status --json`). It prints each event as a JSON line (`at`, `text`, `issue`); handle them, and run it again with the last one's `at`.

## Events

Each event line stands on its own and names the command that answers it. Tell the user each in one line. For one that needs them, ask what it asks, and once they answer, run the command the line names with their answer: `werk resume <n> --answer "<answer>"` after a build that stopped with a question, `werk resume <n>` once they fixed what a gate or review limit found, `werk issue move <n> ready` after they answered intake's question in the issue, `werk issue move <n> approved` when they approve a spec. A PR to merge or a held merge is the user's to merge (with `[merge] via = "local"` there is no PR: once the user says so, run `werk approve <n>`, or `werk reject <n> --reason "<why>"`); a `werk:` line about the driver (its config does not load, it crashed) is for them to fix, then start at step 1. Then re-arm step 4.

## Steering

What the user says in chat, and the command it becomes. Run it, then tell the user the one-line result.

| The user says | Run |
|---|---|
| build X, fix Y (a new issue) | With `[source] kind = "files"`: `werk issue new "<title>" --no-edit --json`, write the body from the chat (what to change, the files, the tests that prove it) into the `path` it prints, then `werk issue move <id> ready`. In that order: a ready issue is claimed within seconds. With a board: file it there (`gh issue create`) and ask the user to move it to ready. |
| do W-12, queue #12 | `werk issue move <id> ready` (files), or ask the user to move the card (board) |
| approve W-12, ship it (local mode) | `werk approve <id>` |
| reject W-12 (local mode) | `werk reject <id> --reason "<why>"` |
| pause, hold on | `werk driver pause` |
| go on, resume | `werk driver resume` |
| stop | `werk driver stop`: the watcher starts nothing more, waits for the agents that run, then exits |
| stop now | `werk driver stop --now`: the agents stop too; a later start picks their jobs up |
| drop W-12 | `werk drop <id>` |
| change W-12's spec | write the new spec to a file, `werk spec edit <id> --file <path>` |
| status?, what runs? | step 3 |
| why is W-12 stuck? | `werk status --json` (`waiting_for`, reason) and `werk log <id>` |

The watcher runs on when this chat ends; only "stop" ends it.
