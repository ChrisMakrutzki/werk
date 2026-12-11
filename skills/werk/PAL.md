# Build agents in pal spaces

With `"runner": "pal"`, a `build` action whose profile has `agent.model` runs in the job's own space (the action's `space`), where the user can watch it, instead of as your subagent. Every other action (intake, spec, reviewers, command profiles) starts as `SKILL.md` says.

The builder of issue N is the agent whose `dir` is the action's `worktree` and whose `label` ends in `werk #N build`, among `pal agent list --json` (`result[]`: `id`, `label`, `status`, `dir`).

1. **Find**: look the builder up. Found and `working`: an earlier run started it; go to step 4. Found and idle: go to step 3. A builder from an earlier run may have been given a prompt file that has since moved: when it stops on a permission prompt for a file outside its worktree, ask the user to close its tab, then start a new one (step 2).
2. **Start** (none found): run `pal --session <space> -C <worktree> agent start "<agent command>" --task "<brief>" --label "werk #N build" --json`, then look it up as above. The agent command is your harness's own CLI started with the profile's model, as your harness file says; the brief is the one from `SKILL.md`. A freshly started agent can still be loading when the task arrives, which leaves the task unsubmitted: when `pal agent read <id> --json` shows an empty prompt and no work, send the brief as in step 3. Go to step 4.
3. **Continue**: `pal agent send <id> "<brief>" --json`. This is also how the builder receives a correction after an invalid result.
4. **Await**: `pal agent wait <id> --timeout 3600 --json`, in the background. It returns when the agent stops working. When the result file is still missing, `pal agent read <id> --json` (`result.text`) shows why: still starting up, await again; stopped without writing it, send "Write the result file as the prompt says, then stop." and await again.
5. **Report**: `werk report N --session <id>`. The pal agent id is the session handle, so the next build of this job (after a failed gate or review) continues the same agent in the same space.
