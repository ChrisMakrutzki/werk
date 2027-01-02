// The stage table as a pure function: (job, event, config) → (job, effects).
// The caller performs the effects; nothing here touches the world.

import { type Config, usesSandbox } from './config.js';
import type { BuildResult, IntakeResult, ReviewFinding, ReviewResult, SpecResult } from './results.js';
import { type Feedback, type Job, issueRef, returnKind, type Stage } from './types.js';

export type Event =
  | { type: 'claim' }
  | { type: 'intake'; result: IntakeResult }
  | { type: 'spec'; result: SpecResult; /** The job overlaps one that is building: enter build held, without a worktree. */ hold?: true }
  | { type: 'approved'; hold?: true }
  /** A held job's blockers are gone and a slot is free: create its worktree. */
  | { type: 'release' }
  | { type: 'build'; result: BuildResult }
  | { type: 'gate'; pass: boolean; log: string; /** On a pass: the changed paths that match the hold globs, `[]` for none. */ mergeHolds?: string[]; carried?: { issue: number; branch: string }[]; /** After an automatic rebase: the patch is the same as before it. */ unchanged?: boolean; /** What the gate checked: HEAD and the base commit it contained. */ gated?: { head: string; base: string }; /** The check passed but no test the branch added or changed fails without the change. */ repro?: { reason: string; log: string }; /** The check passed but mutants of the changed lines survived the tests (only set when survivors remain). */ mutation?: { survived: { file: string; line: number; description: string }[]; log: string }; /** The mutation run failed (no valid result): a setup problem for a person. */ mutationError?: string; /** `must` findings of the round this gate ends that the build did not address. */ unaddressed?: (ReviewFinding & { reviewer: string })[]; /** Findings of the round this gate ends that the build addressed. */ addressed?: (ReviewFinding & { reviewer: string })[]; /** Reviewers with at least one finding of the answered round that the build did not leave unaddressed. */ addressedReviewers?: string[] }
  | { type: 'review'; results: Record<string, ReviewResult>; /** Advisory reviewers reported failed this round. */ failed?: string[]; /** The branch head the reviewers saw. */ head?: string; /** Findings of blocking reviewers outside the branch's diff: on the PR only, never blocking. */ outside?: Record<string, ReviewFinding[]> }
  | { type: 'merged' }
  | { type: 'conflict' }
  | { type: 'behind'; /** werk rebased the branch cleanly itself; `from` is the head before. */ rebased?: { from: string } }
  | { type: 'closed' }
  /** The issue of a job waiting on a person, before any PR, was closed. */
  | { type: 'issue-closed'; completed: boolean }
  /** `landed`: the gated commit is already on the base (a land whose cleanup failed), so only clean up. Local mode only. */
  | { type: 'auto-merge'; landed?: true }
  /** `merge.push = "main"`: the local base has commits that are not on `origin`, so landing cannot push. */
  | { type: 'diverged'; branch: string }
  | { type: 'checks-failed'; detail: string }
  /** An agent was given up: `werk run` stopped it (stalled or looping), or `werk next` found its prompt file replaced. */
  | { type: 'stopped'; reason: string }
  | { type: 'resume'; /** The person's answer to the question the builder stopped with. */ answer?: string }
  /** `merge.via = "local"`: a person approves the gated commit of a job werk does not land itself. */
  | { type: 'approve'; by: string }
  /** `merge.via = "local"`: a person sends a job in ready-to-merge to needs-human. */
  | { type: 'reject'; by: string; reason?: string };

/** A finding counts as addressed when a build hunk lies within this many lines of it. */
export const FINDING_WINDOW = 3;

/** Two findings are at the same spot when their lines lie within `FINDING_WINDOW` of each other, or when both have no line (line <= 0). */
function sameSpot(a: { line: number }, b: { line: number }): boolean {
  return a.line <= 0 || b.line <= 0 ? a.line <= 0 && b.line <= 0 : Math.abs(a.line - b.line) <= FINDING_WINDOW;
}

/** The same finding: reviewer, severity, file, line and summary all equal. */
function sameFinding(a: ReviewFinding & { reviewer: string }, b: ReviewFinding & { reviewer: string }): boolean {
  return a.reviewer === b.reviewer && a.severity === b.severity && a.file === b.file && a.line === b.line && a.summary === b.summary;
}

