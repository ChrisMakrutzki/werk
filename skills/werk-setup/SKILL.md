---
name: werk-setup
description: Set a project up for werk (install check, interview, .werk/config.toml) and finish on a green `werk doctor`.
disable-model-invocation: true
---

You set up the current repository for werk: the pipeline that takes issues from a GitHub Project board to reviewed pull requests. Setup is done when `werk doctor` passes with every check green and the user knows how to start the first job.

## 1. Install

`werk --version`. When it is missing, install it from the werk repo (two levels above this file's real path, `realpath` resolves the symlink), which builds it on install:

```sh
cd "<werk repo>" && npm install && npm install -g .
```

Then `werk --version` again. Also check `gh auth status`: a missing `project` scope is added with `gh auth refresh -s project`, which the user runs (it opens a browser).

## 2. Interview

Gather each answer from the project first and ask the user to confirm or correct it; ask outright only what the project cannot tell you. One topic at a time.

1. **Agents.** Which coding agents the user has, and for each role (`fast`, `balanced`, `strong`) either a model for the driver's own subagents or a command line for another harness (examples in werk's `docs/reference.md`, "Agent profiles"). Ask whether these choices are for the whole team (`.werk/config.toml`) or just this person (`.werk/config.local.toml`).
2. **Board, or files.** Offer the `files` source as an alternative to the board, recommended for public repos: issues are Markdown files in `.werk/issues/` (gitignored), not GitHub issues, and show as `W-12`. With it, set `[source] kind = "files"` and skip the board and status-mapping questions. An existing board's open issues move over with `werk issue import --from github` (run it before switching `[source]`, or give `--owner` and `--project`). Otherwise the project board: `gh project list --owner <owner>` lists candidates. Read its fields with `gh project field-list <n> --owner <owner> --format json`, pick the single-select status field, and map each werk status to an option, as `config.example.toml` lays out. `ready` and `approved` each need their own option. For options that are missing, offer to create them in the built-in `Status` field: a board view takes its columns from that field, and it cannot be deleted or swapped for another. Replacing its options (`updateProjectV2Field` with `singleSelectOptions` through `gh api graphql`) clears the values cards hold in it, so first note each card's value and set it again afterwards. Also check the project's workflows (`workflows` on the project in GraphQL): the defaults set `Status` when an item is added or a pull request is linked, which fights werk; the user turns those off in the board's Workflows menu.
3. **Gate.** The command that checks a change: look in `package.json` scripts, `Makefile`, `justfile`, and CI config (`.github/workflows/`) for what CI runs on a pull request, and propose one command (a script file when it takes several steps). It runs from the worktree root and passes on exit 0.
4. **Skills.** Project skills each stage should use (`.claude/skills/`, `AGENTS.md`, the user's knowledge): for `build` typically the repo's conventions or PR skill; for reviewers, any review checklists. Skip when there are none.
5. **Conventions.** Look in the repo root for the usual convention files (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, `CODING_STANDARDS.md`, `STYLEGUIDE.md`, `.github/copilot-instructions.md`, plus any the user names). Propose the ones that exist; the confirmed list becomes `conventions`. Skip when none exist.
6. **Reviewers.** Read `reviewers.toml` (next to this file). For each lane check the repo for its `hints` (manifests, folders, files) and propose the lanes that match, each with its summary, its trigger (flag and `paths`) and a short reason: what you found. `code` is always there. The user adds, drops or adjusts lanes; narrow `paths` to the repo's real layout (e.g. `src/db/migrations/**`).
7. **Spec approval.** Whether a person approves each spec before building (`spec.approval = "human"`), or building starts right away.
8. **Driver.** werk has two drivers (docs/reference.md, "Drivers"): `/werk` in an agent session, where someone is at hand, and `werk run`, werk's own loop for unattended runs (cron, a server, CI). Say that in a sentence each, then ask whether the project will (also) run unattended with `werk run`. If not, `[run]` stays as the example has it, with `model_command` and `model_resume` commented out. If so:
   - When any stage or reviewer uses a `model` profile, propose `[run] model_command` from `config.example.toml` (and `model_resume` only if the user wants resumed sessions), matching the agent CLI the user has. Say that running shell commands unattended needs `bypassPermissions` or similar, so it belongs in a sandbox or CI. When every profile is a `command` profile, `model_command` is not needed; say so.
   - Ask whether `[run]` is for the whole team (`.werk/config.toml`) or the machine that runs it (`.werk/config.local.toml`), as for Agents.
   - Mention how they will schedule it (cron or a service, docs/reference.md "Drivers"). Do not install a crontab or unit yourself.

## 3. Write

1. `.werk/config.toml` from `config.example.toml` (next to this file) with the answers filled in; keep its comments. `conventions` is the confirmed list of convention files. Each chosen lane becomes a `[[reviewers]]` entry with `name`, `agent`, `flags` and `paths` from `reviewers.toml` (as adjusted). Per-person answers go in `.werk/config.local.toml` instead.
2. Every shipped lane works without a prompt copy. Ask whether the user wants to edit a lane's focus; only then copy `prompts/review-<name>.md` from the werk repo (two levels above this file's real path) to `.werk/prompts/review-<name>.md`. A reviewer that is not in `reviewers.toml` needs its own `.werk/prompts/review-<name>.md` (two or three sentences naming what it judges), and its flags get a `when`.
3. `[run]`: when the user wants `werk run`, put the keys into the one existing `[run]` table (uncomment `model_command`/`model_resume` there), with the answers from the Driver topic, in the file they chose; never add a second `[run]` table (`config.local.toml` likewise has a single `[run]` table). When not, leave the example's table as it is.
4. When the config has a `[sandboxes.*]` entry, or the user wants one: if the sandbox's `containerfile` (default `.werk/Containerfile`) is missing, offer to write it from `Containerfile.example` (next to this file) and add the toolchain the repo's manifests call for (e.g. `python3` for `pyproject.toml`; nothing extra for a Node project). Then run `werk sandbox build` (it needs Apple `container` 1.7.1+; it builds werk's base image and the project image, then stops the builder), then have the user run `werk login` in their own terminal (the token comes from `claude setup-token`; sandboxed agents started under `/werk` only see the token in werk's file, not in the environment), before `werk doctor`. Never ask the user to paste the token into the chat. The Containerfile is the user's to commit.
5. `.gitignore` gets `.werk/state/` and `.werk/config.local.toml`, and with the `files` source `.werk/issues/` too.
6. When worktrees go through `wt` (`runner` `auto` or `plain`, `wt` on `PATH`) and the repo has a copyable dependency directory (`node_modules/`, `target/`, `vendor/`, ...), offer to warm each job's worktree: `.config/wt.toml` with a `[[pre-start]]` copy step (`copy = "wt step copy-ignored --require-include"`) and a reinstall step keyed on the lockfile (this repo's `.config/wt.toml` is the model), plus `.worktreeinclude` listing only that directory. Warn the user: use `pre-start`, not `post-start` (it runs in the background and races the builder); `.worktreeinclude` is required, and `--require-include` keeps a missing one from copying every gitignored file; never list `.werk/state/`, `.werk/issues/` or build output the gate would pick up. Do not offer `.venv/`: Python virtualenvs hold absolute paths and break when copied (a `uv sync` step is the alternative). Like the config and `.gitignore`, these files are the user's to commit.

## 4. Doctor

Run `werk doctor` and fix what it names, with the user where it needs their decision, until every line is green. A `!` line is a warning, not a failure: fix it (give the flag a `when`) or tell the user why it remains. Then tell the user: move an issue to the ready column and run `/werk <issue>` (or `/werk` for everything ready). When the user chose `werk run`, name it too (`werk run`, or `werk run --only <issue>`), with docs/reference.md "Drivers" for scheduling it from cron or a service. The config and `.gitignore` changes are theirs to commit.
