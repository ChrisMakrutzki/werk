# werk in Claude Code

How the driver loop in `SKILL.md` maps to Claude Code.

The loop needs four operations on an agent:

- **Start** one with a model, in the action's `cwd`, with the brief from `SKILL.md`, and get a handle for it.
- **Hear** that it ended.
- **Continue** it by its handle with a new message.
- **Stop** it.

Use the Agent tool for them (below), unless your instructions name another subagent mechanism for this session: then use that one, and pass whatever handle it gives you to continue the agent as `werk started --session` and `werk report --session`. Start the agent in the action's `cwd` either way: werk finds a plain session's transcript, for its token usage, by that folder.

## With the Agent tool

- **Start**: the Agent tool, `subagent_type: "general-purpose"`, `model` set to the profile's model, `description` like `werk #12 build` or `werk #12 review code`, and the brief from `SKILL.md` as the prompt. The agent ID the tool returns is the session handle.
- **Hear**: its completion notification.
- **Continue**: SendMessage to the handle (the `session` field of the action, or the agent you are correcting after an invalid result).
- **Stop**: TaskStop on its agent ID.

## Whatever the mechanism

- **Command or exec action**: the Bash tool with `run_in_background: true`, the command prefixed with `cd '<cwd>' && `. You are notified when it exits; read its output then.
- **Waiting five minutes for checks** (`SKILL.md` step 4): the Bash tool with `run_in_background: true` running `sleep 300`; its exit notification wakes you.
- **Waiting**: the end signals of agents and the exit notifications of background commands are your wake-up; do nothing between them.
- **Hand-back with background work**: when an agent's hand-back says it is still waiting on its own background work (or background commands of its own are still running), the agent has not finished. Do not run `werk report` for it yet. Wait for its final end signal, then report.
- **Cleanup at the end of a run**: after the end summary, stop every agent and background command this run started that is still running (TaskStop on a background command's task ID). Not earlier: a later round may continue an agent by its `session`. A later run that fails to continue a stopped agent starts a fresh one, as `SKILL.md` says.
