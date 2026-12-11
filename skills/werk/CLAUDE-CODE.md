# werk in Claude Code

How the driver loop in `SKILL.md` maps to Claude Code tools.

- **Subagent with a model**: the Agent tool, `subagent_type: "general-purpose"`, `model` set to the profile's model, `run_in_background: true`, `description` like `werk #12 build` or `werk #12 review code`, and the brief from `SKILL.md` as the prompt. The agent ID the tool returns is the session handle: pass it as `werk report --session <id>`.
- **Continue a subagent**: SendMessage to the handle (the `session` field of the action, or the agent you are correcting after an invalid result).
- **Command or exec action**: the Bash tool with `run_in_background: true`, the command prefixed with `cd '<cwd>' && `. You are notified when it exits; read its output then.
- **Agent command for pal** (`PAL.md`): `claude --model <model> --permission-mode <mode> --add-dir '<dir>' --`, with this session's permission mode and `<dir>` the folder holding the action's `prompt_file` and `result_file`. The closing `--` keeps `--add-dir`, which takes several values, from swallowing the task pal appends. The builder starts in its worktree; without `--add-dir` it stops to ask before reading the prompt and writing the result, which live outside it.
- **Waiting**: completion notifications for background agents and commands are your wake-up; do nothing between them.
