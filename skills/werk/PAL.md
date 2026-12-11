# Build agents in pal spaces

With `"runner": "pal"`, a `build` action whose profile has `agent.model` runs in the job's own space, where the user can watch it, instead of as your subagent. Every other action (intake, spec, reviewers, command profiles) starts as `SKILL.md` says. The pal agent id is the session handle: report it with `werk report N --session <id>`, and the next build of this job (after a failed gate or review) continues the same agent in the same space.

1. **Find** (only when the action has no `session`, e.g. the first build, or a driver that restarted before reporting): `pal agent list --json` lists agents (`result[]`: `id`, `label`, `status`, `dir`). The builder of issue N is the one whose `dir` is the action's `worktree` and whose `label` ends in `werk #N build`. Found: use its id as the session. None: step 2.
2. **Start**: `pal -C <worktree> agent start <agent> --model <model> --task "<brief>" --label "werk #N build" --json`. pal puts the tab in the worktree's space, translates `--model` for the agent, and types the task in once the agent is up. `<agent>` is your harness's agent command, as your harness file says; the brief is the one from `SKILL.md`. The id is `result.id`. Go to step 4.
3. **Continue** (a `session`, or a found builder that is idle): `pal agent send <id> "<brief>" --json`. This is also how the builder receives a correction after an invalid result.
4. **Await**: `pal agent wait <id> --after-start --timeout 3600 --json`, in the background. It returns after the agent's turn ends, or early with `needs_you: true` when the agent stops on a prompt or question. Then:
   - result file written: report it;
   - `needs_you`: tell the user which builder waits (`pal agent read <id> --json` shows the prompt), and await again once they answered;
   - turn ended without a result file: send "Write the result file as the prompt says, then stop." and await again.
