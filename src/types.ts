import type { IntakeResult, ReviewFinding } from './results.js';

export type Stage =
  | 'ready'
  | 'intake'
  | 'spec'
  | 'spec-review'
  | 'build'
  | 'gate'
  | 'review'
  | 'ready-to-merge'
  | 'needs-human'
  | 'needs-info'
  | 'done'
  | 'rejected';

export type StageKind = 'agent' | 'exec' | 'human' | 'end';

export const STAGE_KIND: Record<Stage, StageKind> = {
  ready: 'human',
  intake: 'agent',
  spec: 'agent',
  'spec-review': 'human',
  build: 'agent',
  gate: 'exec',
  review: 'agent',
  'ready-to-merge': 'human',
  'needs-human': 'human',
  'needs-info': 'human',
  done: 'end',
  rejected: 'end',
};

/** Stages that occupy a concurrency slot: something is working on the job. */
export function isActive(stage: Stage): boolean {
  const kind = STAGE_KIND[stage];
  return kind === 'agent' || kind === 'exec';
}

/** werk's own statuses; config maps each to a board option. */
export const STATUSES = [
  'ready',
  'in_progress',
  'needs_info',
  'spec_review',
  'approved',
  'needs_human',
  'ready_to_merge',
  'done',
  'rejected',
] as const;
export type Status = (typeof STATUSES)[number];

export function statusFor(stage: Stage): Status {
  switch (stage) {
    case 'ready':
      return 'ready';
    case 'needs-info':
      return 'needs_info';
    case 'spec-review':
      return 'spec_review';
    case 'needs-human':
      return 'needs_human';
    case 'ready-to-merge':
      return 'ready_to_merge';
    case 'done':
      return 'done';
    case 'rejected':
      return 'rejected';
    default:
      return 'in_progress';
  }
}

export interface Comment {
  author: string;
  body: string;
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  author: string;
  labels: string[];
  comments: Comment[];
  /** Board status mapped back to a werk status; null when the option maps to none. */
  status: Status | null;
  /** False once the issue is closed (completed or not planned). */
  open: boolean;
  /** Why a closed issue was closed, when GitHub says. */
  closedAs?: 'completed' | 'not_planned' | 'duplicate';
}

export type Feedback =
  | { kind: 'gate'; log: string }
  /** Reviewers asked for changes; with `should`, they approved and the project fixes their `should` findings before merging (`review.should = "fix"`). */
  | { kind: 'review'; findings: (ReviewFinding & { reviewer: string })[]; should?: true }
  | { kind: 'conflict' }
  | { kind: 'behind' }
  /** werk rebased the branch onto the moved base itself; `from` is the head before the rebase. */
  | { kind: 'rebased'; from: string }
  /** The branch holds commits of other unfinished jobs' branches. */
  | { kind: 'carried'; jobs: { issue: number; branch: string }[] }
  /** The check passed, but no test the branch added or changed fails on the base commit. */
  | { kind: 'repro'; reason: string; log: string }
  /** The check passed, but mutants of the lines the branch changed survived the tests. */
  | { kind: 'mutation'; survived: { file: string; line: number; description: string }[]; log: string }
  /** The builder stopped with a question (`blocked`) and a person answered it on `werk resume --answer`; `prior` is the feedback it was working from when it stopped. */
  | { kind: 'answer'; question: string; answer: string; prior?: Exclude<Feedback, { kind: 'answer' }> };

/** Why the build runs again, reading through an answer to the feedback the builder was working from. */
export function returnKind(f: Feedback | undefined): Exclude<Feedback, { kind: 'answer' }>['kind'] | 'answer' | undefined {
  return f?.kind === 'answer' ? (f.prior?.kind ?? 'answer') : f?.kind;
}

