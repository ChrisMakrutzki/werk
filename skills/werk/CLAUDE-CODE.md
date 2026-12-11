# werk in Claude Code

How the driver loop in `SKILL.md` maps to Claude Code tools.

- **Subagent with a model**: the Agent tool, `subagent_type: "general-purpose"`, `model` set to the profile's model, `run_in_background: true`, `description` like `werk #12 build` or `werk #12 review code`, and the brief from `SKILL.md` as the prompt. The agent ID the tool returns is the session handle: pass it as `werk report --session <id>`.
- **Continue a subagent**: SendMessage to the handle (the `session` field of the action, or the agent you are correcting after an invalid result).
- **Command or exec action**: the Bash tool with `run_in_background: true`, the command prefixed with `cd '<cwd>' && `. You are notified when it exits; read its output then.
- **Agent command for pal** (`PAL.md`): `"claude --permission-mode <mode>"`, where `<mode>` is the mode this session runs in (shown in its status line), `auto` when that is `auto`. pal adds the model. A builder works unattended only in a mode that also covers shell commands: `acceptEdits` stops on every one.
- **Waiting five minutes for checks** (`SKILL.md` step 4): the Bash tool with `run_in_background: true` running `sleep 300`; its exit notification wakes you.
- **Waiting**: completion notifications for background agents and commands are your wake-up; do nothing between them.
