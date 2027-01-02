import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Effect, type Event, transition, TransitionError } from '../src/machine.js';
import type { IntakeResult, ReviewResult } from '../src/results.js';
import { type Job, newJob, type Stage } from '../src/types.js';
import { config } from './helpers.js';

const cfg = config();
const advCfg = config({
  reviewers: [
    { name: 'code', agent: 'fast' },
    { name: 'ux', agent: 'balanced' },
    { name: 'perf', agent: 'fast', mode: 'advisory' },
  ],
});
const perfChanges: ReviewResult = { verdict: 'changes', findings: [{ file: 'src/engine.ts', line: 120, severity: 'must', summary: 'N+1 calls' }] };
const accept: IntakeResult = { verdict: 'accept', type: 'fix', slug: 'fix-login', risk: 'low', flags: [] };
const approve: ReviewResult = { verdict: 'approve', findings: [] };
const changes: ReviewResult = { verdict: 'changes', findings: [{ file: 'a.ts', line: 3, severity: 'must', summary: 'bug' }] };

function job(stage: Stage, over: Partial<Job> = {}): Job {
  return { ...newJob(7), stage, intake: accept, branch: 'fix/fix-login-#7', ...over };
}

const types = (effects: Effect[]) => effects.map((e) => e.type);

interface Row {
  name: string;
  from: Job;
  event: Event;
  to: Stage;
  effects: Effect['type'][];
  check?: (j: Job, effects: Effect[]) => void;
  config?: ReturnType<typeof config>;
}

