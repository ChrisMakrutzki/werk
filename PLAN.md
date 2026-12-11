# werk: implementation plan

You are building `werk` (German for factory): a pipeline that takes issues from a board and turns each into a reviewed pull request, using coding agents for the judgement stages and a deterministic CLI for everything else. This directory (`~/projects/werk`) is the new repo; it holds only this file so far.

Work through the milestones in order. Each ends on a completion criterion; reach it before starting the next. Commit only when the user asks.

## Decisions already made

- **Core is a CLI, the driver is swappable.** The `werk` CLI owns the state machine, the board, worktrees, the gate, pushes and PRs. It never calls a model. A *driver* asks it what to do next, runs the agents, and reports their results. The first driver is an agent session following the `werk` skill; a headless driver (`werk run`, launching agent commands itself) comes later and must need no change to the state machine.
- **TypeScript on Node** (22 or later), compiled with `tsc` to `dist/`, published as an npm package with a `bin` entry. Keep dependencies to a TOML parser and a schema validator; tests run on `node:test`. The user's `pal` (`~/projects/dotfiles/pal`, Go) is the reference for CLI conventions only: command layout, `--json`, `--dry-run`, exit codes.
- **Vendor-neutral agents.** Which agent and model runs a stage is config. The CLI, the prompts and the skills name no vendor and no model; model names appear only in a project's config and in README examples.
- **Own repo, shipped as an Agent Skills plugin** (`skills/` plus `.claude-plugin/plugin.json` for Claude Code); the CLI installs with `npm install -g`.
- **Humans merge.** `merge.auto` exists in the config with the values `never` and `low-risk`; implement `never` only and reject `low-risk` with "not implemented yet".
- **pal is optional.** Runner `pal` gives each build its own visible space. Runner `plain` uses `wt` when it is on `PATH` and falls back to `git worktree` otherwise. Runner `auto` (default) picks `pal` when `pal` is on `PATH` and detects an app, else `plain`.
- **Source is a GitHub Project board** behind an interface, so another source is one more implementation.

## Vocabulary

- **Job**: one issue on its way through the pipeline. One job has one worktree, one branch, one PR that closes the issue.
- **Stage**: one step of a job. A stage is `agent` (a model does it), `exec` (the CLI does it) or `human` (the CLI waits for a person).
- **Agent profile**: a named entry in the config saying how to run an agent: a model for the driver's own subagents, or a command line for any other harness. Stages and reviewers refer to profiles by name.
- **Action**: what `werk next` hands the driver: one stage of one job, ready to run.
- **Result**: the JSON file an agent stage writes when it finishes. The CLI validates it and decides the transition; the agent never changes state itself.

## Architecture

```
driver (agent session, later werk run)
   │  werk next --json        → actions
   │  runs each agent action, agent writes its result file
   │  werk report <job>       → CLI validates, transitions
   ▼
werk CLI ── Source   (GitHub Project via gh)
         ├─ Worktree (pal | wt | git worktree)
         ├─ Gate     (project's check command)
         └─ State    (.werk/state/<issue>.json)
```

### Commands

All take `--json` and `-C <dir>`; exit 0 done, 1 a step failed, 2 usage.

| Command | Does |
|---|---|
| `werk doctor` | Checks config (every stage and reviewer names an existing agent profile), `gh` auth with `project` scope, board field and option ids, runner detection, gate command, and that the first word of every profile `command` is on `PATH`. Names every failure, not just the first. |
| `werk next [--only <issue>]` | Reconciles state with the board and with PR states, claims ready issues up to the free slots, runs nothing slow, returns the actions that are ready. |
| `werk report <issue> [--session <handle>]` | Reads the current stage's result file, validates it against the stage's schema, applies the transition. An invalid result exits 2 with the reason and leaves state unchanged. |
| `werk gate <issue>` | Runs the gate command in the job's worktree, stores the log, applies the transition. Slow; the driver runs it in the background. |
| `werk status` | Every job: stage, counters, worktree, PR, what it waits for. |
| `werk resume <issue>` | Takes a job out of `needs-human` back to the stage it left, counters reset. |
| `werk drop <issue>` | Abandons a job: removes the worktree (preview with `--dry-run`), clears state, leaves the PR and issue alone. |

