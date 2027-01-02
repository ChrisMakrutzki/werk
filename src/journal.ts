// .werk/state/journal.jsonl: what happened, one JSON object per line, only ever appended.
// The CLI writes it; views and `werk log` read it. An agent runs from its `started` line until a valid
// `report` for the same subject (an issue or a routine), stage and reviewer, or the job's next transition (a review
// report without a reviewer covers the whole round). An invalid report sends the agent back to work: still running.
// A routine's `started` ends only at its valid report or `abandoned`.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Effect } from './machine.js';
import { type ActionStage, entrySubject, isRoutine, subjectKey, subjectLabel, type Subject } from './subject.js';
import { issueRef, type Stage } from './types.js';
import { formatTokens, type Usage } from './usage.js';

export type JournalEvent =
  | { kind: 'claimed'; title: string }
  | { kind: 'transition'; from: Stage; to: Stage; event: string; reason?: string; reviewers?: string[] }
  | { kind: 'effect'; effect: Effect['type']; pr?: { number: number; url: string }; path?: string; branch?: string; reviewer?: string; verdict?: 'approve' | 'changes'; findings?: number; /** update-checkout: why the main checkout was left alone. */ reason?: string; /** file-issue: the number of the issue werk opened. */ filed?: number; /** update-checkout: the outcome of `merge.after_update`, `ok` or why it failed; absent when it did not run. */ after_update?: string; /** land: the commit on the base. */ commit?: string }
  | { kind: 'started'; stage: ActionStage; reviewer?: string; session?: string; /** Read only: old journals. */ claude_dir?: string; profile?: string; model?: string; command?: string; /** A routine's attempt id (the one in its attempt record). */ attempt?: string }
  | { kind: 'report'; stage: ActionStage; reviewer?: string; session?: string; valid: boolean; failed?: true; counted?: true; error?: string; waiting_for?: string[]; usage?: Usage }
  | { kind: 'gate'; pass: boolean; duration_ms: number; log: string; timed_out?: boolean; carried?: number[] }
  | { kind: 'check'; reviewer: string; pass: boolean; duration_ms: number; log: string; timed_out?: true; exit_code?: number }
  | { kind: 'repro'; reproduced: boolean; files: string[]; duration_ms: number; log?: string; reason?: string; timed_out?: true; exit_code?: number; signal?: string; cleanup_error?: string }
  | { kind: 'mutation'; files: string[]; mutants: number; survived: { file: string; line: number; description: string }[]; duration_ms: number; log?: string; reason?: string; error?: string; timed_out?: true; exit_code?: number; signal?: string; cleanup_error?: string }
  | { kind: 'checks'; pr: number; state: 'passing' | 'pending' | 'failing'; detail: string }
  | { kind: 'finding'; reviewer: string; severity: 'must' | 'should'; file: string; line: number; summary: string; to: 'builder' | 'pr'; addressed?: boolean; outside_diff?: true }
  /** Read only: old journals; werk no longer writes it. */
  | { kind: 'needs-you'; stage: Stage; reviewer?: string; session: string }
  /** Read only: old journals; werk no longer writes it. */
  | { kind: 'pal-sandbox'; stage: 'build'; sandbox?: string }
  /** `werk run` stopped a model agent that stalled or looped; the job moved to needs-human. */
  | { kind: 'stopped'; stage: ActionStage; reviewer?: string; why: 'stall' | 'loop'; reason: string; session?: string }
  | { kind: 'abandoned'; stage: ActionStage; reviewer?: string; error: string }
  /** A routine opened an issue for one of its proposals. `number` is the issue (not `issue`: that field names an entry's subject). */
  | { kind: 'filed'; fp: string; number: number; title: string }
  | { kind: 'waiting'; on: number[]; error?: string; awaiting_review?: number; files?: string[] }
  | { kind: 'dropped' }
  /** `werk spec edit` replaced the job's spec.md at `path`; the stage did not change. */
  | { kind: 'spec-edited'; path: string }
  /** The gate's changed paths that match the hold globs changed while the merge policy would let werk merge: a person merges while any is listed. */
  | { kind: 'merge-hold'; paths: string[] }
  /** GitHub refused to merge the PR: its head is not the commit the gate passed on. */
  | { kind: 'merge-refused'; pr: number; head: string; gated: string }
  /** Landing found the base moved since the gate: `gated` is the base the gate passed on. */
  | { kind: 'land-refused'; gated: string; detail: string }
  /** local mode: a person approved the gated commit `head` of a job in ready-to-merge. */
  | { kind: 'approved'; by: string; head: string }
  /** Landing waits: the main checkout has the base branch checked out with changes to tracked files. */
  | { kind: 'land-waiting'; reason: string }
  /** werk refused to run git in `path`: repo git config names a program (`key (file)` each). */
  | { kind: 'git-config'; path: string; keys: string[] };