const rows: Row[] = [
  { name: 'claim: ready → intake', from: job('ready'), event: { type: 'claim' }, to: 'intake', effects: [] },
  { name: 'claim: needs-info → intake', from: job('needs-info'), event: { type: 'claim' }, to: 'intake', effects: [] },
  {
    name: 'intake accept → spec, branch from template',
    from: job('intake', { branch: undefined }),
    event: { type: 'intake', result: accept },
    to: 'spec',
    effects: [],
    check: (j) => assert.equal(j.branch, 'fix/fix-login-#7'),
  },
  {
    name: 'intake needs-info → comment the question, wait',
    from: job('intake'),
    event: { type: 'intake', result: { verdict: 'needs-info', message: 'Which browser?' } },
    to: 'needs-info',
    effects: ['comment'],
    check: (_, e) => assert.deepEqual(e[0], { type: 'comment', body: 'Which browser?' }),
  },
  {
    name: 'intake reject → comment the reason, end',
    from: job('intake'),
    event: { type: 'intake', result: { verdict: 'reject', message: 'Duplicate of #3' } },
    to: 'rejected',
    effects: ['comment'],
  },
  {
    name: 'spec, approval none → build, spec posted and kept, worktree created',
    from: job('spec'),
    event: { type: 'spec', result: { spec_markdown: '# Spec' } },
    to: 'build',
    effects: ['write-spec', 'comment', 'create-worktree'],
  },
  {
    name: 'spec, approval human → spec-review',
    config: config({ spec: { approval: 'human' } }),
    from: job('spec'),
    event: { type: 'spec', result: { spec_markdown: '# Spec' } },
    to: 'spec-review',
    effects: ['write-spec', 'comment'],
  },
  {
    name: 'spec with hold → build held, no worktree, files normalised',
    from: job('spec'),
    event: { type: 'spec', result: { spec_markdown: '# Spec', files: [' ./src/a.ts ', 'src/a.ts', 'README.md'] }, hold: true },
    to: 'build',
    effects: ['write-spec', 'comment'],
    check: (j) => {
      assert.equal(j.held, true);
      assert.equal(j.worktree, undefined);
      assert.deepEqual(j.files, ['src/a.ts', 'README.md']);
    },
  },
  {
    name: 'spec without hold stores files and creates the worktree',
    from: job('spec'),
    event: { type: 'spec', result: { spec_markdown: '# Spec', files: ['src/a.ts'] } },
    to: 'build',
    effects: ['write-spec', 'comment', 'create-worktree'],
    check: (j) => {
      assert.equal(j.held, undefined);
      assert.deepEqual(j.files, ['src/a.ts']);
    },
  },
  {
    name: 'spec with hold, approval human → spec-review, not held',
    config: config({ spec: { approval: 'human' } }),
    from: job('spec'),
    event: { type: 'spec', result: { spec_markdown: '# Spec', files: ['src/a.ts'] }, hold: true },
    to: 'spec-review',
    effects: ['write-spec', 'comment'],
    check: (j) => {
      assert.equal(j.held, undefined);
      assert.deepEqual(j.files, ['src/a.ts']);
    },
  },
  {
    name: 'spec-review approved with hold → build held, no worktree',
    from: job('spec-review', { files: ['src/a.ts'] }),
    event: { type: 'approved', hold: true },
    to: 'build',
    effects: [],
    check: (j) => assert.equal(j.held, true),
  },
  {
    name: 'release of a held build → worktree created, no longer held',
    from: job('build', { held: true, files: ['src/a.ts'] }),
    event: { type: 'release' },
    to: 'build',
    effects: ['create-worktree'],
    check: (j) => assert.equal(j.held, undefined),
  },
  { name: 'spec-review approved → build', from: job('spec-review'), event: { type: 'approved' }, to: 'build', effects: ['create-worktree'] },
  {
    name: 'build done → gate, PR text kept',
    from: job('build', { worktree: '/w' }),
    event: { type: 'build', result: { verdict: 'done', pr_title: 'T', pr_body: 'B' } },
    to: 'gate',
    effects: [],
    check: (j) => assert.deepEqual(j.prText, { pr_title: 'T', pr_body: 'B' }),
  },
  {
    name: 'build blocked → needs-human, resume returns to build',
    from: job('build', { worktree: '/w' }),
    event: { type: 'build', result: { verdict: 'blocked', message: 'need a key' } },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'build'), assert.equal(j.reason, 'need a key')),
  },
  {
    name: 'gate pass, no PR → push, create draft PR, review (routed later)',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'create-pr'],
    check: (j) => assert.equal(j.review.pending, null),
  },
  {
    name: 'gate pass with gated → job.gated set, review',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '', gated: { head: 'h1', base: 'b1' } },
    to: 'review',
    effects: ['push', 'create-pr'],
    check: (j) => assert.deepEqual(j.gated, { head: 'h1', base: 'b1' }),
  },
  {
    name: 'gate pass after an unchanged rebase with gated → job.gated set, ready-to-merge',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'rebased', from: 'abc' } }),
    event: { type: 'gate', pass: true, log: '', unchanged: true, gated: { head: 'h2', base: 'b2' } },
    to: 'ready-to-merge',
    effects: ['push'],
    check: (j) => assert.deepEqual(j.gated, { head: 'h2', base: 'b2' }),
  },
  {
    name: 'gate pass carrying commits with gated → job.gated set, build',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '', carried: [{ issue: 12, branch: 'fix/foo' }], gated: { head: 'h3', base: 'b3' } },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.gated, { head: 'h3', base: 'b3' }),
  },
  {
    name: 'gate pass with mergeHolds → job.mergeHolds set',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '', mergeHolds: ['CLAUDE.md'] },
    to: 'review',
    effects: ['push', 'create-pr'],
    check: (j) => assert.deepEqual(j.mergeHolds, ['CLAUDE.md']),
  },
  {
    name: 'a later gate pass with no held paths → job.mergeHolds is []',
    from: job('gate', { worktree: '/w', mergeHolds: ['CLAUDE.md'] }),
    event: { type: 'gate', pass: true, log: '', mergeHolds: [] },
    to: 'review',
    effects: ['push', 'create-pr'],
    check: (j) => assert.deepEqual(j.mergeHolds, []),
  },
  {
    name: 'gate fail → job.mergeHolds kept',
    from: job('gate', { worktree: '/w', mergeHolds: ['CLAUDE.md'] }),
    event: { type: 'gate', pass: false, log: 'FAIL' },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.mergeHolds, ['CLAUDE.md']),
  },
  {
    name: 'gate pass after an unchanged rebase → job.mergeHolds set, ready-to-merge',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'rebased', from: 'abc' } }),
    event: { type: 'gate', pass: true, log: '', unchanged: true, mergeHolds: ['.claude/x.md'] },
    to: 'ready-to-merge',
    effects: ['push'],
    check: (j) => assert.deepEqual(j.mergeHolds, ['.claude/x.md']),
  },
  {
    name: 'gate pass carrying commits → job.mergeHolds set, build',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '', carried: [{ issue: 12, branch: 'fix/foo' }], mergeHolds: ['AGENTS.md'] },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.mergeHolds, ['AGENTS.md']),
  },
  {
    name: 'gate fail → job.gated removed',
    from: job('gate', { worktree: '/w', gated: { head: 'old', base: 'older' } }),
    event: { type: 'gate', pass: false, log: 'FAIL' },
    to: 'build',
    effects: [],
    check: (j) => assert.equal(j.gated, undefined),
  },
  {
    name: 'gate pass with PR → push, update PR text',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
  },
  {
    name: 'gate pass resets gate_attempts and clears feedback',
    from: job('gate', { worktree: '/w', counters: { gate_attempts: 2, review_rounds: 0 }, feedback: { kind: 'gate', log: 'x' } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'create-pr'],
    check: (j) => (assert.equal(j.counters.gate_attempts, 0), assert.equal(j.feedback, undefined)),
  },
  {
    name: 'gate fail → build with the log',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: false, log: 'FAIL x' },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'gate', log: 'FAIL x' }), assert.equal(j.counters.gate_attempts, 1)),
  },
  {
    name: 'gate fail with attempts spent → needs-human',
    from: job('gate', { worktree: '/w', counters: { gate_attempts: 2, review_rounds: 0 } }),
    event: { type: 'gate', pass: false, log: 'FAIL' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.counters.gate_attempts, 3), assert.equal(j.left, 'gate')),
  },
  {
    name: "gate pass carrying another job's commits → build with carried feedback, no push or PR",
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '', carried: [{ issue: 12, branch: 'fix/foo' }] },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'carried', jobs: [{ issue: 12, branch: 'fix/foo' }] }), assert.equal(j.counters.gate_attempts, 1)),
  },
  {
    name: 'gate pass carrying commits with attempts spent → needs-human',
    from: job('gate', { worktree: '/w', counters: { gate_attempts: 2, review_rounds: 0 } }),
    event: { type: 'gate', pass: true, log: '', carried: [{ issue: 12, branch: 'fix/foo' }] },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'gate'), assert.match(j.reason!, /#12 \(fix\/foo\)/)),
  },
  {
    name: 'gate pass with no test failing without the change → build with repro feedback, no push or PR, not gated',
    from: job('gate', { worktree: '/w', gated: { head: 'h0', base: 'b0' } }),
    event: { type: 'gate', pass: true, log: '', gated: { head: 'h1', base: 'b1' }, repro: { reason: 'it passed', log: 'ok' } },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'repro', reason: 'it passed', log: 'ok' }), assert.equal(j.counters.gate_attempts, 1), assert.equal(j.gated, undefined)),
  },
  {
    name: 'gate pass with repro failing keeps the review findings being answered',
    from: job('gate', { worktree: '/w', review: { verdicts: {}, pending: null, answering: { findings: [] } } }),
    event: { type: 'gate', pass: true, log: '', repro: { reason: 'it passed', log: '' } },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.review.answering, { findings: [] }),
  },
  {
    name: 'gate pass with repro failing and attempts spent → needs-human',
    from: job('gate', { worktree: '/w', counters: { gate_attempts: 2, review_rounds: 0 } }),
    event: { type: 'gate', pass: true, log: '', repro: { reason: 'it passed', log: '' } },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'gate'), assert.equal(j.reason, 'no test fails without the change: it passed')),
  },
  {
    name: 'gate pass with surviving mutants → build with mutation feedback, no push or PR, not gated',
    from: job('gate', { worktree: '/w', gated: { head: 'h0', base: 'b0' } }),
    event: { type: 'gate', pass: true, log: '', gated: { head: 'h1', base: 'b1' }, mutation: { survived: [{ file: 'src/a.ts', line: 10, description: 'replaced < with <=' }], log: 'ok' } },
    to: 'build',
    effects: [],
    check: (j) => (
      assert.deepEqual(j.feedback, { kind: 'mutation', survived: [{ file: 'src/a.ts', line: 10, description: 'replaced < with <=' }], log: 'ok' }),
      assert.equal(j.counters.gate_attempts, 1),
      assert.equal(j.gated, undefined)
    ),
  },
  {
    name: 'gate pass with surviving mutants keeps the review findings being answered',
    from: job('gate', { worktree: '/w', review: { verdicts: {}, pending: null, answering: { findings: [] } } }),
    event: { type: 'gate', pass: true, log: '', mutation: { survived: [{ file: 'src/a.ts', line: 10, description: 'd' }], log: '' } },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.review.answering, { findings: [] }),
  },
  {
    name: 'gate pass with surviving mutants and attempts spent → needs-human naming file:line',
    from: job('gate', { worktree: '/w', counters: { gate_attempts: 2, review_rounds: 0 } }),
    event: { type: 'gate', pass: true, log: '', mutation: { survived: [{ file: 'src/a.ts', line: 10, description: 'd' }, { file: 'src/b.ts', line: 3, description: 'e' }], log: '' } },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'gate'), assert.equal(j.reason, 'mutants survived on the changed lines: src/a.ts:10, src/b.ts:3')),
  },
  {
    name: 'gate pass with a failed mutation run → needs-human left at gate, no attempt counted, not gated',
    from: job('gate', { worktree: '/w', gated: { head: 'h0', base: 'b0' } }),
    event: { type: 'gate', pass: true, log: '', gated: { head: 'h1', base: 'b1' }, mutationError: 'mutation run wrote no valid result' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'gate'), assert.equal(j.reason, 'mutation run wrote no valid result'), assert.equal(j.counters.gate_attempts, 0), assert.equal(j.gated, undefined)),
  },
  {
    name: 'gate pass with a gated head and no repro or mutation still sets gated',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '', gated: { head: 'h1', base: 'b1' } },
    to: 'review',
    effects: ['push', 'create-pr'],
    check: (j) => assert.deepEqual(j.gated, { head: 'h1', base: 'b1' }),
  },
  {
    name: 'gate pass with empty carried → review as before',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '', carried: [] },
    to: 'review',
    effects: ['push', 'create-pr'],
    check: (j) => assert.equal(j.review.pending, null),
  },
  {
    name: 'review all approve → PR ready, ready-to-merge',
    from: job('review', { worktree: '/w', review: { verdicts: {}, pending: ['code', 'ux'] } }),
    event: { type: 'review', results: { code: approve, ux: approve } },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
  },
  {
    name: 'review all approve → counted holds both reviewers',
    from: job('review', { worktree: '/w', review: { verdicts: {}, pending: ['code', 'ux'] } }),
    event: { type: 'review', results: { code: approve, ux: approve } },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.deepEqual(j.review.counted, ['code', 'ux']),
  },
  {
    name: 'review with an advisory reviewer reported failed → it is not counted',
    config: advCfg,
    from: job('review', { worktree: '/w', review: { verdicts: {}, pending: ['code', 'perf'] } }),
    event: { type: 'review', results: { code: approve }, failed: ['perf'] },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.deepEqual(j.review.counted, ['code']),
  },
  {
    name: 'gate pass into review clears counted',
    from: job('gate', { worktree: '/w', review: { verdicts: {}, pending: null, counted: ['code'] } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'create-pr'],
    check: (j) => assert.equal(j.review.counted, undefined),
  },
  {
    name: 'review any changes → build with merged findings',
    from: job('review', { worktree: '/w', review: { verdicts: {}, pending: ['code', 'ux'] } }),
    event: {
      type: 'review',
      results: { code: changes, ux: { verdict: 'approve', findings: [{ file: 'b.ts', line: 1, severity: 'should', summary: 'nit' }] } },
    },
    to: 'build',
    effects: ['pr-comment'],
    check: (j, e) => {
      assert.equal((e[0] as { reviewer?: string }).reviewer, 'ux');
      assert.equal(j.counters.review_rounds, 1);
      assert.equal(j.feedback?.kind, 'review');
      if (j.feedback?.kind !== 'review') return;
      assert.deepEqual(
        j.feedback.findings.map((f) => `${f.reviewer}:${f.severity}`),
        ['code:must', 'ux:should'],
      );
      assert.deepEqual(j.review.verdicts, { code: 'changes', ux: 'approve' });
    },
  },
  {
    name: 'blocking approve with outside findings → ready-to-merge, outside comment, kept for status only',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code'] } }),
    event: { type: 'review', results: { code: approve }, outside: { code: [{ file: 'z.ts', line: 40, severity: 'must', summary: 'far away' }] } },
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (j, e) => {
      assert.deepEqual(e[0], {
        type: 'pr-comment',
        reviewer: 'code',
        verdict: 'approve',
        findings: 1,
        body: '**werk** · review `code`: outside the diff (does not block)\n\n- [must] z.ts:40: far away',
      });
      assert.deepEqual(j.review.outside, [{ file: 'z.ts', line: 40, severity: 'must', summary: 'far away', reviewer: 'code' }]);
      assert.equal(j.review.findings, undefined);
      assert.equal(j.feedback, undefined);
    },
  },
  {
    name: 'blocking changes with outside findings → build without them, outside comment after the approve comment',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'ux'] } }),
    event: {
      type: 'review',
      results: { code: changes, ux: { verdict: 'approve', findings: [{ file: 'a.ts', line: 3, severity: 'should', summary: 'rename' }] } },
      outside: { ux: [{ file: 'z.ts', line: 40, severity: 'must', summary: 'far away' }] },
    },
    to: 'build',
    effects: ['pr-comment', 'pr-comment'],
    check: (j, e) => {
      assert.match((e[0] as { body: string }).body, /review `ux`: approve/);
      assert.match((e[1] as { body: string }).body, /review `ux`: outside the diff \(does not block\)\n\n- \[must\] z\.ts:40: far away$/);
      assert.ok(!(j.feedback as { findings: { file: string }[] }).findings.some((f) => f.file === 'z.ts'));
      assert.ok(!j.review.answering!.findings.some((f) => f.file === 'z.ts'));
      assert.ok(!j.review.findings?.some((f) => f.file === 'z.ts'));
      assert.deepEqual(j.review.outside, [{ file: 'z.ts', line: 40, severity: 'must', summary: 'far away', reviewer: 'ux' }]);
    },
  },
  {
    name: 'blocking approve with a finding → ready-to-merge, comment before pr-ready',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'ux'] } }),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [{ file: 'a.ts', line: 3, severity: 'should', summary: 'rename' }] }, ux: approve } },
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (_j, e) => {
      assert.deepEqual(e[0], {
        type: 'pr-comment',
        reviewer: 'code',
        verdict: 'approve',
        findings: 1,
        body: '**werk** · review `code`: approve\n\n- [should] a.ts:3: rename',
      });
    },
  },
  {
    name: 'blocking approve with findings plus advisory findings → both comments in reviewer order, then pr-ready',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'perf'] } }),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [{ file: 'a.ts', line: 3, severity: 'should', summary: 'rename' }] }, perf: perfChanges } },
    config: advCfg,
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-comment', 'pr-ready'],
    check: (_j, e) => assert.deepEqual(e.slice(0, 2).map((x) => (x as { reviewer?: string }).reviewer), ['code', 'perf']),
  },
  {
    name: 'advisory changes with the blocking reviewer approving → ready-to-merge, comment before pr-ready',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'perf'] } }),
    event: { type: 'review', results: { code: approve, perf: perfChanges } },
    config: advCfg,
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (j, e) => {
      assert.equal(j.counters.review_rounds, 0);
      assert.deepEqual(j.review.verdicts, { code: 'approve' });
      assert.equal(j.feedback, undefined);
      assert.deepEqual(e[0], {
        type: 'pr-comment',
        reviewer: 'perf',
        verdict: 'changes',
        findings: 1,
        body: '**werk** · advisory review `perf`: changes (does not block)\n\n- [must] src/engine.ts:120: N+1 calls',
      });
    },
  },
  {
    name: 'blocking changes with advisory changes → build, feedback holds only the blocking findings',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'perf'] } }),
    event: { type: 'review', results: { code: changes, perf: perfChanges } },
    config: advCfg,
    to: 'build',
    effects: ['pr-comment'],
    check: (j) => {
      assert.equal(j.counters.review_rounds, 1);
      if (j.feedback?.kind !== 'review') return assert.fail('review feedback');
      assert.deepEqual(j.feedback.findings.map((f) => f.reviewer), ['code']);
      assert.deepEqual(j.review.verdicts, { code: 'changes' });
    },
  },
  {
    name: 'after a fix, an advisory reviewer is not rerun, whatever its remembered verdict',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: { code: 'changes', perf: 'changes' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    config: advCfg,
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code']),
  },
  {
    name: 'advisory reported failed with the blocking reviewer approving → ready-to-merge, no comment',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'perf'], failed: ['perf'] } }),
    event: { type: 'review', results: { code: approve }, failed: ['perf'] },
    config: advCfg,
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.equal(j.review.failed, undefined),
  },
  {
    name: 'advisory approve without findings → no comment',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'perf'] } }),
    event: { type: 'review', results: { code: approve, perf: approve } },
    config: advCfg,
    to: 'ready-to-merge',
    effects: ['pr-ready'],
  },
  {
    name: 'review changes with rounds spent → needs-human',
    from: job('review', { worktree: '/w', counters: { gate_attempts: 0, review_rounds: 1 }, review: { verdicts: {}, pending: ['code'] } }),
    event: { type: 'review', results: { code: changes }, head: 'abc' },
    to: 'needs-human',
    effects: [],
    check: (j) => {
      const findings = [{ ...changes.findings[0], reviewer: 'code' }];
      assert.equal(j.left, 'build');
      assert.equal(j.review.pending, null);
      assert.deepEqual(j.review.answering, { findings, head: 'abc' });
      assert.deepEqual(j.feedback, { kind: 'review', findings });
      assert.equal(j.counters.review_rounds, 2);
      assert.equal(j.reason, 'reviewers still ask for changes after 2 rounds');
    },
  },
  {
    name: 'review limit → needs-human → resume → build with the round findings, worktree kept',
    from: transition(
      job('review', { worktree: '/w', counters: { gate_attempts: 0, review_rounds: 1 }, review: { verdicts: {}, pending: ['code'] } }),
      { type: 'review', results: { code: changes }, head: 'abc' },
      cfg,
    ).job,
    event: { type: 'resume' },
    to: 'build',
    effects: [],
    check: (j) => {
      const findings = [{ ...changes.findings[0], reviewer: 'code' }];
      assert.deepEqual(j.counters, { gate_attempts: 0, review_rounds: 0 });
      assert.equal(j.left, undefined);
      assert.deepEqual(j.feedback, { kind: 'review', findings });
      assert.deepEqual(j.review.answering, { findings, head: 'abc' });
    },
  },
  {
    name: 'resume with an answer after the review limit → build, feedback answer over the round findings',
    from: transition(
      job('review', { worktree: '/w', counters: { gate_attempts: 0, review_rounds: 1 }, review: { verdicts: {}, pending: ['code'] } }),
      { type: 'review', results: { code: changes }, head: 'abc' },
      cfg,
    ).job,
    event: { type: 'resume', answer: 'use the helper' },
    to: 'build',
    effects: [],
    check: (j) =>
      assert.deepEqual(j.feedback, {
        kind: 'answer',
        question: 'reviewers still ask for changes after 2 rounds',
        answer: 'use the helper',
        prior: { kind: 'review', findings: [{ ...changes.findings[0], reviewer: 'code' }] },
      }),
  },
  {
    name: 'after a fix, review reruns only reviewers whose last verdict was changes',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: { code: 'changes', ux: 'approve', security: 'changes' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code', 'security']),
  },
  {
    name: 'after a fix, an approving reviewer whose findings the build touched reruns too',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'review', findings: [] }, review: { verdicts: { code: 'changes', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '', addressedReviewers: ['ux'] },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code', 'ux']),
  },
  {
    name: 'after a fix, an approving reviewer is not rerun without addressed findings',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'review', findings: [] }, review: { verdicts: { code: 'changes', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '', addressedReviewers: ['code'] },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code']),
  },
  {
    name: 'after a fix, a reviewer without addressed set keeps the changes-only rerun',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'review', findings: [] }, review: { verdicts: { code: 'changes', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code']),
  },
  {
    name: 'after a fix, an advisory reviewer is never added',
    config: advCfg,
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'review', findings: [] }, review: { verdicts: { code: 'changes', perf: 'changes' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '', addressedReviewers: ['perf'] },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code']),
  },
  {
    name: 'after a should-fix return, addressed reviewers do not stop routing afresh',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'review', findings: [] }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '', addressedReviewers: ['ux'] },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, null),
  },
  {
    name: 'ready-to-merge merged → remove worktree, done',
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 1, url: 'u' } }),
    event: { type: 'merged' },
    to: 'done',
    effects: ['remove-worktree', 'update-checkout'],
    check: (j, e) => (assert.equal(j.worktree, undefined), assert.deepEqual(e[0], { type: 'remove-worktree', path: '/w', branch: 'fix/fix-login-#7' })),
  },
  {
    name: 'ready-to-merge merged without a worktree → update the checkout, done',
    from: job('ready-to-merge', { pr: { number: 1, url: 'u' } }),
    event: { type: 'merged' },
    to: 'done',
    effects: ['update-checkout'],
  },
  {
    name: 'ready-to-merge conflict → build with conflict feedback, keeps worktree',
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null } }),
    event: { type: 'conflict' },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'conflict' }), assert.deepEqual(j.counters, { gate_attempts: 0, review_rounds: 0 })),
  },
  {
    name: 'gate pass after a conflict fix → every reviewer with a verdict checks the resolution',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'conflict' }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => (assert.deepEqual(j.review.pending, ['code', 'ux']), assert.equal(j.feedback, undefined)),
  },
  ...(['conflict', 'behind'] as const).map(
    (kind): Row => ({
      name: `gate pass after an answer whose prior is ${kind} → every blocking reviewer with a verdict checks it`,
      from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'answer', question: 'q', answer: 'a', prior: { kind } }, review: { verdicts: { code: 'changes', ux: 'approve' }, pending: null } }),
      event: { type: 'gate', pass: true, log: '' },
      to: 'review',
      effects: ['push', 'update-pr'],
      check: (j) => (assert.deepEqual(j.review.pending, ['code', 'ux']), assert.equal(j.feedback, undefined)),
    }),
  ),
  {
    name: 'gate pass after an answer whose prior is review → only the reviewers that asked for changes',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'answer', question: 'q', answer: 'a', prior: { kind: 'review', findings: [] } }, review: { verdicts: { code: 'changes', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => (assert.deepEqual(j.review.pending, ['code']), assert.equal(j.feedback, undefined)),
  },
  {
    name: 'gate pass after a conflict fix with only code approved → the code reviewer checks it',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'conflict' }, review: { verdicts: { code: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code']),
  },
  {
    name: 'gate pass after a conflict fix with no verdicts → falls back to the code reviewer',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'conflict' }, review: { verdicts: {}, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code']),
  },
  {
    name: 'gate pass after a conflict fix does not add an advisory reviewer with a stored verdict',
    config: advCfg,
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'conflict' }, review: { verdicts: { code: 'approve', perf: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code']),
  },
  {
    name: 'ready-to-merge behind → build with behind feedback, keeps worktree',
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null } }),
    event: { type: 'behind' },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'behind' }), assert.deepEqual(j.counters, { gate_attempts: 0, review_rounds: 0 }), assert.equal(j.worktree, '/w')),
  },
  {
    name: 'gate pass after a behind return → every reviewer with a verdict checks it',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'behind' }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => (assert.deepEqual(j.review.pending, ['code', 'ux']), assert.equal(j.feedback, undefined)),
  },
  {
    name: 'ready-to-merge behind with a clean rebase → gate with rebased feedback, no effects',
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null } }),
    event: { type: 'behind', rebased: { from: 'abc123' } },
    to: 'gate',
    effects: [],
    check: (j) => (
      assert.deepEqual(j.feedback, { kind: 'rebased', from: 'abc123' }),
      assert.equal(j.worktree, '/w'),
      assert.deepEqual(j.review.verdicts, { code: 'approve', ux: 'approve' })
    ),
  },
  {
    name: 'gate pass after an automatic rebase, patch unchanged → ready-to-merge, push only',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, counters: { gate_attempts: 1, review_rounds: 0 }, feedback: { kind: 'rebased', from: 'abc123' }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '', unchanged: true },
    to: 'ready-to-merge',
    effects: ['push'],
    check: (j) => (
      assert.equal(j.feedback, undefined),
      assert.equal(j.counters.gate_attempts, 0),
      assert.deepEqual(j.review.verdicts, { code: 'approve', ux: 'approve' }),
      assert.equal(j.review.pending, null)
    ),
  },
  {
    name: 'gate pass after an automatic rebase, patch changed → every reviewer with a verdict checks it',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'rebased', from: 'abc123' }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '', unchanged: false },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => (assert.deepEqual(j.review.pending, ['code', 'ux']), assert.equal(j.feedback, undefined), assert.equal(j.review.rebased, true)),
  },
  {
    name: 'gate pass after an automatic rebase, patch changed → reruns every reviewer with a verdict',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'rebased', from: 'abc123' }, review: { verdicts: { code: 'approve', ux: 'changes' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '', unchanged: false },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.deepEqual(j.review.pending, ['code', 'ux']),
  },
  {
    name: 'plain gate pass leaves review.rebased unset, even when the job had it',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'review', findings: [] }, review: { verdicts: { code: 'changes' }, pending: null, rebased: true } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.equal(j.review.rebased, undefined),
  },
  {
    name: 'gate pass after a conflict fix leaves review.rebased unset',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'conflict' }, review: { verdicts: { code: 'approve' }, pending: null, rebased: true } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.equal(j.review.rebased, undefined),
  },
  {
    name: 'gate pass after a behind return leaves review.rebased unset',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'behind' }, review: { verdicts: { code: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'update-pr'],
    check: (j) => assert.equal(j.review.rebased, undefined),
  },
  {
    name: 'review all approve clears review.rebased',
    from: job('review', { worktree: '/w', review: { verdicts: { code: 'approve' }, pending: ['code'], rebased: true } }),
    event: { type: 'review', results: { code: approve } },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.equal(j.review.rebased, undefined),
  },
  {
    name: 'review changes clears review.rebased',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: { code: 'approve' }, pending: ['code'], rebased: true } }),
    event: { type: 'review', results: { code: changes } },
    to: 'build',
    effects: [],
    check: (j) => assert.equal(j.review.rebased, undefined),
  },
  {
    name: 'gate fail after an automatic rebase → build with the gate log',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'rebased', from: 'abc123' } }),
    event: { type: 'gate', pass: false, log: 'FAIL x' },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'gate', log: 'FAIL x' }), assert.equal(j.counters.gate_attempts, 1)),
  },
  {
    name: 'gate fail after an automatic rebase with attempts spent → needs-human',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, counters: { gate_attempts: 2, review_rounds: 0 }, feedback: { kind: 'rebased', from: 'abc123' } }),
    event: { type: 'gate', pass: false, log: 'FAIL x' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.counters.gate_attempts, 3), assert.equal(j.left, 'gate')),
  },
  {
    name: 'gate pass after an automatic rebase carrying other jobs → build with carried feedback',
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'rebased', from: 'abc123' } }),
    event: { type: 'gate', pass: true, log: '', unchanged: true, carried: [{ issue: 12, branch: 'fix/foo' }] },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'carried', jobs: [{ issue: 12, branch: 'fix/foo' }] }), assert.equal(j.counters.gate_attempts, 1)),
  },
  {
    name: 'ready-to-merge PR closed unmerged → needs-human, resume returns to ready-to-merge',
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 4, url: 'u' } }),
    event: { type: 'closed' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'ready-to-merge'), assert.match(j.reason!, /PR #4 was closed without merging/), assert.equal(j.worktree, '/w')),
  },
  {
    name: 'needs-human (left ready-to-merge, PR) merged → done',
    from: job('needs-human', { worktree: '/w', pr: { number: 4, url: 'u' }, left: 'ready-to-merge', reason: 'PR #4 cannot auto-merge: checks failed: ci' }),
    event: { type: 'merged' },
    to: 'done',
    effects: ['remove-worktree', 'update-checkout'],
    check: (j) => (assert.equal(j.left, undefined), assert.equal(j.reason, undefined), assert.equal(j.worktree, undefined)),
  },
  {
    name: 'needs-human (left build, PR) merged → done',
    from: job('needs-human', { worktree: '/w', pr: { number: 4, url: 'u' }, left: 'build', reason: 'PR #4 cannot auto-merge: checks failed: ci' }),
    event: { type: 'merged' },
    to: 'done',
    effects: ['remove-worktree', 'update-checkout'],
    check: (j) => (assert.equal(j.left, undefined), assert.equal(j.reason, undefined), assert.equal(j.worktree, undefined)),
  },
  {
    name: 'needs-human (left build, PR) closed unmerged → needs-human, left kept',
    from: job('needs-human', { worktree: '/w', pr: { number: 4, url: 'u' }, left: 'build', reason: 'reviewers still ask for changes after 3 rounds' }),
    event: { type: 'closed' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'build'), assert.match(j.reason!, /PR #4 was closed without merging/), assert.equal(j.worktree, '/w')),
  },
  {
    name: 'needs-human (left ready-to-merge, PR) closed unmerged → needs-human, left kept',
    from: job('needs-human', { worktree: '/w', pr: { number: 4, url: 'u' }, left: 'ready-to-merge', reason: 'PR #4 cannot auto-merge: checks failed: ci' }),
    event: { type: 'closed' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'ready-to-merge'), assert.match(j.reason!, /PR #4 was closed without merging/), assert.equal(j.worktree, '/w')),
  },
  {
    name: 'ready-to-merge auto-merge → merge, remove worktree, done',
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 4, url: 'u' } }),
    event: { type: 'auto-merge' },
    to: 'done',
    effects: ['merge', 'remove-worktree', 'update-checkout'],
  },
  {
    name: 'ready-to-merge checks failed → needs-human with the checks named',
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 4, url: 'u' } }),
    event: { type: 'checks-failed', detail: 'checks failed: lint' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'ready-to-merge'), assert.match(j.reason!, /lint/)),
  },
  {
    name: 'issue-closed (not completed) from needs-info → rejected, no effects',
    from: job('needs-info', { reason: 'Which page?' }),
    event: { type: 'issue-closed', completed: false },
    to: 'rejected',
    effects: [],
    check: (j) => assert.equal(j.reason, 'issue #7 was closed without being completed'),
  },
  {
    name: 'issue-closed (completed) from needs-info → done',
    from: job('needs-info'),
    event: { type: 'issue-closed', completed: true },
    to: 'done',
    effects: [],
    check: (j) => assert.equal(j.reason, 'issue #7 was closed as completed'),
  },
  { name: 'issue-closed from spec-review → rejected', from: job('spec-review'), event: { type: 'issue-closed', completed: false }, to: 'rejected', effects: [] },
  {
    name: 'issue-closed from needs-human without a PR → rejected, the worktree stays',
    from: job('needs-human', { left: 'build', worktree: '/w' }),
    event: { type: 'issue-closed', completed: false },
    to: 'rejected',
    effects: [],
    check: (j) => (assert.equal(j.left, undefined), assert.equal(j.worktree, '/w')),
  },
  {
    name: 'resume → the stage it left, counters reset',
    from: job('needs-human', { left: 'gate', worktree: '/w', counters: { gate_attempts: 3, review_rounds: 1 } }),
    event: { type: 'resume' },
    to: 'gate',
    effects: [],
    check: (j) => (assert.deepEqual(j.counters, { gate_attempts: 0, review_rounds: 0 }), assert.equal(j.left, undefined)),
  },
  {
    name: 'resume into build keeps the worktree',
    from: job('needs-human', { left: 'build', worktree: '/w' }),
    event: { type: 'resume' },
    to: 'build',
    effects: [],
    check: (j) => assert.equal(j.feedback, undefined),
  },
  {
    name: 'resume without an answer keeps the feedback of the return the builder stopped on',
    from: job('needs-human', { left: 'build', worktree: '/w', reason: 'which one?', feedback: { kind: 'gate', log: 'boom' } }),
    event: { type: 'resume' },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'gate', log: 'boom' }), assert.equal(j.reason, undefined)),
  },
  {
    name: 'resume with an answer into build → feedback answer, with the question the job stopped with',
    from: job('needs-human', { left: 'build', worktree: '/w', reason: 'Postgres or SQLite?', feedback: { kind: 'gate', log: 'boom' } }),
    event: { type: 'resume', answer: 'SQLite' },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'answer', question: 'Postgres or SQLite?', answer: 'SQLite', prior: { kind: 'gate', log: 'boom' } }), assert.equal(j.reason, undefined), assert.equal(j.left, undefined)),
  },
  {
    name: 'resume with an answer from review feedback keeps the findings verbatim in prior',
    from: job('needs-human', { left: 'build', worktree: '/w', reason: 'which?', feedback: { kind: 'review', findings: [{ file: 'a.ts', line: 1, severity: 'must', summary: 'fix it', reviewer: 'code' }], should: true } }),
    event: { type: 'resume', answer: 'A' },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.feedback, { kind: 'answer', question: 'which?', answer: 'A', prior: { kind: 'review', findings: [{ file: 'a.ts', line: 1, severity: 'must', summary: 'fix it', reviewer: 'code' }], should: true } }),
  },
  {
    name: 'resume with an answer from conflict feedback keeps the conflict in prior',
    from: job('needs-human', { left: 'build', worktree: '/w', reason: 'which?', feedback: { kind: 'conflict' } }),
    event: { type: 'resume', answer: 'A' },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.feedback, { kind: 'answer', question: 'which?', answer: 'A', prior: { kind: 'conflict' } }),
  },
  {
    name: 'resume with an answer from no feedback sets no prior key',
    from: job('needs-human', { left: 'build', worktree: '/w', reason: 'which?' }),
    event: { type: 'resume', answer: 'A' },
    to: 'build',
    effects: [],
    check: (j) => (assert.deepEqual(j.feedback, { kind: 'answer', question: 'which?', answer: 'A' }), assert.equal('prior' in (j.feedback as object), false)),
  },
  {
    name: 'resume with a second answer replaces the question and answer and keeps the earlier prior, not nested',
    from: job('needs-human', { left: 'build', worktree: '/w', reason: 'and now?', feedback: { kind: 'answer', question: 'which?', answer: 'A', prior: { kind: 'gate', log: 'boom' } } }),
    event: { type: 'resume', answer: 'B' },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.feedback, { kind: 'answer', question: 'and now?', answer: 'B', prior: { kind: 'gate', log: 'boom' } }),
  },
  {
    name: 'resume with an answer to a stage other than build sets no answer feedback',
    from: job('needs-human', { left: 'gate', worktree: '/w', reason: 'gate failed 3 times' }),
    event: { type: 'resume', answer: 'x' },
    to: 'gate',
    effects: [],
    check: (j) => assert.equal(j.feedback, undefined),
  },
  ...(['intake', 'spec', 'build'] as const).map(
    (stage): Row => ({
      name: `stopped in ${stage} → needs-human, left ${stage}, the reason kept`,
      from: job(stage, { worktree: '/w' }),
      event: { type: 'stopped', reason: 'build stalled: no event' },
      to: 'needs-human',
      effects: [],
      check: (j) => (assert.equal(j.left, stage), assert.equal(j.reason, 'build stalled: no event')),
    }),
  ),
  {
    name: 'stopped in review → needs-human, left review, the round\'s pending reviewers kept',
    from: job('review', { worktree: '/w', review: { verdicts: {}, pending: ['code', 'ux'] } }),
    event: { type: 'stopped', reason: 'review (ux) looped' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'review'), assert.equal(j.reason, 'review (ux) looped'), assert.deepEqual(j.review.pending, ['code', 'ux'])),
  },
];

