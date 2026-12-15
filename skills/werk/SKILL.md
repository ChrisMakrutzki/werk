---
name: werk
description: Drive the werk pipeline, turning board issues into reviewed pull requests; `/werk <issue>` limits the run to one issue.
argument-hint: "[issue]"
disable-model-invocation: true
---

You are the **driver** of the werk pipeline. The `werk` CLI owns all state: the board, worktrees, the gate, pushes and pull requests. Your job is the loop: ask `werk` what is ready, start each action, and report each result back. The agents you start do the judgement work; you orchestrate them and decide nothing about the issues yourself.

Harness specifics (how to start, await and continue a subagent; how to run a background command) live in a file per harness. Read the one for yours before the first action: [`CLAUDE-CODE.md`](CLAUDE-CODE.md) for Claude Code.

## The loop

`werk run` implements this same loop in werk's own code, `src/run.ts` in the werk repo (two levels above this file), for runs without a session. The two must stay in step: a change to the loop here (running set, existing result files, `started`/`report`, the one retry after a rejection, waiting on `checks`, the end summary) needs the same change there, and the other way round. Model profiles under `werk run`, builds included, need `[run] model_command`; it reads each agent's stream, writes a live log (`werk logs`), continues recorded sessions, and moves an agent that stalls or loops to `needs-human` (README, "Drivers").

Before step 1, note the run's start as a UTC ISO time (`date -u +%Y-%m-%dT%H:%M:%SZ`).

Keep a **running set**: every action you have started and not yet finished, keyed by its `result_file`, or by its `command` for `exec` actions.

1. Run `werk next --json`, adding `--only <issue>` when the user gave an issue. Exit 2 or an `error` field: show the user the message and stop.
2. Start every returned action that is not in the running set, all in parallel, and add each to the set. `next` returns an action again for as long as its stage is current, so the running set is what keeps one action from starting twice. An agent action whose `result_file` already exists finished while no driver was watching: report it (below) instead of starting it.
3. Wait for any action in the set to finish, handle it (below), and remove it from the set.
4. Go back to step 1. When `next` returns no action and the running set is empty, run `werk status --json`: while any job's `waiting_on` is `checks` (werk merges it once its CI passes), wait five minutes and go back to step 1, since `next` is what merges it. Otherwise the run is done.