/** An entry is about an issue (`issue`) or a routine (`routine`), never both. */
export type JournalEntry = { at: string } & ({ issue: number; routine?: undefined } | { routine: string; issue?: undefined }) & JournalEvent;

export class Journal {
  readonly file: string;

  constructor(root: string) {
    this.file = join(root, '.werk', 'state', 'journal.jsonl');
  }

  append(subject: Subject, event: JournalEvent): void {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, JSON.stringify({ at: new Date().toISOString(), ...subject, ...event }) + '\n');
  }

  /** Every entry, oldest first; a line that does not parse (a torn write) or names neither an issue nor a routine is skipped. */
  read(): JournalEntry[] {
    if (!existsSync(this.file)) return [];
    const out: JournalEntry[] = [];
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as JournalEntry;
        if (e.issue !== undefined || e.routine !== undefined) out.push(e);
      } catch {
        // skip
      }
    }
    return out;
  }

  /** The last entry of a kind for a subject. */
  last<K extends JournalEntry['kind']>(subject: Subject, kind: K, entries = this.read()): Extract<JournalEntry, { kind: K }> | undefined {
    const key = subjectKey(subject);
    return entries.findLast((e): e is Extract<JournalEntry, { kind: K }> => subjectKey(entrySubject(e)) === key && e.kind === kind);
  }
}

/** An entry about an issue: what issue-only readers (stats, views, jobs) look at; a routine's entries are none of their business. */
export type IssueEntry = Extract<JournalEntry, { issue: number }>;

export const isIssueEntry = (e: JournalEntry): e is IssueEntry => e.issue !== undefined;

export type StartedEntry = Extract<JournalEntry, { kind: 'started' }>;

/** The key of an agent action in `runningActions`: subject, stage and reviewer. */
export function actionKey(subject: Subject, stage: string, reviewer?: string): string {
  return `${subjectKey(subject)}|${stage}|${reviewer ?? ''}`;
}

/**
 * The agents (and gate runs) started and not finished, keyed by `actionKey`, each as its last `started` entry: a `started` line
 * ends at a valid report for the same issue, stage and reviewer (a review report without a reviewer ends the whole round),
 * `abandoned`, the gate's or a check's result, the job's next transition, or a drop. An invalid report does not end it.
 */
