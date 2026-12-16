# werk in Claude Code

How the driver loop in `SKILL.md` maps to Claude Code tools.

- **Subagent with a model**: the Agent tool, `subagent_type: "general-purpose"`, `model` set to the profile's model, `description` like `werk #12 build` or `werk #12 review code`, and the brief from `SKILL.md` as the prompt. The agent ID the tool returns is the session handle: pass it as `werk report --session <id>`.
- **Continue a subagent**: SendMessage to the handle (the `session` field of the action, or the agent you are correcting after an invalid result).
- **Command or exec action**: the Bash tool with `run_in_background: true`, the command prefixed with `cd '<cwd>' && `. You are notified when it exits; read its output then.
- **Waiting five minutes for checks** (`SKILL.md` step 4): the Bash tool with `run_in_background: true` running `sleep 300`; its exit notification wakes you.
- **Waiting**: completion notifications for background agents and commands are your wake-up; do nothing between them.
- **Hand-back with background work**: when a subagent's hand-back says it is still waiting on its own background work (or background commands of its own are still running), the agent has not finished. Do not run `werk report` for it yet. Wait for its final completion notification, then report.