/** The findings of `reviewer` that match none werk already posted to the PR for this job: same file, line window and first summary line. */
export function unposted(job: Job, reviewer: string, findings: ReviewFinding[]): ReviewFinding[] {
  return unmatched(job.review.posted?.[reviewer] ?? [], findings);
}

function unmatched(known: ReviewFinding[], findings: ReviewFinding[]): ReviewFinding[] {
  return findings.filter((f) => !known.some((p) => p.file === f.file && sameSpot(f, p) && p.summary.split('\n')[0] === f.summary.split('\n')[0]));
}

const TITLE_MAX = 100;

/** The follow-up issue for a `should` finding the change went ahead without (`review.should = "file"`). */
export function followUp(job: Job, f: ReviewFinding & { reviewer: string }, source: { kind: string }): { title: string; body: string } {
  const first = f.summary.split('\n')[0]!;
  const title = first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1)}…` : first;
  const where = f.file === '' ? '' : `\`${f.file}${f.line > 0 ? `:${f.line}` : ''}\`\n\n`;
  const intro = `Follow-up to ${issueRef(source, job.issue)}${job.pr ? ` (PR #${job.pr.number})` : ''}: the \`${f.reviewer}\` reviewer approved with this \`should\` finding, which the change went ahead without.`;
  return { title, body: `${intro}\n\n${where}${f.summary}` };
}

/** The first finding of this round that repeats an unaddressed `must` of the previous round: same reviewer, same file, same line window. */
export function repeatedMust(findings: (ReviewFinding & { reviewer: string })[], unaddressed: (ReviewFinding & { reviewer: string })[]) {
  return findings.find(
    (f) =>
      f.severity === 'must' &&
      f.file !== '' &&
      unaddressed.some(
        (p) =>
          p.reviewer === f.reviewer &&
          p.file === f.file &&
          sameSpot(f, p),
      ),
  );
}

export type Effect =
  | { type: 'comment'; body: string }
  | { type: 'write-spec'; markdown: string }
  | { type: 'create-worktree' }
  | { type: 'push' }
  | { type: 'create-pr' }
  | { type: 'update-pr' }
  | { type: 'pr-ready' }
  | { type: 'pr-comment'; reviewer: string; verdict: 'approve' | 'changes'; findings: number; body: string }
  /** A follow-up issue on the board for a `should` finding (`review.should = "file"`). */
  | { type: 'file-issue'; reviewer: string; title: string; body: string }
  | { type: 'merge' }
  /** `merge.via = "local"`: the gated tree as one commit on the local base branch. */
  | { type: 'land' }
  /** The job's sandbox container, its volume and env file; only when some profile has a sandbox. */
  | { type: 'remove-sandbox' }
  | { type: 'remove-worktree'; path: string; branch: string | undefined }
  | { type: 'update-checkout' };

export interface Transition {
  job: Job;
  effects: Effect[];
}

export class TransitionError extends Error {}

/** Which stage accepts which event. */
const ACCEPTS: Record<Event['type'], Stage[]> = {
  claim: ['ready', 'needs-info'],
  intake: ['intake'],
  spec: ['spec'],
  approved: ['spec-review'],
  release: ['build'],
  build: ['build'],
  gate: ['gate'],
  review: ['review'],
  merged: ['ready-to-merge', 'needs-human'],
  conflict: ['ready-to-merge'],
  behind: ['ready-to-merge'],
  closed: ['ready-to-merge', 'needs-human'],
  'auto-merge': ['ready-to-merge'],
  diverged: ['ready-to-merge'],
  'checks-failed': ['ready-to-merge'],
  stopped: ['intake', 'spec', 'build', 'review'],
  resume: ['needs-human'],
  approve: ['ready-to-merge'],
  reject: ['ready-to-merge'],
  'issue-closed': ['needs-info', 'spec-review', 'needs-human'],
};

export function branchName(template: string, issue: number, intake: IntakeResult): string {
  return template
    .replaceAll('{type}', intake.type ?? 'feature')
    .replaceAll('{slug}', intake.slug ?? `issue-${issue}`)
    .replaceAll('{issue}', String(issue));
}

function clone(job: Job): Job {
  return structuredClone(job);
}

function enterBuild(job: Job, effects: Effect[], hold = false): void {
  job.stage = 'build';
  if (hold && !job.worktree) job.held = true;
  else if (!job.worktree) effects.push({ type: 'create-worktree' });
}

