// What an action is about: an issue (a job) or a routine. Everything keyed per action (journal lines, state and
// exchange dirs, live logs, locks, sandbox names) goes through a Subject. No engine import: this stays plain data.

import { issueRef, parseIssueRef, type Stage } from './types.js';

export type Subject = { issue: number } | { routine: string };

/** The stage an action runs under: a job's stage, or `routine` for a routine action. Not a `Stage`: machine code never sees it. */
export type ActionStage = Stage | 'routine';

/** A routine name goes into paths and container names: this rule is the only guard against path traversal. */
export const ROUTINE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isIssue(s: Subject): s is { issue: number } {
  return 'issue' in s;
}

export function isRoutine(s: Subject): s is { routine: string } {
  return 'routine' in s;
}

/** `12` or `routine:deps`: what the CLI takes and the journal and container maps are keyed by. */
export function subjectKey(s: Subject): string {
  return isIssue(s) ? String(s.issue) : `routine:${s.routine}`;
}

/** `12`, `#12`, `W-12`, `w-12` or `routine:<name>`; null for anything else. */
export function parseSubject(raw: string): Subject | null {
  const t = raw.trim();
  if (t.startsWith('routine:')) {
    const name = t.slice('routine:'.length);
    return ROUTINE_NAME.test(name) ? { routine: name } : null;
  }
  const n = parseIssueRef(t);
  return n === null ? null : { issue: n };
}

/** How a person sees the subject: `#12` (`W-12` for the files source) or `routine deps`. */
export function subjectLabel(s: Subject, source: { kind: string }): string {
  return isIssue(s) ? issueRef(source, s.issue) : `routine ${s.routine}`;
}

/** The subject a journal entry is about (`Journal.read` drops lines with neither field). */
export function entrySubject(e: { issue?: number; routine?: string }): Subject {
  return e.routine !== undefined ? { routine: e.routine } : { issue: e.issue as number };
}

/** The subject's folder name under `.werk/state` (and under the live and cache folders): `12` or `routines/deps`. */
export function subjectPath(s: Subject): string {
  return isIssue(s) ? String(s.issue) : `routines/${s.routine}`;
}

/** The subject inside a container, volume or network name: `12` or `routine-deps`. */
export function subjectSlug(s: Subject): string {
  return isIssue(s) ? String(s.issue) : `routine-${s.routine}`;
}
