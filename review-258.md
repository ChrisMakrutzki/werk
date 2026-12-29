# Review PR #258 (skill-subagent-mechanism)

Code check (item 3): OK. findTranscripts (src/usage.ts:86) tries `<config>/projects/<cwd-dashed>/<session>.jsonl` first, then `agent-<session>.jsonl` under the driver's and every project's subagents dirs. runUsage (src/engine.ts:983) uses cwd = job.worktree ?? root, same as the action cwd (src/engine.ts:522). Nothing assumes an Agent-tool handle; session is an opaque string stored in job.sessions / journal and echoed back as action `session`. Old content: nothing lost (the "pass it as werk report --session" now lives in SKILL.md:37/42 plus CLAUDE-CODE.md:12). SKILL.md no longer assumes the Agent tool.

Findings:

1. should — skills/werk/CLAUDE-CODE.md:12 — "pass whatever handle it gives you" + "werk finds a plain session's transcript by that folder": werk finds it by folder AND file name `<handle>.jsonl`. If the mechanism's handle is not the Claude session id (e.g. a pane/agent name), usage is silently missing for every stage except build (worktree scan). Fix: say the handle werk needs is the agent's Claude session id when the mechanism exposes one; otherwise pass `--tokens` if known, or accept no usage outside builds.

2. should — skills/werk/CLAUDE-CODE.md:12 — "Start the agent in the action's cwd either way" contradicts the Agent tool, which has no cwd parameter (its subagent's transcript is found under the driver's subagents dir, cwd irrelevant; the brief's "Work in <cwd>" is all it gets). Fix: "With another mechanism, start the agent in the action's `cwd`: werk finds a session of its own by that folder and its session id."

3. nit — skills/werk/CLAUDE-CODE.md:12 — the `--session` sentence sits inside the "unless … another mechanism" clause, so a cold reader may think the Agent-tool path passes no `--session` (line 16 dropped "pass it as werk report --session <id>"). Fix: move "pass the handle as `werk started --session` and `werk report --session`" into its own sentence covering both, or restore it on line 16.

4. should — docs/reference.md:291 — "A session recorded by a Claude driver's subagent is not a `claude -p` session, so use `model_resume` only where…" is now incomplete: a driver using another mechanism may record a plain Claude session (resumable) or a non-Claude handle (not resumable). Fix: "A session recorded by a Claude driver may be a subagent's handle or another mechanism's, not a `claude -p` session, so…".

5. nit — docs/reference.md:64, docs/reference.md:235, README.md:47, README.md:54 — "runs `model` profiles as the session's own subagents" still holds loosely; optionally add "(the Agent tool, or the subagent mechanism the session's instructions name)" to docs/reference.md:64 Drivers. README fine as is.

6. nit — skills/werk/CLAUDE-CODE.md:27 — Cleanup gives TaskStop only for background commands; agents' stop is implied via the Stop operation. Fine, but "(the Stop operation for an agent, TaskStop on a background command's task ID)" reads clearer cold.

No contradictions otherwise; "Hear"/"end signal" wording consistent across lines 8, 17, 25, 26.