// merge.via = "local": no PR, so nothing is pushed, opened, updated, readied or commented on.
const localShould = { file: 'a.ts', line: 3, severity: 'should' as const, summary: 'rename' };
const localCfg = config({ merge: { via: 'local' } });
const localFileCfg = config({ merge: { via: 'local' }, review: { should: 'file' } });
rows.push(
  {
    name: 'local: gate pass → review, no push or PR effects',
    config: localCfg,
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '', gated: { head: 'h', base: 'b' }, mergeHolds: [] },
    to: 'review',
    effects: [],
    check: (j) => (assert.equal(j.pr, undefined), assert.deepEqual(j.gated, { head: 'h', base: 'b' })),
  },
  {
    name: 'local: gate pass after an unchanged rebase → ready-to-merge, no push',
    config: localCfg,
    from: job('gate', { worktree: '/w', feedback: { kind: 'rebased', from: 'abc123' }, review: { verdicts: { code: 'approve' }, pending: null } }),
    event: { type: 'gate', pass: true, log: '', unchanged: true },
    to: 'ready-to-merge',
    effects: [],
  },
  {
    name: 'local: review all approve → ready-to-merge without pr-ready or pr-comment',
    config: localCfg,
    from: job('review', { worktree: '/w', review: { verdicts: {}, pending: ['code', 'ux'] } }),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [localShould] }, ux: approve } },
    to: 'ready-to-merge',
    effects: [],
    check: (j) => (assert.equal(j.pr, undefined), assert.deepEqual(j.review.posted?.code, [localShould]), assert.deepEqual(j.review.findings, [{ reviewer: 'code', ...localShould }])),
  },
  {
    name: 'local: review approve with should = "file" → file-issue, no PR text',
    config: localFileCfg,
    from: job('review', { worktree: '/w', review: { verdicts: {}, pending: ['code'] } }),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [localShould] } } },
    to: 'ready-to-merge',
    effects: ['file-issue'],
    check: (_j, e) => assert.doesNotMatch((e[0] as Extract<Effect, { type: 'file-issue' }>).body, /PR #/),
  },
  {
    name: 'local: auto-merge → land, remove worktree, update checkout, done',
    config: localCfg,
    from: job('ready-to-merge', { worktree: '/w' }),
    event: { type: 'auto-merge' },
    to: 'done',
    effects: ['land', 'remove-worktree', 'update-checkout'],
  },
  {
    name: 'local: auto-merge landed → remove worktree, update checkout, done (no land)',
    config: localCfg,
    from: job('ready-to-merge', { worktree: '/w' }),
    event: { type: 'auto-merge', landed: true },
    to: 'done',
    effects: ['remove-worktree', 'update-checkout'],
  },
  {
    name: 'pr: auto-merge keeps merge',
    config: config({ merge: { via: 'pr' } }),
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 4, url: 'u' } }),
    event: { type: 'auto-merge' },
    to: 'done',
    effects: ['merge', 'remove-worktree', 'update-checkout'],
  },
  {
    name: 'pr: gate pass keeps push and create-pr',
    from: job('gate', { worktree: '/w' }),
    event: { type: 'gate', pass: true, log: '' },
    to: 'review',
    effects: ['push', 'create-pr'],
  },
  {
    name: 'local: diverged base → needs-human with the reason, resumable into ready-to-merge',
    config: localCfg,
    from: job('ready-to-merge', { worktree: '/w' }),
    event: { type: 'diverged', branch: 'main' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'ready-to-merge'), assert.equal(j.reason, 'main has commits not on origin/main; push or reset it, then werk resume 7')),
  },
);

