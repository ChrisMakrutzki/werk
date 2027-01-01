# werk in Claude Code

How the console in `SKILL.md` and the session loop in `LOOP.md` map to Claude Code.

## The console

- **Starting the watcher outside Rex**: the Bash tool (not `run_in_background`, whose tasks a long session loses) with `nohup werk -C '<root>' run --watch >> '<root>/.werk/state/watch.log' 2>&1 &`, so it outlives the chat.
- **Hearing events**: in Rex with `[run] notify`, rex-crew types them into this chat; arm nothing. Otherwise, Monitor on `werk --json events --follow --needs-you --since <at>`, with `<at>` the driver's `started` from `werk driver status --json`: each line it prints is an event as JSON (`at`, `text`, `issue`). When the Monitor ends (it has a time limit), arm it again with the `at` of the last event you handled, so none is lost or repeated.

## The session loop

The loop needs four operations on an agent:

- **Start** one with a model and the brief from `LOOP.md` (which names the action's `cwd`), and get a handle for it.
- **Hear** that it ended.
- **Continue** it by its handle with a new message.
- **Stop** it.

Use the Agent tool for them (below), unless your instructions name another subagent mechanism for this session: then use that one. Either way, pass the handle you continue the agent by as `werk started --session` and `werk report --session`.

With another mechanism, start the agent in the action's `cwd`, and make the handle the agent's Claude session id when the mechanism gives you one: werk finds a session of its own, for its token usage, as `<session id>.jsonl` in that folder's Claude project. A handle that is not a Claude session id still lets you continue the agent, but werk finds no usage for it outside builds; pass `--tokens` to `werk report` when you know them.

### With the Agent tool

- **Start**: the Agent tool, `subagent_type: "general-purpose"`, `model` set to the profile's model, `description` like `werk #12 build`, `werk #12 review code` or `werk routine flaky-tests`, and the brief from `LOOP.md` as the prompt. The agent ID the tool returns is the session handle.
- **Hear**: its completion notification.
- **Continue**: SendMessage to the handle (the `session` field of the action, or the agent you are correcting after an invalid result).
- **Stop**: TaskStop on its agent ID.

### Whatever the mechanism

- **Command or exec action**: the Bash tool with `run_in_background: true`, the command prefixed with `cd '<cwd>' && `. You are notified when it exits; read its output then.
- **Waiting five minutes for checks** (`LOOP.md` step 4): the Bash tool with `run_in_background: true` running `sleep 300`; its exit notification wakes you.
- **Waiting**: the end signals of agents and the exit notifications of background commands are your wake-up; do nothing between them.
- **Hand-back with background work**: when an agent's hand-back says it is still waiting on its own background work (or background commands of its own are still running), the agent has not finished. Do not run `werk report` for it yet. Wait for its final end signal, then report.
- **Cleanup at the end of a run**: after the end summary, stop every agent and background command this run started that is still running (the Stop operation for an agent, TaskStop on a background command's task ID). Not earlier: a later round may continue an agent by its `session`. A later run that fails to continue a stopped agent starts a fresh one, as `LOOP.md` says.
