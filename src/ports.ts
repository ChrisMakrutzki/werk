// The outside world werk talks to, each behind an interface so tests use fakes.

import type { Issue, Status } from './types.js';

/** The label every issue filed by a routine carries. */
export const ROUTINE_LABEL = 'routine';

/** An issue's state as dedup needs it. */
export interface IssueState {
  open: boolean;
  closedAs?: 'completed' | 'not_planned' | 'duplicate';
}

export interface Source {
  /** A local folder whose changes may put an issue in the ready status, which `werk run --watch` watches to start at once; absent for a remote board. */
  watchDir?(): string;
  /** Items in the ready status, board order. */
  ready(): Promise<Issue[]>;
  /** Open issues on the board in this repo, any status, by number. */
  open(): Promise<{ number: number; title: string; status: Status | null }[]>;
  get(n: number): Promise<Issue>;
  setStatus(n: number, status: Status): Promise<void>;
  comment(n: number, body: string): Promise<void>;
  /** The one werk comment, found by a hidden marker. */
  upsertSticky(n: number, body: string): Promise<void>;
  /** Opens an issue in the repo and adds it to the board with the backlog status (`source.backlog`), with these labels; returns its number. */
  fileIssue(title: string, body: string, labels?: string[]): Promise<number>;
  /** Whether each issue is open and, when closed, why. Numbers the source cannot find are absent. */
  states(numbers: number[]): Promise<Map<number, IssueState>>;
  /** Issues and pull requests of the repo, open or closed, created at or after `since` (an ISO time): number, creation time and body. */
  mentions(since: string): Promise<{ number: number; created: string; body: string }[]>;
}

/** An issue read in full for `werk issue import`: what `Source.get()` leaves out (URL, times, the sticky) and its board status. */
export interface ExportedIssue {
  number: number;
  title: string;
  body: string;
  author: string;
  labels: string[];
  url: string;
  /** ISO creation time, when the source knows it. */
  created?: string;
  /** Every comment but the sticky, oldest first; `created` is missing when the source has no time for it. */
  comments: { author: string; body: string; created?: string }[];
  /** werk's sticky comment as stored, marker included when it has one. */
  sticky?: string;
}

/** A source that can be read in full for an import; only the GitHub and fixture sources do. */
export interface Exporter {
  exportIssue(n: number): Promise<ExportedIssue>;
}

export interface Worktrees {
  /** Creates the worktree for a branch off the default branch: its absolute path. */
  create(branch: string, issue: number): Promise<{ path: string }>;
  /** Removes it; with dryRun, only says what it would do. */
  remove(path: string, branch: string | undefined, opts: RemoveOptions): Promise<string>;
}

export interface RemoveOptions {
  dryRun: boolean;
  /** Delete the local branch too: after a merge, not on drop. */
  deleteBranch: boolean;
}

export interface PrState {
  state: 'open' | 'merged' | 'closed';
  /** Open and in conflict with the base branch. */
  conflicting: boolean;
}

/** The forge refused to merge: the PR's head is not the commit the gate passed on. */
export class MergeRefusedError extends Error {
  constructor(
    readonly head: string,
    readonly expected: string,
  ) {
    super(`merge refused: the PR head is ${head}, the gate passed on ${expected}`);
  }
}

/** Landing found the local base is no longer the commit the gate passed on (a failed compare-and-swap or a rejected lease): nothing was saved. */
export class BaseMovedError extends Error {
  constructor(readonly detail: string) {
    super(`land refused: ${detail}`);
  }
}

/** `push = "main"`: the local base has commits that are not on `origin/<default>`; landing would push over them. */
export class BaseDivergedError extends Error {
  constructor(readonly branch: string) {
    super(`${branch} has commits not on origin/${branch}`);
  }
}

/** The main checkout has `<default>` checked out with changes to tracked files: the branch is not moved under it. Try again later. */
export class LandWaitError extends Error {
  constructor(readonly reason: string) {
    super(`land waits: ${reason}`);
  }
}