const readyGated = () => job('ready-to-merge', { worktree: '/w', gated: { head: 'h1', base: 'b1' } });
const neverCfg = config({ merge: { via: 'local', auto: 'never' } });
rows.push(
  {
    name: 'local: approve in ready-to-merge → stays, approval = { by, head: gated.head }',
    config: neverCfg,
    from: readyGated(),
    event: { type: 'approve', by: 'alice' },
    to: 'ready-to-merge',
    effects: [],
    check: (j) => assert.deepEqual(j.approval, { by: 'alice', head: 'h1' }),
  },
  {
    name: 'local: a new approval replaces the earlier one',
    config: neverCfg,
    from: job('ready-to-merge', { worktree: '/w', gated: { head: 'h2', base: 'b1' }, approval: { by: 'bob', head: 'h1' } }),
    event: { type: 'approve', by: 'alice' },
    to: 'ready-to-merge',
    effects: [],
    check: (j) => assert.deepEqual(j.approval, { by: 'alice', head: 'h2' }),
  },
  {
    name: 'local: reject → needs-human with the reason, approval deleted',
    config: neverCfg,
    from: job('ready-to-merge', { worktree: '/w', gated: { head: 'h1', base: 'b1' }, approval: { by: 'bob', head: 'h1' } }),
    event: { type: 'reject', by: 'alice', reason: 'too risky' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'ready-to-merge'), assert.equal(j.reason, 'rejected by alice: too risky'), assert.equal(j.approval, undefined)),
  },
  {
    name: 'local: reject without a reason',
    config: neverCfg,
    from: readyGated(),
    event: { type: 'reject', by: 'alice' },
    to: 'needs-human',
    effects: [],
    check: (j) => (assert.equal(j.left, 'ready-to-merge'), assert.equal(j.reason, 'rejected by alice')),
  },
  {
    name: 'local: resume after a reject → ready-to-merge',
    config: neverCfg,
    from: job('needs-human', { worktree: '/w', left: 'ready-to-merge', reason: 'rejected by alice' }),
    event: { type: 'resume' },
    to: 'ready-to-merge',
    effects: [],
  },
);