export function runningActions(entries: JournalEntry[]): Map<string, StartedEntry> {
  const running = new Map<string, StartedEntry>();
  const endIssue = (issue: number, stage?: string) => {
    for (const [k, a] of running) if (a.issue === issue && (stage === undefined || a.stage === stage)) running.delete(k);
  };
  for (const e of entries) {
    const subject = entrySubject(e);
    // A routine's action ends only at its valid report or `abandoned`; the issue rules below never touch it.
    if (isRoutine(subject)) {
      if (e.kind === 'started') running.set(actionKey(subject, e.stage, e.reviewer), e);
      else if ((e.kind === 'report' && e.valid) || e.kind === 'abandoned') running.delete(actionKey(subject, e.stage, e.reviewer));
      continue;
    }
    const issue = subject.issue;
    switch (e.kind) {
      case 'started':
        running.set(actionKey(subject, e.stage, e.reviewer), e);
        break;
      case 'report':
        if (!e.valid) break;
        if (e.stage === 'review' && !e.reviewer) endIssue(issue, 'review');
        else running.delete(actionKey(subject, e.stage, e.reviewer));
        break;
      case 'abandoned':
        running.delete(actionKey(subject, e.stage, e.reviewer));
        break;
      case 'gate':
        running.delete(actionKey(subject, 'gate'));
        break;
      case 'check':
        running.delete(actionKey(subject, 'review', e.reviewer));
        break;
      case 'transition':
      case 'dropped':
        endIssue(issue);
        break;
    }
  }
  return running;
}

/** Whether the action has a `started` entry after the job's last `claimed` entry (a routine has no `claimed`: the whole journal). */
export function startedSinceClaim(entries: JournalEntry[], subject: Subject, stage: string, reviewer?: string): boolean {
  const key = subjectKey(subject);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (subjectKey(entrySubject(e)) !== key) continue;
    if (e.kind === 'claimed') return false;
    if (e.kind === 'started' && e.stage === stage && e.reviewer === reviewer) return true;
  }
  return false;
}