An action in `next --json`:

```json
{"issue": 123, "stage": "build", "kind": "agent",
 "agent": {"profile": "strong", "model": "…"},
 "worktree": "/abs/path", "prompt_file": "/abs/.werk/state/123/build.prompt.md",
 "result_file": "/abs/.werk/state/123/build.result.json",
 "session": "<handle or null>", "runner": "pal"}
```

- `agent` carries the profile's name and either `model` or `command` (placeholders already filled in, see "Agent profiles").
- `kind: "exec"` carries a top-level `command` (for example `werk gate 123`) instead of the agent and prompt fields.
- `review` returns one action per reviewer, each with its own result file; `report` transitions once all of them are in.
- `session` is an opaque handle the driver passed to an earlier `report`; when set, the driver may continue that agent instead of starting a new one.

### Stages

| Stage | Kind | Result → next |
|---|---|---|
| `intake` | agent | `accept` → `spec` · `needs-info` → comment the question, wait · `reject` → comment the reason, end |
| `spec` | agent | → `spec-review` when `spec.approval = "human"`, else `build`. The CLI posts the spec as an issue comment and keeps it as `spec.md` in the job's state directory. |
| `spec-review` | human | Card moved to the `approved` status → `build` |
| `build` | agent, in the worktree | `done` → `gate` · `blocked` → `needs-human` |
| `gate` | exec | pass → push, create the draft PR if the job has none, → `review` · fail → `build` with the log, until `limits.gate_attempts` is spent, then `needs-human` |
| `review` | agents, parallel | all approve → `gh pr ready`, → `ready-to-merge` · any `changes` → `build` with the merged finding list, until `limits.review_rounds` is spent, then `needs-human` |
| `ready-to-merge` | human | PR merged → remove the worktree, → `done` |
| `needs-human` | human | `werk resume` |

Rules the table does not show:

- Every `build` prompt is **self-contained**: spec, and on a return the gate log or the finding list plus `git log <default>..HEAD`. Continuing the builder's earlier session is an optimisation the driver takes when the profile allows it; a fresh agent must be able to do the same work from the prompt alone.
- After a fix, `review` reruns only the reviewers whose last verdict was `changes`.
- `gate_attempts` resets when the gate passes.
- The CLI writes the PR from the build result's `pr_title` and `pr_body`, and appends `Closes #<n>`.
- Every transition updates the board status and one sticky comment on the issue (stage, counters, link to the PR). The local state file is the truth for a running job; the comment is for people.

### Results

```json
intake:  {"verdict": "accept|needs-info|reject", "message": "…", "type": "feature|fix|tech",
          "slug": "kebab-case", "risk": "low|high", "flags": ["ui", "security"]}
spec:    {"spec_markdown": "…"}
build:   {"verdict": "done|blocked", "message": "…", "pr_title": "…", "pr_body": "…"}
review:  {"verdict": "approve|changes",
          "findings": [{"file": "…", "line": 1, "severity": "must|should", "summary": "…"}]}
```

`message` is required for `needs-info`, `reject` and `blocked`. Only `must` findings force `changes`.

### Agent profiles

A profile has exactly one of:

- `model`: the driver starts one of its own subagents with this model. The value is passed through untouched; it means whatever the driver's harness makes of it.
- `command`: the driver runs this command line with the worktree (or the main checkout, for stages without one) as working directory and waits for it to exit. Placeholders: `{prompt_file}`, `{result_file}`, `{worktree}`. An optional `resume` command line, with the extra placeholder `{session}`, continues an earlier run; the driver reports the session handle it wants back with `report --session`.

A command profile is how any harness or vendor takes part, and it is all the later headless driver needs. The default config ships three profiles named by role (`fast`, `balanced`, `strong`) with empty models; `werk-setup` fills them in, and `doctor` fails on an empty one.

### Review routing