describe('approve and reject', () => {
  it('auto-merge landed without merge.via = "local" throws', () => {
    assert.throws(() => transition(job('ready-to-merge', { worktree: '/w', pr: { number: 4, url: 'u' } }), { type: 'auto-merge', landed: true }, config({ merge: { via: 'pr' } })), TransitionError);
  });

  it('approve without a gated commit throws', () => {
    assert.throws(() => transition(job('ready-to-merge', { worktree: '/w' }), { type: 'approve', by: 'alice' }, neverCfg), TransitionError);
  });
  it('both throw in PR mode', () => {
    const pr = config({ merge: { via: 'pr', auto: 'never' } });
    assert.throws(() => transition(readyGated(), { type: 'approve', by: 'alice' }, pr), TransitionError);
    assert.throws(() => transition(readyGated(), { type: 'reject', by: 'alice' }, pr), TransitionError);
  });
  it('are refused outside ready-to-merge', () => {
    for (const stage of ['build', 'gate', 'review', 'needs-human', 'done'] as const) {
      assert.throws(() => transition(job(stage, { gated: { head: 'h1', base: 'b1' } }), { type: 'approve', by: 'alice' }, neverCfg), TransitionError, stage);
      assert.throws(() => transition(job(stage), { type: 'reject', by: 'alice' }, neverCfg), TransitionError, stage);
    }
  });
});

const shouldFinding = { file: 'a.ts', line: 3, severity: 'should' as const, summary: 'rename' };
const keptCode = { reviewer: 'code', ...shouldFinding };
const inReview = (over: Partial<Job['review']> = {}) =>
  job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'ux'], ...over } });

const postedRow = { ...shouldFinding, line: 5, summary: 'rename\nsecond line' };
const newFinding = { file: 'b.ts', line: 9, severity: 'should' as const, summary: 'extract' };
const reposted = (over: Partial<typeof shouldFinding>, posted = [postedRow]): Row => ({
  name: `blocking approve with ${JSON.stringify(over)} against a posted finding → posted again`,
  from: inReview({ pending: ['code'], posted: { code: posted } }),
  event: { type: 'review', results: { code: { verdict: 'approve', findings: [{ ...shouldFinding, ...over }] } } },
  to: 'ready-to-merge',
  effects: ['pr-comment', 'pr-ready'],
  check: (j) => assert.equal(j.review.posted!.code!.length, 2),
});