/** Spec file paths as compared for overlap: trimmed, a leading `./` removed, duplicates removed. */
export function normaliseFiles(files: string[]): string[] {
  return [...new Set(files.map((f) => f.trim().replace(/^(\.\/)+/, '')))];
}

/** The reason of a job whose PR was closed without merging. */
export function prClosedReason(pr: number | undefined): string {
  return `PR #${pr} was closed without merging; reopen it and resume, or drop the job`;
}

function needsHuman(job: Job, left: Stage, reason: string): void {
  job.stage = 'needs-human';
  job.left = left;
  job.reason = reason;
}

export function isAdvisory(config: Config, name: string): boolean {
  return config.reviewers.find((r) => r.name === name)?.mode === 'advisory';
}

function reviewComment(name: string, r: ReviewResult, header: string): Effect {
  const list = r.findings.map((f) => `- [${f.severity}] ${f.file}:${f.line}: ${f.summary}`).join('\n');
  return {
    type: 'pr-comment',
    reviewer: name,
    verdict: r.verdict,
    findings: r.findings.length,
    body: `${header}\n\n${list}`,
  };
}

function advisoryComment(name: string, r: ReviewResult): Effect {
  return reviewComment(name, r, `**werk** · advisory review \`${name}\`: ${r.verdict} (does not block)`);
}

function approvalComment(name: string, r: ReviewResult): Effect {
  return reviewComment(name, r, `**werk** · review \`${name}\`: approve`);
}

/** Reviewers to rerun: blocking ones whose last verdict was "changes"; null means route afresh. */
function rerunReviewers(job: Job, config: Config): string[] | null {
  const changes = Object.entries(job.review.verdicts)
    .filter(([name, v]) => v === 'changes' && !isAdvisory(config, name))
    .map(([name]) => name);
  return changes.length ? changes : null;
}

/** After a build that answered a round: the reviewers that asked for changes, plus blocking reviewers whose findings the build touched. Null when none asked for changes: route afresh. */
function rerunAfterBuild(job: Job, config: Config, addressed: string[] = []): string[] | null {
  const changes = rerunReviewers(job, config);
  if (!changes) return null;
  return [...changes, ...addressed.filter((name) => !changes.includes(name) && !isAdvisory(config, name))].filter((name, i, all) => all.indexOf(name) === i);
}

/** After a conflict or rebase return: every blocking reviewer the job has a verdict from; the code reviewer when there is none. */
function rerunAfterConflict(job: Job, config: Config): string[] {
  const names = Object.keys(job.review.verdicts).filter((name) => !isAdvisory(config, name));
  return names.length ? names : ['code'];
}