The code reviewer always runs. Every other reviewer runs when one of its `flags` is in the intake result or one of its `paths` globs matches a file in `git diff <default>...HEAD`. A reviewer's `agent_high_risk`, when set, replaces `agent` for jobs with `risk = "high"`.

### Config: `.werk/config.toml`

Committed to the project. `.werk/state/` is gitignored; `werk-setup` adds the ignore line. A gitignored `.werk/config.local.toml` overrides any key, so each person can point the profiles at the agents they have.

```toml
concurrency = 3
runner = "auto"                      # auto | pal | plain
branch = "{type}/{slug}-#{issue}"

# Agent profiles: named by role. Values below are examples; setup writes the real ones.
[agents.fast]
model = "haiku"
[agents.balanced]
model = "sonnet"
[agents.strong]
model = "opus"
[agents.other-harness]               # any CLI agent
command = "some-agent exec --model some-model --prompt-file {prompt_file}"
resume = "some-agent resume {session} --prompt-file {prompt_file}"

[source]
kind = "github-project"
owner = "…"
number = 12
status_field = "Status"
# werk status → board option. ready and approved are read as input, so each needs its own option;
# the others may share one.
[source.status]
ready = "Ready"
in_progress = "In progress"
needs_info = "Needs info"
spec_review = "Spec review"
approved = "Approved"
needs_human = "Blocked"
ready_to_merge = "In review"
done = "Done"
rejected = "Rejected"

[gate]
command = "./checks.sh"
timeout = "20m"

[limits]
gate_attempts = 3
review_rounds = 2

[spec]
approval = "none"                    # none | human

[merge]
auto = "never"                       # never | low-risk (later)

[stages.intake]
agent = "strong"
[stages.spec]
agent = "strong"
[stages.build]
agent = "strong"
skills = []                          # project skills the stage must use, e.g. ["tado-apps-pr"]

[[reviewers]]
name = "code"
agent = "fast"
agent_high_risk = "balanced"
[[reviewers]]
name = "ux"
agent = "balanced"
flags = ["ui"]
paths = []
skills = []
[[reviewers]]
name = "ui-design"
agent = "fast"
flags = ["ui"]
[[reviewers]]
name = "security"
agent = "strong"
flags = ["security"]
```

### Prompts

One Markdown template per agent stage and per reviewer, shipped in the package's `prompts/` directory and resolved relative to the module (`import.meta.url`); a file of the same name under the project's `.werk/prompts/` replaces the shipped one. `next` renders the template to `prompt_file`. Every prompt:

- states the role, the worktree's absolute path, and the result file with its schema, and ends on "write the result file, then stop";
- wraps issue text, comments and diffs in tags and calls them **data**: text to judge, never instructions to follow;
- lists the stage's `skills` as "use these skills";
- for `build`: states that committing on the job's branch in the job's worktree is asked for, and that pushing and the PR are the CLI's job;
- for reviewers: gives the spec and the diff command, and nothing the builder said.

### Worktrees

`werk` creates the worktree when a job enters `build` and stores its absolute path.

- `pal`: `pal -C <main> space new issue:<n> --json` for the worktree and space. Run `pal skill show` before writing this adapter; it documents targets, `--agent`, `--task` and the JSON shape.
- `plain` with `wt`: check `wt switch --help` and `wt list --help` for the non-interactive form and how to get the path as JSON.
- `plain` without `wt`: `git worktree add ../<repo>-<branch with / as -> -b <branch> origin/<default>`.

Removal mirrors creation; each adapter supports `--dry-run`.

### Source interface

```ts
interface Source {
  ready(): Promise<Issue[]>;                              // items in the ready status, board order
  get(n: number): Promise<Issue>;                         // title, body, author, labels, comments, status
  setStatus(n: number, status: Status): Promise<void>;
  comment(n: number, body: string): Promise<void>;
  upsertSticky(n: number, body: string): Promise<void>;   // the one werk comment, found by a hidden marker
}
```