rows.push(
  {
    name: 'blocking approve repeating a posted finding → no comment, posted unchanged, finding kept for status',
    from: inReview({ pending: ['code'], posted: { code: [postedRow] } }),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [shouldFinding] } } },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => {
      assert.deepEqual(j.review.posted, { code: [postedRow] });
      assert.deepEqual(j.review.findings, [keptCode]);
    },
  },
  {
    name: 'blocking approve with a posted and a new finding → comment lists only the new one, both posted',
    from: inReview({ pending: ['code'], posted: { code: [postedRow] } }),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [shouldFinding, newFinding] } } },
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (j, e) => {
      assert.deepEqual(e[0], { type: 'pr-comment', reviewer: 'code', verdict: 'approve', findings: 1, body: '**werk** · review `code`: approve\n\n- [should] b.ts:9: extract' });
      assert.deepEqual(j.review.posted, { code: [postedRow, newFinding] });
    },
  },
  {
    name: 'blocking approve with findings and nothing posted → comment, findings recorded as posted',
    from: inReview({ pending: ['code'] }),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [shouldFinding] } } },
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (j) => assert.deepEqual(j.review.posted, { code: [shouldFinding] }),
  },
  {
    name: 'advisory reviewer repeating a posted finding → no comment',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'perf'], posted: { perf: [postedRow] } } }),
    event: { type: 'review', results: { code: approve, perf: { verdict: 'approve', findings: [shouldFinding] } } },
    config: advCfg,
    to: 'ready-to-merge',
    effects: ['pr-ready'],
  },
  {
    name: 'outside finding repeating a posted one → no outside comment',
    from: inReview({ pending: ['code'], posted: { code: [postedRow] } }),
    event: { type: 'review', results: { code: approve }, outside: { code: [shouldFinding] } },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.deepEqual(j.review.outside, [{ reviewer: 'code', ...shouldFinding }]),
  },
  {
    name: 'a round without outside findings clears its reviewer\'s kept ones and keeps the others\'; none left removes the field',
    from: inReview({ pending: ['code'], outside: [{ reviewer: 'code', ...shouldFinding }, { reviewer: 'ux', ...newFinding }] }),
    event: { type: 'review', results: { code: approve } },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.deepEqual(j.review.outside, [{ reviewer: 'ux', ...newFinding }]),
  },
  {
    name: 'the last reviewer with kept outside findings reporting none removes the field',
    from: inReview({ pending: ['ux'], outside: [{ reviewer: 'ux', ...newFinding }] }),
    event: { type: 'review', results: { ux: approve } },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.equal(j.review.outside, undefined),
  },
  {
    name: 'a finding posted by another reviewer does not match',
    from: inReview({ pending: ['code'], posted: { ux: [postedRow] } }),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [shouldFinding] } } },
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
  },
  reposted({ line: 9 }),
  reposted({ file: 'other.ts' }),
  reposted({ summary: 'different' }),
);

rows.push(
  {
    name: 'blocking approve with a should finding, other approves clean → ready-to-merge, finding kept on the job',
    from: inReview(),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [shouldFinding] }, ux: approve } },
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (j) => assert.deepEqual(j.review.findings, [keptCode]),
  },
  {
    name: 'blocking approve with a should finding, other asks for changes → build, finding kept, must finding only in feedback',
    from: inReview(),
    event: { type: 'review', results: { code: { verdict: 'approve', findings: [shouldFinding] }, ux: { verdict: 'changes', findings: [{ file: 'b.ts', line: 1, severity: 'must', summary: 'bug' }] } } },
    to: 'build',
    effects: ['pr-comment'],
    check: (j) => {
      assert.deepEqual(j.review.findings, [keptCode]);
      const fb = j.feedback as Extract<NonNullable<Job['feedback']>, { kind: 'review' }>;
      assert.ok(fb.findings.some((f) => f.reviewer === 'ux' && f.severity === 'must'));
      assert.ok(!j.review.findings!.some((f) => f.reviewer === 'ux'));
    },
  },
  {
    name: 'kept finding of a reviewer approving clean in a later round → gone',
    from: inReview({ pending: ['code'], findings: [keptCode] }),
    event: { type: 'review', results: { code: approve } },
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.equal(j.review.findings, undefined),
  },
  {
    name: 'kept finding of a reviewer returning changes in a later round → gone',
    from: inReview({ pending: ['code'], findings: [keptCode] }),
    event: { type: 'review', results: { code: changes } },
    to: 'build',
    effects: [],
    check: (j) => assert.equal(j.review.findings, undefined),
  },
  {
    name: 'advisory approve with findings → nothing kept',
    from: job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'perf'] } }),
    event: { type: 'review', results: { code: approve, perf: { verdict: 'approve', findings: [shouldFinding] } } },
    config: advCfg,
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (j) => assert.equal(j.review.findings, undefined),
  },
  {
    name: 'ready-to-merge → done on merged keeps the findings',
    from: job('ready-to-merge', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: null, findings: [keptCode] } }),
    event: { type: 'merged' },
    to: 'done',
    effects: ['remove-worktree', 'update-checkout'],
    check: (j) => assert.deepEqual(j.review.findings, [keptCode]),
  },
);

const otherKept = { reviewer: 'ux', file: 'b.ts', line: 40, severity: 'should' as const, summary: 'extract' };
const gatingKept = (over: Partial<Job> = {}, findings = [keptCode, otherKept]) =>
  job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: { code: 'approve', ux: 'approve' }, pending: null, findings }, ...over });
const droppedRow = (name: string, event: Row['event'], expected: Job['review']['findings'], from = gatingKept()): Row => ({
  name,
  from,
  event,
  to: 'review',
  effects: ['push', 'update-pr'],
  check: (j) => assert.deepEqual(j.review.findings, expected),
});
const gatePass = (addressed?: (typeof keptCode)[]): Row['event'] => ({ type: 'gate', pass: true, log: '', ...(addressed ? { addressed } : {}) });

rows.push(
  droppedRow('gate pass with an addressed kept finding drops only that one', gatePass([keptCode]), [otherKept]),
  droppedRow('gate pass with every kept finding addressed leaves none', gatePass([keptCode, otherKept]), undefined),
  droppedRow('gate pass without addressed keeps the findings', gatePass(), [keptCode, otherKept]),
  ...(['reviewer', 'file', 'line', 'summary', 'severity'] as const).map((key) =>
    droppedRow(`gate pass whose addressed finding differs in ${key} keeps the kept finding`, gatePass([{ ...keptCode, [key]: key === 'line' ? 4 : key === 'severity' ? 'must' : 'x' }]), [keptCode, otherKept]),
  ),
  {
    name: 'a failing gate keeps the kept findings even with addressed set',
    from: gatingKept(),
    event: { type: 'gate', pass: false, log: 'x', addressed: [keptCode] },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.review.findings, [keptCode, otherKept]),
  },
  {
    name: 'the unchanged-rebase gate pass keeps the kept findings even with addressed set',
    from: gatingKept({ feedback: { kind: 'rebased', from: 'abc123' } }),
    event: { type: 'gate', pass: true, log: '', unchanged: true, addressed: [keptCode] },
    to: 'ready-to-merge',
    effects: ['push'],
    check: (j) => assert.deepEqual(j.review.findings, [keptCode, otherKept]),
  },
);

const withShould = (should: 'comment' | 'fix' | 'file', limit = 2) => config({ review: { should }, limits: { gate_attempts: 3, review_rounds: limit, stop_on_repeated_must: false } });
const fixCfg = withShould('fix');
const fileCfg = withShould('file');
const approveWith = (...findings: (typeof shouldFinding)[]): ReviewResult => ({ verdict: 'approve', findings });
const codeApproves = (...findings: (typeof shouldFinding)[]): Event => ({ type: 'review', results: { code: approveWith(...findings) } });
const keptUx = { reviewer: 'ux', ...shouldFinding };
const longLine = 'x'.repeat(150);
const followUpBody = (loc: string, summary: string) => `Follow-up to #7 (PR #1): the \`code\` reviewer approved with this \`should\` finding, which the change went ahead without.\n\n${loc}${summary}`;

