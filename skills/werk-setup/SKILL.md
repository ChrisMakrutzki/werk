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

1. **Agents.** Which coding agents the user has, and for each role (`fast`, `balanced`, `strong`) either a model for the driver's own subagents or a command line for another harness (examples in werk's `README.md`, "Agent profiles"). Ask whether these choices are for the whole team (`.werk/config.toml`) or just this person (`.werk/config.local.toml`).
2. **Board.** The project board: `gh project list --owner <owner>` lists candidates. Read its fields with `gh project field-list <n> --owner <owner> --format json`, pick the single-select status field, and map each werk status to an option, as `config.example.toml` lays out. `ready` and `approved` each need their own option. For options that are missing, offer to create them in the built-in `Status` field: a board view takes its columns from that field, and it cannot be deleted or swapped for another. Replacing its options (`updateProjectV2Field` with `singleSelectOptions` through `gh api graphql`) clears the values cards hold in it, so first note each card's value and set it again afterwards. Also check the project's workflows (`workflows` on the project in GraphQL): the defaults set `Status` when an item is added or a pull request is linked, which fights werk; the user turns those off in the board's Workflows menu.
3. **Gate.** The command that checks a change: look in `package.json` scripts, `Makefile`, `justfile`, and CI config (`.github/workflows/`) for what CI runs on a pull request, and propose one command (a script file when it takes several steps). It runs from the worktree root and passes on exit 0.
4. **Skills.** Project skills each stage should use (`.claude/skills/`, `AGENTS.md`, the user's knowledge): for `build` typically the repo's conventions or PR skill; for reviewers, any review checklists. Skip when there are none.
5. **Reviewers.** Read `reviewers.toml` (next to this file). For each lane check the repo for its `hints` (manifests, folders, files) and propose the lanes that match, each with its summary, its trigger (flag and `paths`) and a short reason: what you found. `code` is always there. The user adds, drops or adjusts lanes; narrow `paths` to the repo's real layout (e.g. `src/db/migrations/**`).
6. **Spec approval.** Whether a person approves each spec before building (`spec.approval = "human"`), or building starts right away.

## 3. Write

1. `.werk/config.toml` from `config.example.toml` (next to this file) with the answers filled in; keep its comments. Each chosen lane becomes a `[[reviewers]]` entry with `name`, `agent`, `flags` and `paths` from `reviewers.toml` (as adjusted). Per-person answers go in `.werk/config.local.toml` instead.
2. Every shipped lane works without a prompt copy. Ask whether the user wants to edit a lane's focus; only then copy `prompts/review-<name>.md` from the werk repo (two levels above this file's real path) to `.werk/prompts/review-<name>.md`. A reviewer that is not in `reviewers.toml` needs its own `.werk/prompts/review-<name>.md` (two or three sentences naming what it judges), and its flags get a `when`.
3. `.gitignore` gets `.werk/state/` and `.werk/config.local.toml`.

## 4. Doctor

Run `werk doctor` and fix what it names, with the user where it needs their decision, until every line is green. A `!` line is a warning, not a failure: fix it (give the flag a `when`) or tell the user why it remains. Then tell the user: move an issue to the ready column and run `/werk <issue>` (or `/werk` for everything ready). The config and `.gitignore` changes are theirs to commit.