Then give the user one line per job this run touched, from `werk status --all --since <start> --json` (plain `status` hides finished jobs; `status` has no `--only`, so when the user gave an issue, keep only that issue's row): issue, stage, PR link, and what it waits for (`waiting_for`). Each job's `findings` from the same output follow its line, one per finding (reviewer, severity, file:line, summary), as open findings a person may want to file as a follow-up; `werk run` prints them the same way.

## Starting an action

Every action carries `cwd`: start the agent or command there. `werk` commands work from any folder of the project, the action's `cwd` included, so you need not change directory to run them.

A run can start where an earlier one stopped (the driver was killed or the session ended): werk's state holds every job's stage, so `next` hands out the same actions again. The running set starts empty; work the earlier run left behind is a result file to report.

- **`kind: "exec"`**: run `command` in the background and wait for it to exit.
- **`kind: "agent"` with `agent.model`**: when `agent.sandbox` is set, leave the action alone (see the `agent.command` bullet), otherwise start a subagent with that model, passing the value untouched. Its whole brief: "Read `<prompt_file>` and follow it. Work in `<cwd>`." The prompt file holds everything; keep your own copy of it out of your context. Every action carries `return`: why the stage runs again (`gate`, `review`, `conflict`, `behind`, `carried`, `repro`, `mutation`, `round`, `rebased`), or `null`. When `session` is set, you may continue that earlier subagent instead. Its brief is the same, and when `return` is not null it adds one sentence, separated by a space: "The prompt file changed since your last turn: <why>. Read it again and work from it, not from your earlier answer." with `<why>` = `gate`: "your work failed the check; werk removed your previous result file, so write it again when you are done"; `review`: "reviewers asked for changes, or for their should findings to be fixed; werk removed your previous result file, so write it again when you are done"; `conflict`: "the pull request conflicts with the base branch and needs a rebase; werk removed your previous result file, so write it again when you are done"; `behind`: "the base branch moved since your branch last passed the check; rebase onto it and run the check again; werk removed your previous result file, so write it again when you are done"; `carried`: "your branch carries another unfinished job's commits and needs a rebase onto the base branch without them; werk removed your previous result file, so write it again when you are done"; `repro`: "the check passed, but no test you added or changed fails without your change; werk removed your previous result file, so write it again when you are done"; `mutation`: "the check passed, but mutants of lines you changed survived the tests; werk removed your previous result file, so write it again when you are done"; `round`: "the builder changed the branch since your last review; werk removed your previous result file, so review the current diff and write the result file again, even if your verdict is unchanged"; `rebased`: "werk rebased the branch onto the moved base branch since your last review; no builder changed it. werk removed your previous result file, so check that the change still holds on top of the new base and write the result file again, even if your verdict is unchanged". With `return` null, the plain brief. A correction after a rejected result gets no such sentence. If continuing fails, start a fresh one, since the prompt alone is enough.
- **`kind: "agent"` with `agent.command`**: run `agent.resume` when present, else `agent.command`, as a shell command in `cwd`, in the background, and wait for it to exit. When `agent.sandbox` is set, on this bullet and on the `agent.model` one alike, nothing may run on the host: leave the action alone (start nothing, report nothing) and tell the user it runs under `werk run`, the only driver that runs sandboxed profiles in werk's own container.

Right after starting or continuing an agent action, run `werk started <issue>`, adding `--reviewer <name>` for a review action and `--session <handle>` when you have one already. It only writes the journal, which is how `werk log` and the dashboards see agents run; a failure here never stops the loop. `exec` actions journal themselves.

## Handling a finished action

- **`exec`**: nothing to report; the command applied its own transition. Exit 1 with `"pass": false` is a failed gate, and the job is already back in `build`. A review action may be `exec` too (a check reviewer, with `reviewer` set): it journals and reports itself, so run neither `werk started` nor `werk report` for it. Exit 1 with `"pass": false` is a failed check that is already reported (the round waits for the others or the job returns to `build`). Any output with an `error` field: tell the user.
- **`agent`**: run `werk report <issue> --json`, adding `--reviewer <name>` for a review action, `--session <handle>` when your harness can continue this agent later (the handle is whatever your harness continues it by; a command agent's result file may carry its own `session`, so pass nothing for it, and the flag wins if you do), and `--tokens <n>` when your harness told you the tokens the agent used (werk reads Claude Code's own transcripts, so a Claude Code driver can leave it out).
  - Exit 0: the job moved on, or for a review, waits for the other reviewers (`waiting_for`). A review report may return `"counted": true`: another reviewer's report already closed the round with this result and werk journaled this run; nothing more to do for that action.
  - Exit 2: the result is rejected (a missing or invalid file, or a build back from a conflict or a behind return whose branch is still behind the base), and the message says why. Send that message to the same agent once: "werk rejected your result: <message>. Fix the result file, then stop." Report again when it finishes. A second rejection goes to the user, and that action leaves the running set without a retry.
  - A review action with `"advisory": true` is an advisory reviewer: it only comments on the PR and never blocks the job. When its agent ends without a valid result, or its result is rejected a second time, run `werk report <issue> --reviewer <name> --failed` instead of handing it to the user; the round then no longer waits for it.
  - Exit 1: a step failed (GitHub, git); tell the user the message. A message starting `refusing to run git` means the repo's git config names a program (an agent may have planted it): stop the loop and tell the user which keys and files it names. Don't remove them yourself.

## Boundaries

Disagreements between agents (a reviewer objecting to what the gate requires, a builder disputing a finding) belong to the pipeline: start the next action `werk next` returns, and the limits move a job that keeps failing to `needs-human` for a person. The run goes on without asking the user; the user hears about such a job in the final summary.

The CLI is the only writer of state. Result files are written by the agents; the board, comments, branches, pushes and pull requests are changed by `werk`. When something looks stuck, `werk status` says what each job waits for; jobs waiting on a person (spec review, merge, `needs-human`) stay there until that person acts (for `needs-human`: `werk resume <issue>`, or moving the card back to ready). When `werk status` ends with `claiming paused`, `limits.awaiting_review` is reached: `werk next` claims nothing until a person merges or closes one of the listed PRs.

A job that reaches `needs-human` while `werk run` watches (a builder that stopped with a question, or an agent werk stopped for stalling or looping) shows in `werk log --since <time>` (Monitor it) or `werk status --json`, with its reason. When you see one, ask the person; for a build that stopped with a question, then run `werk resume <n> --answer "<their answer>"`, which continues the builder's session with the answer (without `--answer`, `werk resume <n>` just returns the job to its stage).