export function clock(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function seconds(ms: number): string {
  return ms < 60e3 ? `${(ms / 1e3).toFixed(1)}s` : `${Math.floor(ms / 60e3)}m${String(Math.round((ms % 60e3) / 1e3)).padStart(2, '0')}s`;
}

/** One entry as a line of text for `werk log`. */
export function describe(e: JournalEntry, source: { kind: string } = { kind: 'github-project' }): string {
  const ref = (n: number) => issueRef(source, n);
  const who = (stage: string, reviewer?: string) => (reviewer ? `${stage} (${reviewer})` : stage);
  let what: string;
  switch (e.kind) {
    case 'claimed':
      what = `claimed: ${e.title}`;
      break;
    case 'transition':
      what = `${e.from} → ${e.to} [${e.event}]${e.reviewers ? ` reviewers: ${e.reviewers.join(', ')}` : ''}${e.reason ? `: ${e.reason}` : ''}`;
      break;
    case 'effect':
      what = [e.effect, e.pr ? `#${e.pr.number} ${e.pr.url}` : null, e.filed !== undefined ? ref(e.filed) : null, e.commit, e.branch, e.path, e.reviewer ? (e.verdict ? `(${e.reviewer}, ${e.verdict}, ${e.findings} findings)` : `(${e.reviewer})`) : null].filter(Boolean).join(' ') + (e.reason ? `: ${e.reason}` : '') + (e.after_update === undefined ? '' : e.after_update === 'ok' ? ' (after-update ok)' : ` (after-update failed: ${e.after_update})`);
      break;
    case 'started':
      what = `started ${who(e.stage, e.reviewer)}: ${[e.profile ? `profile ${e.profile}` : null, e.model ? `model ${e.model}` : `command ${e.command}`, e.session ? `session ${e.session}` : null].filter(Boolean).join(', ')}`;
      break;
    case 'report':
      what = `report ${who(e.stage, e.reviewer)}: ${e.failed ? 'failed' : e.valid ? (e.counted ? 'valid, already counted with the round' : 'valid') : `invalid: ${e.error}`}${e.waiting_for?.length ? `; waiting for ${e.waiting_for.join(', ')}` : ''}${e.usage ? `; ${formatTokens(e.usage.tokens)} tokens${e.usage.cost_usd !== undefined ? ` ($${e.usage.cost_usd.toFixed(2)})` : ''}` : ''}`;
      break;
    case 'gate':
      what = `gate ${e.pass ? 'passed' : e.timed_out ? 'timed out' : 'failed'} in ${seconds(e.duration_ms)} (log ${e.log})${e.carried?.length ? `, branch carries ${e.carried.map(ref).join(', ')}` : ''}`;
      break;
    case 'check':
      what = `check (${e.reviewer}) ${e.pass ? 'passed' : e.timed_out ? 'timed out' : 'failed'} in ${seconds(e.duration_ms)} (log ${e.log})`;
      break;
    case 'repro':
      what = e.reproduced
        ? `repro: tests fail on the base (${e.timed_out ? 'timed out' : e.exit_code !== undefined ? `exit ${e.exit_code}` : e.signal ? `killed by ${e.signal}` : 'killed'}): ${e.files.join(', ')}`
        : `repro: no test fails without the change: ${e.reason}`;
      break;
    case 'mutation': {
      const list = e.survived.map((s) => `${s.file}:${s.line} (${s.description})`).join(', ');
      what = e.error
        ? `mutation: failed: ${e.error}`
        : e.reason
          ? `mutation: skipped: ${e.reason}`
          : e.survived.length
            ? `mutation: ${e.mutants} mutants, ${e.survived.length} survived: ${list}`
            : `mutation: ${e.mutants} mutants, none survived on the changed lines`;
      break;
    }
    case 'checks':
      what = `checks on PR #${e.pr} ${e.state}: ${e.detail}`;
      break;
    case 'finding': {
      const outcome = e.to === 'pr' ? (e.outside_diff ? 'on the PR (outside the diff)' : 'on the PR') : e.addressed === undefined ? 'not judged' : e.addressed ? 'addressed' : 'not addressed';
      what = `finding [${e.severity}] ${e.file ? `${e.file}:${e.line} ` : ''}(${e.reviewer}): ${e.summary} → ${outcome}`;
      break;
    }
    case 'needs-you':
      what = `${who(e.stage, e.reviewer)} needs you in pal (${e.session})`;
      break;
    case 'pal-sandbox':
      what = e.sandbox !== undefined ? `${e.stage} sandboxed by pal's [sandbox]; profile sandbox "${e.sandbox}" only requires it, [sandboxes.${e.sandbox}] runs its gate and checks` : `${e.stage} sandboxed by pal's [sandbox] (the profile has no sandbox)`;
      break;
    case 'stopped':
      what = `${who(e.stage, e.reviewer)} stopped (${e.why}): ${e.reason}`;
      break;
    case 'abandoned':
      what = `${who(e.stage, e.reviewer)} left for a person: ${e.error}`;
      break;
    case 'filed':
      what = `filed ${ref(e.number)} (fp ${e.fp}): ${e.title}`;
      break;
    case 'waiting':
      what = `waiting on ${e.on.map(ref).join(', ')}${e.awaiting_review !== undefined ? `: limits.awaiting_review (${e.awaiting_review}) reached, PRs wait for a person` : e.files?.length ? `: overlapping files ${e.files.join(', ')}` : e.error ? `: ${e.error}` : ''}`;
      break;
    case 'dropped':
      what = 'dropped';
      break;
    case 'spec-edited':
      what = `spec edited (${e.path})`;
      break;
    case 'merge-hold':
      what = e.paths.length ? `merge held for a person: changes ${e.paths.join(', ')}` : 'merge hold released';
      break;
    case 'merge-refused':
      what = `merge refused: the PR head is ${e.head}, the gate passed on ${e.gated}`;
      break;
    case 'land-refused':
      what = `land refused: ${e.detail}`;
      break;
    case 'approved':
      what = `approved by ${e.by} at ${e.head}`;
      break;
    case 'land-waiting':
      what = `land waiting: ${e.reason}`;
      break;
    case 'git-config':
      what = `refused to run git in ${e.path}: repo git config names a program: ${e.keys.join(', ')}`;
      break;
  }
  return `${clock(e.at)}  ${subjectLabel(entrySubject(e), source)}  ${what}`;
}