rows.push(
  {
    name: 'review.should comment: blocking approve with a should finding → ready-to-merge, pr-comment then pr-ready',
    config: withShould('comment'),
    from: inReview({ pending: ['code'] }),
    event: codeApproves(shouldFinding),
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (j) => assert.equal(j.review.shouldReturned, undefined),
  },
  {
    name: 'review.should fix: approve with a should finding → build once, draft PR, should feedback',
    config: fixCfg,
    from: inReview({ pending: ['code'] }),
    event: { ...codeApproves(shouldFinding), head: 'h1' } as Event,
    to: 'build',
    effects: ['pr-comment'],
    check: (j) => {
      assert.equal(j.counters.review_rounds, 1);
      assert.deepEqual(j.feedback, { kind: 'review', should: true, findings: [keptCode] });
      assert.deepEqual(j.review.answering, { findings: [keptCode], head: 'h1' });
      assert.equal(j.review.shouldReturned, true);
      assert.deepEqual(j.review.verdicts, { code: 'approve' });
      assert.deepEqual(j.review.posted, { code: [shouldFinding] });
    },
  },
  {
    name: 'review.should fix: approve with no findings → ready-to-merge',
    config: fixCfg,
    from: inReview({ pending: ['code'] }),
    event: codeApproves(),
    to: 'ready-to-merge',
    effects: ['pr-ready'],
  },
  {
    name: 'review.should fix: approve with should findings after a should return → ready-to-merge',
    config: fixCfg,
    from: inReview({ pending: ['code'], shouldReturned: true }),
    event: codeApproves(shouldFinding),
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
  },
  {
    name: 'review.should fix: approve with should findings when the return would reach the rounds limit → ready-to-merge, not needs-human',
    config: fixCfg,
    from: { ...inReview({ pending: ['code'] }), counters: { gate_attempts: 0, review_rounds: 1 } },
    event: codeApproves(shouldFinding),
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
  },
  {
    name: 'review.should fix: approve with should findings at limit 1 → ready-to-merge',
    config: withShould('fix', 1),
    from: inReview({ pending: ['code'] }),
    event: codeApproves(shouldFinding),
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
  },
  {
    name: "review.should fix: another approver's kept finding with this round's rerun approving clean → build with that finding",
    config: fixCfg,
    from: inReview({ pending: ['code'], findings: [keptUx], verdicts: { code: 'changes', ux: 'approve' } }),
    event: { type: 'review', results: { code: approve } },
    to: 'build',
    effects: [],
    check: (j) => assert.deepEqual(j.feedback, { kind: 'review', should: true, findings: [keptUx] }),
  },
  {
    name: 'review.should fix: a blocking changes → build with all findings, no should flag',
    config: fixCfg,
    from: inReview(),
    event: { type: 'review', results: { code: changes, ux: approveWith(newFinding) } },
    to: 'build',
    effects: ['pr-comment'],
    check: (j) => {
      assert.equal(j.review.shouldReturned, undefined);
      assert.deepEqual(j.feedback, { kind: 'review', findings: [{ reviewer: 'code', ...changes.findings[0]! }, { reviewer: 'ux', ...newFinding }] });
    },
  },
  {
    name: 'review.should file: two should findings → two file-issue effects after pr-ready, recorded as filed',
    config: fileCfg,
    from: inReview({ pending: ['code'] }),
    event: codeApproves(shouldFinding, newFinding),
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready', 'file-issue', 'file-issue'],
    check: (j, e) => {
      assert.deepEqual(e[2], { type: 'file-issue', reviewer: 'code', title: 'rename', body: followUpBody('`a.ts:3`\n\n', 'rename') });
      assert.deepEqual(e[3], { type: 'file-issue', reviewer: 'code', title: 'extract', body: followUpBody('`b.ts:9`\n\n', 'extract') });
      assert.deepEqual(j.review.filed, { code: [keptCode, { reviewer: 'code', ...newFinding }] });
    },
  },
  {
    name: 'review.should file: the same findings on a later approving round → nothing filed again',
    config: fileCfg,
    from: inReview({ pending: ['code'], posted: { code: [shouldFinding] }, filed: { code: [{ ...shouldFinding, line: 4 }] } }),
    event: codeApproves(shouldFinding),
    to: 'ready-to-merge',
    effects: ['pr-ready'],
    check: (j) => assert.equal(j.review.filed!.code!.length, 1),
  },
  {
    name: 'review.should file: a finding without a file → body without the location line',
    config: fileCfg,
    from: inReview({ pending: ['code'] }),
    event: codeApproves({ ...shouldFinding, file: '', line: 0, summary: 'general\nmore' }),
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready', 'file-issue'],
    check: (_j, e) => assert.deepEqual(e[2], { type: 'file-issue', reviewer: 'code', title: 'general', body: followUpBody('', 'general\nmore') }),
  },
  {
    name: 'review.should file: a finding with a file but no line → location without the line',
    config: fileCfg,
    from: inReview({ pending: ['code'] }),
    event: codeApproves({ ...shouldFinding, line: 0 }),
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready', 'file-issue'],
    check: (_j, e) => assert.equal((e[2] as { body: string }).body, followUpBody('`a.ts`\n\n', 'rename')),
  },
  {
    name: 'review.should file: a 150-character summary line → title cut to 100 with an ellipsis',
    config: fileCfg,
    from: inReview({ pending: ['code'] }),
    event: codeApproves({ ...shouldFinding, summary: longLine }),
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready', 'file-issue'],
    check: (_j, e) => {
      const { title, body } = e[2] as { title: string; body: string };
      assert.equal(title, `${'x'.repeat(99)}…`);
      assert.equal(title.length, 100);
      assert.ok(body.endsWith(longLine));
    },
  },
  {
    name: 'review.should file: an outside should finding is not filed',
    config: fileCfg,
    from: inReview({ pending: ['code'] }),
    event: { type: 'review', results: { code: approve }, outside: { code: [shouldFinding] } },
    to: 'ready-to-merge',
    effects: ['pr-comment', 'pr-ready'],
    check: (j) => {
      assert.equal(j.review.filed, undefined);
      assert.deepEqual(j.review.outside, [{ reviewer: 'code', ...shouldFinding }]);
    },
  },
  {
    name: 'review.should file: the gate pass of an unchanged rebase → ready-to-merge, no file-issue',
    config: fileCfg,
    from: job('gate', { worktree: '/w', pr: { number: 1, url: 'u' }, feedback: { kind: 'rebased', from: 'abc123' }, review: { verdicts: { code: 'approve' }, pending: null, findings: [keptCode] } }),
    event: { type: 'gate', pass: true, log: '', unchanged: true },
    to: 'ready-to-merge',
    effects: ['push'],
  },
);

