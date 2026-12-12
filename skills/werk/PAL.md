# Build agents in pal spaces

With `"runner": "pal"`, a `build` action whose profile has `agent.model` runs in the job's own space, where the user can watch it, instead of as your subagent. Every other action (intake, spec, reviewers, command profiles) starts as `SKILL.md` says. The pal agent id is the session handle: pass it to `werk started N --session <id>` once the agent started or was sent the brief, and report it with `werk report N --session <id>`, and the next build of this job (after a failed gate or review) continues the same agent in the same space.

`werk run` follows these steps itself, with `run.pal_agent` from the config as `<agent>`.

1. **Find** (only when the action has no `session`, e.g. the first build, or a driver that restarted before reporting): `pal agent list --dir <worktree> --label "werk #N build" --json` lists the builder of issue N, if one runs (`result[]`: `id`, `label`, `status`). Found: use its id as the session. None: step 2.
2. **Start**: `pal -C <worktree> agent start <agent> --model <model> --task "<brief>" --label "werk #N build" --json`. pal puts the tab in the worktree's space, translates `--model` for the agent, and types the task in once the agent is up. `<agent>` is your harness's agent command, as your harness file says; the brief is the one from `SKILL.md`. The id is `result.id`. Go to step 4.
3. **Continue** (a `session`, or a found builder that is idle): `pal agent send <id> "<brief>" --json`. The brief is the continuation brief from `SKILL.md` (the plain brief plus the `return` sentence when `return` is not null). This is also how the builder receives a correction after an invalid result, which gets no such sentence.
4. **Await**: `pal agent wait <id> --after-start --timeout 3600 --json`, in the background. It returns after the agent's turn ends, or early with `needs_you: true` when the agent stops on a prompt or question. Then:
   - result file written: report it;
   - `needs_you`: tell the user which builder waits (`pal agent read <id> --json` shows the prompt). `pal agent wait` returns at once while the builder still waits, so first wait for the answer: rerun `pal agent list --label "werk #N build" --json` every ten seconds, in the background, until the builder's `needs_you` is false, then await again;
   - turn ended without a result file: send "Write the result file as the prompt says, then stop." and await again.