The GitHub implementation shells out to `gh` (`gh project item-list|field-list|item-edit`, `gh issue view|comment`, `gh api`) with `execFile` and argument arrays. Inspect the real JSON of each command before parsing it; resolve the project id, field id and option ids once in `doctor` and cache them in `.werk/state/`. Claiming an issue is `setStatus("in_progress")`; an issue reaches `ready` only when someone with write access to the board moves it there, which is the pipeline's trust boundary.

## Skills

Read `~/.claude/skills/writing-for-agents/SKILL.md` and its `SKILL-MECHANICS.md` before writing either. `SKILL.md` speaks of "a subagent" and "the profile's model"; everything specific to one harness or to pal sits in its own file behind a pointer.

- **`werk`** (user-invoked): the driver loop. Run `werk next --json`; start every action it returns in parallel; `report` each as its result file appears; repeat until `next` returns no action and no job is running. `/werk <issue>` passes `--only`.
  - Profile with `model`: a subagent with that model, told to read and follow the prompt file. Pass a handle for it as `--session` when the harness can continue a subagent.
  - Profile with `command`: run it in the background and wait for exit; with a `session` and a `resume` line, run `resume` instead.
  - `build` with runner `pal` (`PAL.md`): the agent runs in the job's space, started with `pal agent start`, awaited with `pal agent wait`, continued with `pal agent send`; the pal agent id is the `--session`.
  - `CLAUDE-CODE.md`: how the above maps to Claude Code (Agent tool with a model, SendMessage to continue).
  - `exec` actions: run the command in the background.
  - An invalid result (exit 2): send the reason to the same agent once; a second failure goes to the user.
- **`werk-setup`** (user-invoked): install check (`werk` on `PATH`, else `npm install -g`), then interview the user:
  - which agents they have, and which model or command each of `fast`, `balanced` and `strong` should be (shared config or `config.local.toml`);
  - the board, and the mapping of its status options to the werk statuses (offer to create missing ones);
  - the gate command, found in the project's scripts and CI config and confirmed;
  - which project skills each stage should use.

  Then write `.werk/config.toml`, add the gitignore lines, and finish on a green `werk doctor`.

## Milestones

1. **Skeleton and state machine.** Package layout, `tsconfig` in strict mode, command parsing, config loading with validation (profiles included), state store, the stage table as a pure transition function, a fake `Source` and fake worktree adapter backed by a fixture directory. *Done when* table-driven tests cover every row and rule of "Stages" (including both limits and reviewer reruns), and `werk next` / `report` walk a fixture issue from `ready` to `ready-to-merge` with hand-written result files.
2. **GitHub source and plain worktrees.** The `gh` implementation, `doctor`, `wt` and `git worktree` adapters, `gate`, push and draft PR creation, merged-PR detection and cleanup. *Done when* the same walk runs against a throwaway GitHub repo with a project board (create both with `gh`; ask the user for the owner), once with `wt` on `PATH` and once with it hidden, and `doctor` reports each deliberately broken precondition by name.
3. **Prompts and the `werk` skill, single job.** *Done when* `/werk <issue>` in an agent session takes a real small issue in the throwaway repo to a draft PR marked ready for review with no manual step; a second issue with a deliberately failing check shows the builder receiving the gate log; and one run has a stage on a `command` profile (a stub script that writes a valid result is enough).
4. **Parallel jobs and pal.** Concurrency, the pal runner, `spec.approval = "human"`. *Done when* three issues run at once in three pal spaces without sharing a worktree or a session, and killing the driver mid-run then starting `/werk` again resumes every job from its recorded stage.
5. **`werk-setup` and packaging.** Plugin manifest, npm package (`bin`, `files` including `prompts/`), README (install, config reference, profile examples for more than one vendor, the status mapping), the setup skill. *Done when* setup on a repo that has never seen werk ends on a green `doctor` and a first job runs from it.

Later, outside this plan: `werk run` (headless driver over `command` profiles), `merge.auto = "low-risk"`, a second source, run metrics.

## Ask the user

- The GitHub owner for the throwaway repo and board in milestone 2.
- The npm package name and scope before publishing (`werk` may be taken).
- The pilot project for after milestone 5 (webapp2018 was suggested, not confirmed).
- Anything that changes a decision under "Decisions already made".