/** The repo and its base: what a branch is compared against and kept up to date with. Plain git. */
export interface Git {
  defaultBranch(): Promise<string>;
  /** What branches are compared against: `origin/<default>`, or `refs/heads/<default>` with `merge.via = "local"`. */
  diffBase(): Promise<string>;
  /** Fetches `origin/<default>` into the main checkout; touches no local branch or working tree. Local mode with `push = "none"`: does nothing. Git failing throws. */
  fetchBase(): Promise<void>;
  /** Fetches `origin/<default>` into the main checkout and fast-forwards it when it is on the default branch, has no changes to tracked files and is behind or equal; otherwise leaves it and returns why. Never throws. Local mode: fetches nothing; the base ref already moved, so when the checkout is on the default branch (clean) its index and files move from `from` (the old tip) to it. */
  updateCheckout(from?: string): Promise<{ reason?: string; branch: string; moved: boolean }>;
  /**
   * Local mode: lands the tree of `gated.head` as one commit with `message` on top of `gated.base` and moves `refs/heads/<default>` to it
   * (compare-and-swap; with `push = "main"` the push to `origin` comes first). Throws `LandWaitError` (dirty main checkout on the default branch),
   * `BaseMovedError` (the base is no longer `gated.base`) or `BaseDivergedError`.
   */
  land(gated: { head: string; base: string }, message: string): Promise<{ commit: string }>;
  /**
   * Local mode: the commit `land` made for `gated`, if it is already on the base: a commit in `gated.base..<base>` whose only parent is `gated.base`
   * and whose tree is that of `gated.head`. Fetches as `fetchBase` does, so a push that reached `origin` first is seen. `undefined` when there is none
   * or `gated.head` / `gated.base` no longer resolves; git failing otherwise throws.
   */
  landed(gated: { head: string; base: string }): Promise<string | undefined>;
  /** Files changed on the branch: `git diff <default>...HEAD --name-only`. */
  changedFiles(worktree: string): Promise<string[]>;
  /** Lines changed on the branch, added plus deleted, as `git diff <default>...HEAD --numstat` counts them; binary files count 0. */
  changedLines(worktree: string): Promise<number>;
  /** The commit `HEAD` of the worktree: `git rev-parse HEAD`. */
  head(worktree: string): Promise<string>;
  /** The old-side line ranges of the hunks of `git diff -U0 --no-renames <from> HEAD`, per file; an insertion after line a is [a, a]. Git failing throws. */
  changedRanges(worktree: string, from: string): Promise<{ file: string; start: number; end: number }[]>;
  /** The new-side line ranges of the added lines of `git diff -U0 --no-renames <from> HEAD`, per file; a pure deletion and a deleted file yield none. Git failing throws. */
  addedRanges(worktree: string, from: string): Promise<{ file: string; start: number; end: number }[]>;
  /** The new-side line ranges of the hunks of `git diff -U0 --no-renames <default>...HEAD`, per file; a pure deletion after line c is [c, c], a deleted file is [0, 0]. Git failing throws. */
  diffRanges(worktree: string): Promise<{ file: string; start: number; end: number }[]>;
  /** `git log <default>..HEAD --oneline`. */
  log(worktree: string): Promise<string>;
  /** The subset of `branches` sharing a commit with `<default>..HEAD` of the worktree; a branch without a local ref is left out. */
  carriedBranches(worktree: string, branches: string[]): Promise<string[]>;
  /** `git config user.name` in the main checkout; undefined when unset or empty. */
  userName(): Promise<string | undefined>;
  /** Fetches the base from origin, then true when the branch in `worktree` contains the base. Git failing throws. */
  containsBase(worktree: string): Promise<boolean>;
  /** `HEAD` of the worktree and `merge-base HEAD <base>` (the newest base commit HEAD contains), as of the last fetch; fetches nothing. Git failing throws. */
  revs(worktree: string): Promise<{ head: string; base: string }>;
  /** Fetches the base (as `fetchBase`), then returns its tip. Git failing throws. */
  baseTip(worktree: string): Promise<string>;
  /** Rebases the branch in `worktree` onto the base. Returns the head from before; null when the rebase failed, after aborting it so the worktree is as it was. */
  rebaseOntoBase(worktree: string): Promise<{ from: string } | null>;
  /** True when the zero-context diffs `<merge-base of from and the base>..<from>` and `<base>..HEAD` (the branch's own added and removed lines before and after the rebase) are equal and not empty, ignoring `@@` and `index` lines; a git error is false. */
  patchUnchanged(worktree: string, from: string): Promise<boolean>;
  /** Files the branch changed against `base`, with their status (`git diff --name-status --no-renames <base>...HEAD`). Git failing throws. */
  changedStatus(worktree: string, base: string): Promise<{ status: 'A' | 'M' | 'D'; file: string }[]>;
  /** A detached checkout of `base` in a fresh directory under `parent` (default: the system temp directory) outside the job's worktree, with the branch's `HEAD` content of the `write` files written over it and the `remove` files deleted. Returns its path; on failure it removes what it made and throws. */
  baseCheckout(worktree: string, base: string, overlay: { write: string[]; remove: string[] }, parent?: string): Promise<string>;
  /** Removes a checkout `baseCheckout` made. Git failing throws. */
  removeBaseCheckout(worktree: string, path: string): Promise<void>;
  /** Commits on the base whose subject starts with `Revert`, with their full messages, as of a fetch it does first. Git failing throws. */
  reverts(): Promise<{ sha: string; message: string }[]>;
}

/** How a branch is offered for merge: a GitHub pull request today. */
export interface Proposals {
  push(worktree: string, branch: string): Promise<void>;
  createDraftPr(worktree: string, branch: string, title: string, body: string): Promise<{ number: number; url: string }>;
  updatePr(pr: number, title: string, body: string): Promise<void>;
  markReady(pr: number): Promise<void>;
  /** One plain comment on the PR. */
  commentPr(pr: number, body: string): Promise<void>;
  /** The PR's CI checks: all passed (or none configured), some still running, or one failed (named in detail). */
  checks(pr: number): Promise<{ state: 'passing' | 'pending' | 'failing'; detail: string }>;
  /** Squash-merges the PR only when its head is `expectedHead`, with `body` as the squash commit body (GitHub keeps the PR title as the subject), then deletes its remote branch; throws `MergeRefusedError` when the head differs. */
  merge(pr: number, expectedHead: string, body: string): Promise<void>;
  prState(pr: number): Promise<PrState>;
}

export const STICKY_MARKER = '<!-- werk:sticky -->';