export function transition(prev: Job, event: Event, config: Config): Transition {
  if (!ACCEPTS[event.type].includes(prev.stage)) {
    throw new TransitionError(`issue ${issueRef(config.source, prev.issue)} is in stage "${prev.stage}"; it does not take a "${event.type}" event`);
  }
  const job = clone(prev);
  const effects: Effect[] = [];
  delete job.reason;
  // Without a PR nothing is pushed, opened, updated, readied or commented on.
  const local = config.merge.via === 'local';

  switch (event.type) {
    case 'claim':
      job.stage = 'intake';
      break;

    case 'intake': {
      const r = event.result;
      job.intake = r;
      if (r.verdict === 'accept') {
        job.branch = branchName(config.branch, job.issue, r);
        job.stage = 'spec';
      } else if (r.verdict === 'needs-info') {
        job.stage = 'needs-info';
        job.reason = r.message!;
        effects.push({ type: 'comment', body: r.message! });
      } else {
        job.stage = 'rejected';
        job.reason = r.message!;
        effects.push({ type: 'comment', body: r.message! });
        if (usesSandbox(config)) effects.push({ type: 'remove-sandbox' });
      }
      break;
    }

    case 'spec':
      effects.push({ type: 'write-spec', markdown: event.result.spec_markdown }, { type: 'comment', body: event.result.spec_markdown });
      if (event.result.files?.length) job.files = normaliseFiles(event.result.files);
      if (config.spec.approval === 'human') job.stage = 'spec-review';
      else enterBuild(job, effects, event.hold);
      break;

    case 'approved':
      enterBuild(job, effects, event.hold);
      break;

    case 'release':
      if (!job.held) throw new TransitionError(`issue ${issueRef(config.source, job.issue)} is not held; it does not take a "release" event`);
      delete job.held;
      effects.push({ type: 'create-worktree' });
      break;

    case 'build':
      if (event.result.verdict === 'done') {
        job.prText = { pr_title: event.result.pr_title!, pr_body: event.result.pr_body! };
        job.stage = 'gate';
      } else {
        needsHuman(job, 'build', event.result.message!);
      }
      break;

    case 'gate':
      if (event.pass && event.mergeHolds !== undefined) job.mergeHolds = event.mergeHolds;
      if (event.pass && event.gated && !event.repro && !event.mutation && !event.mutationError) job.gated = event.gated;
      else delete job.gated;
      if (event.pass && event.repro && !event.carried?.length) {
        // The check passed, but no test the branch added or changed fails without the change: no push, back to build.
        job.counters.gate_attempts += 1;
        job.feedback = { kind: 'repro', reason: event.repro.reason, log: event.repro.log };
        if (job.counters.gate_attempts >= config.limits.gate_attempts) {
          needsHuman(job, 'gate', `no test fails without the change: ${event.repro.reason}`);
        } else {
          enterBuild(job, effects);
        }
      } else if (event.pass && event.mutation && !event.carried?.length) {
        // The check passed, but mutants of the changed lines survived the tests: no push, back to build.
        job.counters.gate_attempts += 1;
        job.feedback = { kind: 'mutation', survived: event.mutation.survived, log: event.mutation.log };
        if (job.counters.gate_attempts >= config.limits.gate_attempts) {
          needsHuman(job, 'gate', `mutants survived on the changed lines: ${event.mutation.survived.map((s) => `${s.file}:${s.line}`).join(', ')}`);
        } else {
          enterBuild(job, effects);
        }
      } else if (event.pass && event.mutationError !== undefined && !event.carried?.length) {
        // The mutation tool failed: nothing the builder can fix, so a person looks. No attempt counted.
        needsHuman(job, 'gate', event.mutationError);
      } else if (event.pass && event.carried?.length) {
        // The check passed, but the branch holds other unfinished jobs' commits: no push, back to build.
        job.counters.gate_attempts += 1;
        job.feedback = { kind: 'carried', jobs: event.carried };
        if (job.counters.gate_attempts >= config.limits.gate_attempts) {
          const names = event.carried.map((c) => `${issueRef(config.source, c.issue)} (${c.branch})`).join(', ');
          const ids = event.carried.map((c) => issueRef(config.source, c.issue)).join(', ');
          needsHuman(job, 'gate', `branch carries commits of ${names}; rebase onto the base branch without them, or wait until ${ids} is done`);
        } else {
          enterBuild(job, effects);
        }
      } else if (event.pass && event.unchanged && job.feedback?.kind === 'rebased') {
        // werk's own rebase left the patch as it was: the approval stands, so push and wait to merge.
        job.counters.gate_attempts = 0;
        delete job.feedback;
        if (!local) effects.push({ type: 'push' });
        job.stage = 'ready-to-merge';
      } else if (event.pass) {
        // After resolving a conflict or rebasing onto a moved base, every blocking reviewer that reviewed the job checks the result.
        const afterConflict = ['conflict', 'behind', 'rebased'].includes(returnKind(job.feedback) ?? '');
        job.counters.gate_attempts = 0;
        if (job.feedback?.kind === 'rebased') job.review.rebased = true;
        else delete job.review.rebased;
        delete job.feedback;
        if (!local) effects.push({ type: 'push' }, { type: job.pr ? 'update-pr' : 'create-pr' });
        job.stage = 'review';
        delete job.review.failed;
        delete job.review.counted;
        delete job.review.answering;
        if (event.unaddressed?.length) job.review.unaddressed = event.unaddressed;
        else delete job.review.unaddressed;
        if (event.addressed?.length && job.review.findings) {
          const open = job.review.findings.filter((f) => !event.addressed!.some((a) => sameFinding(a, f)));
          if (open.length) job.review.findings = open;
          else delete job.review.findings;
        }
        job.review.pending = afterConflict ? rerunAfterConflict(job, config) : rerunAfterBuild(job, config, event.addressedReviewers);
      } else {
        job.counters.gate_attempts += 1;
        job.feedback = { kind: 'gate', log: event.log };
        if (job.counters.gate_attempts >= config.limits.gate_attempts) {
          needsHuman(job, 'gate', `gate failed ${job.counters.gate_attempts} times`);
        } else {
          enterBuild(job, effects);
        }
      }
      break;

    case 'review': {
      const pending = job.review.pending ?? [];
      const failed = event.failed ?? [];
      const missing = pending.filter((name) => !event.results[name] && !(isAdvisory(config, name) && failed.includes(name)));
      if (missing.length) throw new TransitionError(`review results missing for: ${missing.join(', ')}`);
      const blocking = pending.filter((name) => !isAdvisory(config, name));
      // What was posted before this round: every finding of the round is compared against it, not against the round's own.
      const before = { ...job, review: { ...job.review, posted: { ...job.review.posted } } };
      const findings: Extract<Feedback, { kind: 'review' }>['findings'] = [];
      for (const name of blocking) {
        const r = event.results[name]!;
        job.review.verdicts[name] = r.verdict;
        findings.push(...r.findings.map((f) => ({ ...f, reviewer: name })));
      }
      // A newer verdict of a blocking reviewer supersedes its kept findings; an approve keeps its own for status.
      const kept = (job.review.findings ?? []).filter((f) => !blocking.includes(f.reviewer));
      for (const { name } of config.reviewers) {
        const r = event.results[name];
        if (!blocking.includes(name) || !r || r.verdict !== 'approve') continue;
        kept.push(...r.findings.map((f) => ({ ...f, reviewer: name })));
      }
      if (kept.length) job.review.findings = kept;
      else delete job.review.findings;
      // Outside-diff findings of a blocking reviewer are kept for status only; its next round replaces them, and a reviewer not in the round keeps its own.
      const keptOutside = (job.review.outside ?? []).filter((f) => !blocking.includes(f.reviewer));
      for (const { name } of config.reviewers) {
        if (!blocking.includes(name)) continue;
        keptOutside.push(...(event.outside?.[name] ?? []).map((f) => ({ ...f, reviewer: name })));
      }
      if (keptOutside.length) job.review.outside = keptOutside;
      else delete job.review.outside;
      // Advisory findings go to the PR, never to the builder; so do the findings of a blocking approve, which would otherwise die with the worktree.
      for (const { name } of config.reviewers) {
        const r = event.results[name];
        if (!pending.includes(name) || !r || !r.findings.length) continue;
        if (!isAdvisory(config, name) && r.verdict !== 'approve') continue;
        const fresh = unposted(before, name, r.findings);
        if (!fresh.length) continue;
        const shown = { ...r, findings: fresh };
        if (!local) effects.push(isAdvisory(config, name) ? advisoryComment(name, shown) : approvalComment(name, shown));
        (job.review.posted ??= {})[name] = [...(job.review.posted[name] ?? []), ...fresh];
      }
      for (const { name } of config.reviewers) {
        const outside = event.outside?.[name];
        if (!pending.includes(name) || isAdvisory(config, name) || !outside?.length) continue;
        const fresh = unposted(before, name, outside);
        if (!fresh.length) continue;
        (job.review.posted ??= {})[name] = [...(job.review.posted[name] ?? []), ...fresh];
        if (!local) effects.push(reviewComment(name, { ...event.results[name]!, findings: fresh }, `**werk** · review \`${name}\`: outside the diff (does not block)`));
      }
      const counted = pending.filter((name) => event.results[name]);
      if (counted.length) job.review.counted = counted;
      else delete job.review.counted;
      job.review.pending = null;
      delete job.review.failed;
      delete job.review.rebased;
      const previous = job.review.unaddressed ?? [];
      delete job.review.unaddressed;
      if (blocking.every((name) => job.review.verdicts[name] === 'approve')) {
        const should = job.review.findings ?? [];
        if (config.review.should === 'fix' && should.length && !job.review.shouldReturned && job.counters.review_rounds + 1 < config.limits.review_rounds) {
          // Approved, but this project fixes the should findings once before merging: back to build, PR stays draft.
          job.review.shouldReturned = true;
          job.counters.review_rounds += 1;
          job.feedback = { kind: 'review', findings: should.map((f) => ({ ...f })), should: true };
          job.review.answering = { findings: should.map((f) => ({ ...f })), ...(event.head ? { head: event.head } : {}) };
          enterBuild(job, effects);
          break;
        }
        if (!local) effects.push({ type: 'pr-ready' });
        if (config.review.should === 'file') {
          for (const f of should) {
            if (!unmatched(job.review.filed?.[f.reviewer] ?? [], [f]).length) continue;
            const { title, body } = followUp(job, f, config.source);
            effects.push({ type: 'file-issue', reviewer: f.reviewer, title, body });
            (job.review.filed ??= {})[f.reviewer] = [...(job.review.filed[f.reviewer] ?? []), f];
          }
        }
        job.stage = 'ready-to-merge';
        break;
      }
      job.counters.review_rounds += 1;
      job.feedback = { kind: 'review', findings };
      const repeat = config.limits.stop_on_repeated_must ? repeatedMust(findings, previous) : undefined;
      job.review.answering = { findings, ...(event.head ? { head: event.head } : {}) };
      if (repeat) {
        needsHuman(job, 'build', `reviewer ${repeat.reviewer} repeats a must finding the build did not address: ${repeat.file}:${repeat.line} ${repeat.summary.split('\n')[0]}`);
      } else if (job.counters.review_rounds >= config.limits.review_rounds) {
        needsHuman(job, 'build', `reviewers still ask for changes after ${job.counters.review_rounds} rounds`);
      } else {
        enterBuild(job, effects);
      }
      break;
    }

    case 'conflict':
      job.feedback = { kind: 'conflict' };
      enterBuild(job, effects);
      break;

    case 'behind':
      if (event.rebased) {
        job.feedback = { kind: 'rebased', from: event.rebased.from };
        job.stage = 'gate';
      } else {
        job.feedback = { kind: 'behind' };
        enterBuild(job, effects);
      }
      break;

    case 'closed':
      // From needs-human the job keeps the stage it left, so a resume returns there.
      needsHuman(job, prev.stage === 'needs-human' ? prev.left! : 'ready-to-merge', prClosedReason(job.pr?.number));
      break;

    case 'checks-failed':
      needsHuman(job, 'ready-to-merge', `PR #${job.pr?.number} cannot auto-merge: ${event.detail}`);
      break;

    case 'diverged':
      needsHuman(job, 'ready-to-merge', `${event.branch} has commits not on origin/${event.branch}; push or reset it, then werk resume ${job.issue}`);
      break;

    case 'auto-merge':
      if (event.landed && !local) throw new TransitionError('auto-merge landed needs merge.via = "local"');
      if (!event.landed) effects.push({ type: local ? 'land' : 'merge' });
    // falls through: merged by werk, cleaned up as any merge
    case 'merged':
      if (usesSandbox(config)) effects.push({ type: 'remove-sandbox' });
      if (job.worktree) effects.push({ type: 'remove-worktree', path: job.worktree, branch: job.branch });
      effects.push({ type: 'update-checkout' });
      delete job.worktree;
      delete job.left;
      job.stage = 'done';
      break;

    case 'stopped':
      needsHuman(job, job.stage, event.reason);
      break;

    case 'issue-closed':
      if (job.pr) throw new TransitionError(`issue ${issueRef(config.source, job.issue)} has a pull request; a closed issue does not end it`);
      delete job.left;
      job.stage = event.completed ? 'done' : 'rejected';
      job.reason = `issue ${issueRef(config.source, job.issue)} was closed ${event.completed ? 'as completed' : 'without being completed'}`;
      if (usesSandbox(config)) effects.push({ type: 'remove-sandbox' });
      break;

    case 'approve':
      if (!local) throw new TransitionError(`issue ${issueRef(config.source, job.issue)}: approve is for merge.via = "local"`);
      if (!job.gated) throw new TransitionError(`issue ${issueRef(config.source, job.issue)} has no gated commit to approve`);
      job.approval = { by: event.by, head: job.gated.head };
      break;

    case 'reject':
      if (!local) throw new TransitionError(`issue ${issueRef(config.source, job.issue)}: reject is for merge.via = "local"`);
      delete job.approval;
      needsHuman(job, 'ready-to-merge', event.reason === undefined ? `rejected by ${event.by}` : `rejected by ${event.by}: ${event.reason}`);
      break;

    case 'resume': {
      const to = job.left!;
      delete job.left;
      job.counters = { gate_attempts: 0, review_rounds: 0 };
      if (to === 'build' && event.answer !== undefined) {
        const prior = job.feedback?.kind === 'answer' ? job.feedback.prior : job.feedback;
        job.feedback = { kind: 'answer', question: prev.reason ?? '', answer: event.answer, ...(prior ? { prior } : {}) };
      }
      if (to === 'build') enterBuild(job, effects);
      else job.stage = to;
      break;
    }
  }
  return { job, effects };
}