export interface Job {
  issue: number;
  stage: Stage;
  /** For needs-human: the stage the job left, where resume returns it. */
  left?: Stage;
  /** Why the job waits (needs-human, needs-info). */
  reason?: string;
  intake?: IntakeResult;
  branch?: string;
  worktree?: string;
  /** Repo-relative paths the spec expects the build to touch (trimmed, no leading `./`, unique); jobs sharing one are built one after the other. */
  files?: string[];
  /** Set only in `build`, before the first worktree: the job waits for overlapping jobs to merge. */
  held?: true;
  pr?: { number: number; url: string };
  prText?: { pr_title: string; pr_body: string };
  counters: { gate_attempts: number; review_rounds: number };
  /** What the last passing gate checked: the worktree's HEAD, and the newest base commit that HEAD contains. Cleared by a failing gate. Auto-merge needs it to equal the current HEAD and the current base tip. */
  gated?: { head: string; base: string };
  /** local mode: the person who approved the gated commit `head`; werk lands the job only while `head` equals `gated.head`. */
  approval?: { by: string; head: string };
  /** The changed paths (sorted, unique) that match `merge.hold_paths`, as the last passing gate saw them; a person merges while any is listed. `[]` is computed and none, absent is never computed (werk gates such a job again before it merges). A failing gate leaves it. */
  mergeHolds?: string[];
  /** Material for the next build: the failing gate log or the review findings. */
  feedback?: Feedback;
  review: {
    /** Last verdict per reviewer. */
    verdicts: Record<string, 'approve' | 'changes'>;
    /** Reviewers of the current round; null until routed. */
    pending: string[] | null;
    /** Advisory reviewers reported failed in the current round; cleared when the round completes. */
    failed?: string[];
    /** Reviewers whose results the last closed round used; replaced when a round closes, cleared when the next opens. A late report for one of them is counted, not rejected. */
    counted?: string[];
    /** The current round follows werk's own rebase of the branch, not a builder turn; cleared when the round completes. */
    rebased?: boolean;
    /** Findings of the latest approve of each blocking reviewer; shown by status, never sent to the builder; the gate drops those a later build addressed. */
    findings?: (ReviewFinding & { reviewer: string })[];
    /** Findings of the latest round of each blocking reviewer outside the branch's diff; shown by status, never sent to the builder, never judged. */
    outside?: (ReviewFinding & { reviewer: string })[];
    /** Findings sent to the builder by the latest round, judged when the job next passes the gate into review; `head` is the branch head the reviewers saw. */
    answering?: { head?: string; findings: (ReviewFinding & { reviewer: string })[] };
    /** `must` findings of the previous round that the build did not address; set on the gate pass into review, cleared when the round completes. */
    unaddressed?: (ReviewFinding & { reviewer: string })[];
    /** Findings werk posted to the PR per reviewer; kept for the job's life so a later round does not post or journal them again. */
    posted?: Record<string, ReviewFinding[]>;
    /** The job went back to build once for its approving reviewers' `should` findings (`review.should = "fix"`); kept for the job's life so it cannot return again. */
    shouldReturned?: true;
    /** Findings werk filed as follow-up issues per reviewer (`review.should = "file"`); kept for the job's life so a later round does not file them again. */
    filed?: Record<string, ReviewFinding[]>;
  };
  /** Session handles by key: a stage name, or `review:<reviewer>`. */
  sessions: Record<string, string>;
  updated?: string;
}

export function newJob(issue: number): Job {
  return {
    issue,
    stage: 'ready',
    counters: { gate_attempts: 0, review_rounds: 0 },
    review: { verdicts: {}, pending: null },
    sessions: {},
  };
}

/** How a person or GitHub sees a werk issue number: `W-12` for the files source (no GitHub issue behind it), `#12` otherwise. */
export function issueRef(source: { kind: string }, n: number): string {
  return source.kind === 'files' ? `W-${n}` : `#${n}`;
}

/** The issue number in `12`, `#12`, `W-12` or `w-12`; null for anything else (and for 0). */
export function parseIssueRef(raw: string): number | null {
  const m = /^(?:#|W-)?(\d+)$/i.exec(raw.trim());
  const n = m ? Number(m[1]) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