describe('transition', () => {
  for (const row of rows) {
    it(row.name, () => {
      const before = structuredClone(row.from);
      const { job: after, effects } = transition(row.from, row.event, row.config ?? cfg);
      assert.equal(after.stage, row.to);
      assert.deepEqual(types(effects), row.effects);
      assert.deepEqual(row.from, before, 'transition must not mutate its input');
      row.check?.(after, effects);
    });
  }

  it('walks the gate limit: two fails return to build, the third goes to needs-human', () => {
    let j = job('gate', { worktree: '/w' });
    const stages: Stage[] = [];
    for (let i = 0; i < 3; i++) {
      j = transition(j, { type: 'gate', pass: false, log: `fail ${i}` }, cfg).job;
      stages.push(j.stage);
      if (j.stage === 'build') j = transition(j, { type: 'build', result: { verdict: 'done', pr_title: 't', pr_body: 'b' } }, cfg).job;
    }
    assert.deepEqual(stages, ['build', 'build', 'needs-human']);
  });

  it('walks the review limit: one fix round, then needs-human', () => {
    let j = job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'ux'] } });
    j = transition(j, { type: 'review', results: { code: changes, ux: approve } }, cfg).job;
    assert.equal(j.stage, 'build');
    j = transition(j, { type: 'build', result: { verdict: 'done', pr_title: 't', pr_body: 'b' } }, cfg).job;
    j = transition(j, { type: 'gate', pass: true, log: '' }, cfg).job;
    assert.deepEqual(j.review.pending, ['code']);
    j = transition(j, { type: 'review', results: { code: changes } }, cfg).job;
    assert.equal(j.stage, 'needs-human');
  });

  it('after a review-limit resume the builder gets the full review_rounds', () => {
    let j = job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, counters: { gate_attempts: 0, review_rounds: 1 }, review: { verdicts: {}, pending: ['code', 'ux'] } });
    j = transition(j, { type: 'review', results: { code: changes, ux: approve }, head: 'abc' }, cfg).job;
    assert.equal(j.stage, 'needs-human');
    j = transition(j, { type: 'resume' }, cfg).job;
    assert.equal(j.stage, 'build');
    j = transition(j, { type: 'build', result: { verdict: 'done', pr_title: 't', pr_body: 'b' } }, cfg).job;
    j = transition(j, { type: 'gate', pass: true, log: '' }, cfg).job;
    assert.equal(j.stage, 'review');
    assert.deepEqual(j.review.pending, ['code']);
    j = transition(j, { type: 'review', results: { code: changes } }, cfg).job;
    assert.equal(j.stage, 'build');
    assert.equal(j.counters.review_rounds, 1);
  });

  describe('review.answering', () => {
    const two = [
      { file: 'a.ts', line: 10, severity: 'must' as const, summary: 'bug' },
      { file: 'b.ts', line: 40, severity: 'should' as const, summary: 'name' },
    ];
    const inRound = () => job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code'] } });
    const tagged = two.map((f) => ({ ...f, reviewer: 'code' }));
    const answered = () => transition(inRound(), { type: 'review', results: { code: { verdict: 'changes', findings: two } }, head: 'abc' }, cfg).job;
    const built = () => transition(answered(), { type: 'build', result: { verdict: 'done', pr_title: 't', pr_body: 'b' } }, cfg).job;

    it('a changes round remembers its builder findings and the head', () => {
      const j = answered();
      assert.equal(j.stage, 'build');
      assert.deepEqual(j.review.answering, { head: 'abc', findings: tagged });
      assert.deepEqual((j.feedback as { findings: unknown }).findings, tagged);
    });

    it('without a head, only the findings', () => {
      const j = transition(inRound(), { type: 'review', results: { code: changes } }, cfg).job;
      assert.deepEqual(Object.keys(j.review.answering!), ['findings']);
    });

    it('a gate pass into review forgets them', () => {
      const j = transition(built(), { type: 'gate', pass: true, log: '' }, cfg).job;
      assert.equal(j.stage, 'review');
      assert.equal(j.review.answering, undefined);
    });

    it('a gate fail and a carried pass keep them', () => {
      const failed = transition(built(), { type: 'gate', pass: false, log: 'x' }, cfg).job;
      assert.deepEqual(failed.review.answering, { head: 'abc', findings: tagged });
      const carried = transition(built(), { type: 'gate', pass: true, log: '', carried: [{ issue: 9, branch: 'b' }] }, cfg).job;
      assert.deepEqual(carried.review.answering, { head: 'abc', findings: tagged });
    });

    it('a round at the review limit sets them, for the build after resume', () => {
      const j = transition({ ...inRound(), counters: { gate_attempts: 0, review_rounds: 2 } }, { type: 'review', results: { code: changes }, head: 'abc' }, cfg).job;
      assert.equal(j.stage, 'needs-human');
      assert.deepEqual(j.review.answering, { head: 'abc', findings: [{ ...changes.findings[0], reviewer: 'code' }] });
    });
  });

  describe('limits.stop_on_repeated_must', () => {
    const on = config({ limits: { review_rounds: 5, stop_on_repeated_must: true } });
    const prev = { reviewer: 'code', severity: 'must' as const, file: 'a.ts', line: 10, summary: 'old' };
    const must = (file: string, line: number, severity: 'must' | 'should' = 'must') => ({ verdict: 'changes' as const, findings: [{ file, line, severity, summary: 'off by one\nmore' }] });
    const round = (result: ReviewResult, over: Partial<Job['review']> = {}, cfg_ = on, rounds = 0, who = 'code') =>
      transition({ ...job('review', { worktree: '/w', review: { verdicts: {}, pending: [who], unaddressed: [prev], ...over } }), counters: { gate_attempts: 0, review_rounds: rounds } }, { type: 'review', results: { [who]: result }, head: 'abc' }, cfg_).job;

    it('a gate pass into review stores the unaddressed findings; without them the field is undefined', () => {
      const gated = job('gate', { worktree: '/w', review: { verdicts: {}, pending: null, answering: { findings: [] } } });
      assert.deepEqual(transition(gated, { type: 'gate', pass: true, log: '', unaddressed: [prev] }, on).job.review.unaddressed, [prev]);
      assert.equal(transition(gated, { type: 'gate', pass: true, log: '' }, on).job.review.unaddressed, undefined);
    });

    it('a repeat stops the job with a reason naming the finding', () => {
      const j = round(must('a.ts', 12));
      assert.equal(j.stage, 'needs-human');
      assert.equal(j.left, 'build');
      assert.equal(j.reason, 'reviewer code repeats a must finding the build did not address: a.ts:12 off by one');
      assert.equal(j.review.pending, null);
      const findings = [{ file: 'a.ts', line: 12, severity: 'must', summary: 'off by one\nmore', reviewer: 'code' }];
      assert.deepEqual(j.review.answering, { findings, head: 'abc' });
      assert.equal(j.review.unaddressed, undefined);
      assert.equal(j.counters.review_rounds, 1);
      const resumed = transition(j, { type: 'resume' }, on).job;
      assert.equal(resumed.stage, 'build');
      assert.deepEqual(resumed.feedback, { kind: 'review', findings });
    });

    const cases: [string, ReviewResult, Partial<Job['review']>][] = [
      ['a line outside the window', must('a.ts', 14), {}],
      ['a different file', must('b.ts', 10), {}],
      ['a should finding', must('a.ts', 10, 'should'), {}],
      ['nothing unaddressed', must('a.ts', 10), { unaddressed: [] }],
      ['no unaddressed field', must('a.ts', 10), { unaddressed: undefined }],
      ['P whole-file, F on a line', must('a.ts', 5), { unaddressed: [{ ...prev, line: 0 }] }],
    ];
    for (const [name, result, over] of cases) {
      it(`no repeat: ${name}`, () => {
        const j = round(result, over);
        assert.equal(j.stage, 'build');
        assert.ok(j.review.answering);
        assert.equal(j.review.unaddressed, undefined);
      });
    }

    it('no repeat: a different reviewer', () => {
      const j = round(must('a.ts', 10), { unaddressed: [{ ...prev, reviewer: 'security' }] });
      assert.equal(j.stage, 'build');
    });

    it('whole-file findings repeat each other', () => {
      assert.equal(round(must('a.ts', 0), { unaddressed: [{ ...prev, line: 0 }] }).stage, 'needs-human');
    });

    it('the key off keeps today\'s behaviour', () => {
      const j = round(must('a.ts', 12), {}, config({ limits: { review_rounds: 5, stop_on_repeated_must: false } }));
      assert.equal(j.stage, 'build');
      assert.equal(j.review.unaddressed, undefined);
    });

    it('the repeat reason wins over the rounds limit', () => {
      const j = round(must('a.ts', 12), {}, config({ limits: { review_rounds: 2, stop_on_repeated_must: true } }), 1);
      assert.match(j.reason!, /^reviewer code repeats a must finding/);
    });

    it('an approving round clears the unaddressed findings', () => {
      const j = round(approve);
      assert.equal(j.stage, 'ready-to-merge');
      assert.equal(j.review.unaddressed, undefined);
    });
  });

  it('a reviewer that approves after a fix is not rerun', () => {
    let j = job('review', { worktree: '/w', pr: { number: 1, url: 'u' }, review: { verdicts: {}, pending: ['code', 'ux'] } });
    j = transition(j, { type: 'review', results: { code: changes, ux: changes } }, config({ limits: { review_rounds: 5 } })).job;
    j = transition(j, { type: 'build', result: { verdict: 'done', pr_title: 't', pr_body: 'b' } }, cfg).job;
    j = transition(j, { type: 'gate', pass: true, log: '' }, cfg).job;
    j = transition(j, { type: 'review', results: { code: approve, ux: changes } }, config({ limits: { review_rounds: 5 } })).job;
    j = transition(j, { type: 'build', result: { verdict: 'done', pr_title: 't', pr_body: 'b' } }, cfg).job;
    j = transition(j, { type: 'gate', pass: true, log: '' }, cfg).job;
    assert.deepEqual(j.review.pending, ['ux']);
  });

  it('rejects a stopped event in a stage that runs no agent', () => {
    for (const stage of ['ready', 'spec-review', 'gate', 'ready-to-merge', 'needs-human', 'needs-info', 'done', 'rejected'] as const) {
      assert.throws(() => transition(job(stage), { type: 'stopped', reason: 'x' }, cfg), TransitionError, stage);
    }
  });

  it('resume after a stop in review returns to review with the same reviewers', () => {
    const stopped = transition(job('review', { worktree: '/w', review: { verdicts: {}, pending: ['code', 'ux'] } }), { type: 'stopped', reason: 'x' }, cfg).job;
    const back = transition(stopped, { type: 'resume' }, cfg).job;
    assert.equal(back.stage, 'review');
    assert.deepEqual(back.review.pending, ['code', 'ux']);
  });

  it('rejects an event the stage does not take', () => {
    assert.throws(() => transition(job('build'), { type: 'merged' }, cfg), TransitionError);
    assert.throws(() => transition(job('build'), { type: 'behind' }, cfg), TransitionError);
    assert.throws(() => transition(job('done'), { type: 'claim' }, cfg), TransitionError);
    assert.throws(() => transition(job('build', { worktree: '/w' }), { type: 'release' }, cfg), TransitionError, 'a build that is not held');
    assert.throws(() => transition(job('needs-human', { left: 'ready-to-merge', worktree: '/w', pr: { number: 4, url: 'u' } }), { type: 'auto-merge' }, cfg), TransitionError, 'auto-merge from needs-human');
    for (const stage of ['spec', 'spec-review', 'gate', 'review', 'ready-to-merge'] as const) assert.throws(() => transition(job(stage, { held: true }), { type: 'release' }, cfg), TransitionError, stage);
  });

  it('rejects issue-closed outside the waits before a PR', () => {
    const closed = { type: 'issue-closed', completed: false } as const;
    for (const stage of ['build', 'ready-to-merge', 'done'] as const) assert.throws(() => transition(job(stage), closed, cfg), TransitionError, stage);
    assert.throws(() => transition(job('needs-human', { left: 'ready-to-merge', worktree: '/w', pr: { number: 4, url: 'u' } }), closed, cfg), TransitionError);
  });

  it('rejects a review event missing an advisory reviewer that did not fail', () => {
    const j = job('review', { review: { verdicts: {}, pending: ['code', 'perf'] } });
    assert.throws(() => transition(j, { type: 'review', results: { code: approve } }, advCfg), /missing for: perf/);
    assert.throws(() => transition(j, { type: 'review', results: { perf: approve }, failed: ['code'] }, advCfg), /missing for: code/, 'a blocking reviewer cannot fail');
  });

  it('rejects a review event missing a pending reviewer', () => {
    const j = job('review', { review: { verdicts: {}, pending: ['code', 'ux'] } });
    assert.throws(() => transition(j, { type: 'review', results: { code: approve } }, cfg), /missing for: ux/);
  });
});

describe('update-checkout', () => {
  const ready = () => job('ready-to-merge', { worktree: '/w', pr: { number: 1, url: 'u' } });

  it('is not emitted when the PR was closed or its checks failed', () => {
    assert.ok(!types(transition(ready(), { type: 'closed' }, cfg).effects).includes('update-checkout'));
    assert.ok(!types(transition(ready(), { type: 'checks-failed', detail: 'ci' }, cfg).effects).includes('update-checkout'));
  });
});

describe('remove-sandbox', () => {
  const boxed = config({ agents: { fast: { model: 'm-fast' }, strong: { model: 'm-strong' }, balanced: { model: 'm-balanced' }, boxed: { command: 'agent', sandbox: 'box' } }, sandboxes: { box: {} } });
  const merged = () => job('ready-to-merge', { worktree: '/w', pr: { number: 1, url: 'u' } });
  const rejected = { type: 'intake', result: { verdict: 'reject', message: 'Duplicate of #3' } } as const;

  it('comes before remove-worktree on merged and auto-merge when a profile has a sandbox', () => {
    assert.deepEqual(types(transition(merged(), { type: 'merged' }, boxed).effects), ['remove-sandbox', 'remove-worktree', 'update-checkout']);
    assert.deepEqual(types(transition(merged(), { type: 'auto-merge' }, boxed).effects), ['merge', 'remove-sandbox', 'remove-worktree', 'update-checkout']);
  });

  it('follows the comment on an intake reject', () => {
    assert.deepEqual(types(transition(job('intake'), rejected, boxed).effects), ['comment', 'remove-sandbox']);
  });

  it('is the only effect of issue-closed', () => {
    const closed = { type: 'issue-closed', completed: false } as const;
    assert.deepEqual(types(transition(job('needs-info'), closed, boxed).effects), ['remove-sandbox']);
    assert.deepEqual(types(transition(job('needs-info'), closed, cfg).effects), []);
  });

  it('is never emitted when no profile has a sandbox', () => {
    assert.deepEqual(types(transition(merged(), { type: 'merged' }, cfg).effects), ['remove-worktree', 'update-checkout']);
    assert.deepEqual(types(transition(merged(), { type: 'auto-merge' }, cfg).effects), ['merge', 'remove-worktree', 'update-checkout']);
    assert.deepEqual(types(transition(job('intake'), rejected, cfg).effects), ['comment']);
  });

  it('is not emitted by transitions that keep the job', () => {
    const needsHuman = transition(merged(), { type: 'closed' }, boxed);
    assert.deepEqual(types(needsHuman.effects), []);
    const info = transition(job('intake'), { type: 'intake', result: { verdict: 'needs-info', message: 'Which?' } }, boxed);
    assert.deepEqual(types(info.effects), ['comment']);
  });
});
