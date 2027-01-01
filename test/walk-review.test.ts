// Walk tests of the reviewers: advisory and check reviewers, findings in the journal, and the review limits.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { CLI, CONFIG, sharedRoot, walkHelpers } from './walk-harness.js';

let root: string;
const { fixture, werk, ok, write, issue, addIssue, toReview } = walkHelpers(() => root);
sharedRoot((r) => (root = r));

describe('advisory reviewers', () => {
  const ADVISORY_CONFIG = CONFIG.replace('[[reviewers]]\nname = "security"', '[[reviewers]]\nname = "perf"\nagent = "fast"\nmode = "advisory"\npaths = ["src/**"]\n\n[[reviewers]]\nname = "security"');
  let saved: string;
  const pr = () => JSON.parse(readFileSync(join(fixture(), 'prs', '1000.json'), 'utf8'));

  before(() => {
    saved = root;
    root = mkdtempSync(join(tmpdir(), 'werk-walk-advisory-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), ADVISORY_CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
    addIssue(7, 'ready');
    writeFileSync(join(fixture(), 'changed', '7.txt'), 'src/ui/button.tsx\n');
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = saved;
  });

  it('routes the advisory reviewer into the round and marks its action', () => {
    let [a] = ok('next');
    write(a.result_file, { verdict: 'accept', type: 'feature', slug: 'dark-mode', risk: 'low', flags: [] });
    ok('report', '7');
    [a] = ok('next');
    write(a.result_file, { spec_markdown: '# Spec' });
    ok('report', '7');
    [a] = ok('next');
    write(a.result_file, { verdict: 'done', pr_title: 'Add dark mode', pr_body: 'Adds a toggle.' });
    ok('report', '7');
    assert.equal(ok('gate', '7').stage, 'review');
    const actions = ok('next');
    assert.deepEqual(actions.map((x: any) => [x.reviewer, x.advisory]), [['code', undefined], ['ux', undefined], ['perf', true]]);
    const r = werk('report', '7', '--reviewer', 'perf');
    assert.equal(r.code, 2);
    assert.match(r.out.error, /perf: result file .* does not exist/);
    assert.deepEqual(ok('status')[0].reviewers, ['code', 'ux', 'perf']);
  });

  it('--failed is refused for a blocking reviewer, a stranger and without --reviewer', () => {
    assert.equal(werk('report', '7', '--reviewer', 'code', '--failed').code, 2);
    assert.match(werk('report', '7', '--reviewer', 'code', '--failed').out.error, /only an advisory reviewer/);
    assert.equal(werk('report', '7', '--reviewer', 'security', '--failed').code, 2);
    assert.equal(werk('report', '7', '--failed').code, 2);
    assert.deepEqual(ok('status')[0].reviewers, ['code', 'ux', 'perf']);
  });

  it('a failed advisory reviewer is not waited for and gets no action', () => {
    const r = ok('report', '7', '--reviewer', 'perf', '--failed');
    assert.deepEqual(r.waiting_for, ['code', 'ux']);
    assert.deepEqual(ok('next').map((x: any) => x.reviewer), ['code', 'ux']);
    const [code, ux] = ok('next');
    write(code.result_file, { verdict: 'approve', findings: [] });
    assert.deepEqual(ok('report', '7', '--reviewer', 'code').waiting_for, ['ux']);
    write(ux.result_file, { verdict: 'approve', findings: [] });
    assert.equal(ok('report', '7', '--reviewer', 'ux').stage, 'ready-to-merge');
    assert.deepEqual(pr().comments ?? [], [], 'a failed reviewer posts nothing');
    const last = (ok('log', '7') as any[]).find((e) => e.kind === 'report' && e.failed);
    assert.deepEqual([last.reviewer, last.valid], ['perf', true]);
  });

  it('an advisory changes verdict posts its findings and still reaches ready-to-merge', () => {
    // A conflict sends the job around once more: the code reviewer alone checks the resolution, so route afresh.
    const state = join(root, '.werk', 'state', '7.json');
    const job = JSON.parse(readFileSync(state, 'utf8'));
    job.stage = 'gate';
    job.review = { verdicts: {}, pending: null };
    writeFileSync(state, JSON.stringify(job));
    assert.equal(ok('gate', '7').stage, 'review');
    const actions = ok('next');
    assert.deepEqual(actions.map((x: any) => x.reviewer), ['code', 'ux', 'perf']);
    const [code, ux, perf] = actions;
    write(perf.result_file, { verdict: 'changes', findings: [{ file: 'src/engine.ts', line: 120, severity: 'must', summary: 'N+1 calls to the forge' }] });
    assert.deepEqual(ok('report', '7', '--reviewer', 'perf').waiting_for, ['code', 'ux']);
    write(code.result_file, { verdict: 'approve', findings: [] });
    ok('report', '7', '--reviewer', 'code');
    write(ux.result_file, { verdict: 'approve', findings: [] });
    assert.equal(ok('report', '7', '--reviewer', 'ux').stage, 'ready-to-merge');
    const p = pr();
    assert.equal(p.draft, false);
    assert.deepEqual(p.comments, ['**werk** · advisory review `perf`: changes (does not block)\n\n- [must] src/engine.ts:120: N+1 calls to the forge']);
    assert.equal(ok('status')[0].counters.review_rounds, 0);
    const effect = (ok('log', '7') as any[]).findLast((e) => e.kind === 'effect' && e.effect === 'pr-comment');
    assert.deepEqual([effect.reviewer, effect.verdict, effect.findings, effect.pr.number], ['perf', 'changes', 1, 1000]);
    const text = spawnSync(process.execPath, [CLI, '-C', root, 'log', '7'], { encoding: 'utf8' }).stdout;
    assert.match(text, /pr-comment #1000 fixture:\/\/pr\/1000 \(perf, changes, 1 findings\)/);
    assert.match(text, /report review \(perf\): failed/);
  });

  it('a blocking approve with a should finding posts it and reaches ready-to-merge', () => {
    const state = join(root, '.werk', 'state', '7.json');
    const job = JSON.parse(readFileSync(state, 'utf8'));
    job.stage = 'gate';
    job.review = { verdicts: {}, pending: null };
    writeFileSync(state, JSON.stringify(job));
    assert.equal(ok('gate', '7').stage, 'review');
    const [code, ux, perf] = ok('next');
    write(code.result_file, { verdict: 'approve', findings: [{ file: 'src/a.ts', line: 4, severity: 'should', summary: 'name it better' }] });
    ok('report', '7', '--reviewer', 'code');
    write(ux.result_file, { verdict: 'approve', findings: [] });
    ok('report', '7', '--reviewer', 'ux');
    write(perf.result_file, { verdict: 'approve', findings: [] });
    assert.equal(ok('report', '7', '--reviewer', 'perf').stage, 'ready-to-merge');
    assert.ok(pr().comments.includes('**werk** · review `code`: approve\n\n- [should] src/a.ts:4: name it better'));
    const effect = (ok('log', '7') as any[]).findLast((e) => e.kind === 'effect' && e.effect === 'pr-comment');
    assert.deepEqual([effect.reviewer, effect.verdict, effect.findings], ['code', 'approve', 1]);
    const kept = [{ reviewer: 'code', severity: 'should', file: 'src/a.ts', line: 4, summary: 'name it better' }];
    assert.deepEqual(ok('status')[0].findings, kept);
    const live = spawnSync(process.execPath, [CLI, '-C', root, 'status'], { encoding: 'utf8' }).stdout;
    assert.match(live, /^#7 \S+ \(gate \d+, review \d+, PR /m);
    const p = join(fixture(), 'prs', '1000.json');
    write(p, { ...JSON.parse(readFileSync(p, 'utf8')), state: 'merged' });
    ok('next');
    const [done] = ok('status', '--all');
    assert.equal(done.stage, 'done');
    assert.deepEqual(done.findings, kept);
    const text = spawnSync(process.execPath, [CLI, '-C', root, 'status', '--all'], { encoding: 'utf8' }).stdout;
    assert.match(text, /^#7 done \(PR fixture:\/\/pr\/1000\)$/m);
    assert.doesNotMatch(text.split('\n')[0]!, /gate \d|review \d/);
    assert.deepEqual(done.counters, { gate_attempts: 0, review_rounds: 0 });
    assert.match(text, /^#7 done .*\n  finding \[should\] src\/a\.ts:4 \(code\): name it better$/m);
  });
});

describe('review.should', () => {
  let saved: string;
  const finding = { file: 'src/a.ts', line: 4, severity: 'should', summary: 'name it better' };
  const setup = (should: 'fix' | 'file') => {
    saved = root;
    root = mkdtempSync(join(tmpdir(), `werk-walk-should-${should}-`));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), `${CONFIG}\n[review]\nshould = "${should}"\n`);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
  };
  const teardown = () => {
    rmSync(root, { recursive: true, force: true });
    root = saved;
  };
  const reviewOnce = (verdictFindings: unknown[]) => {
    const [code] = ok('next');
    write(code.result_file, { verdict: 'approve', findings: verdictFindings });
    return ok('report', '7', '--reviewer', 'code');
  };

  describe('"file"', () => {
    before(() => setup('file'));
    after(teardown);

    it('files the finding as a follow-up issue before the merge and keeps #7 out of "fixed later"', () => {
      toReview(7, []);
      assert.equal(reviewOnce([finding]).stage, 'ready-to-merge');
      const filed = (ok('log', '7') as any[]).findLast((e) => e.kind === 'effect' && e.effect === 'file-issue');
      assert.equal(filed.reviewer, 'code');
      const created = issue(filed.filed);
      assert.equal(created.status, null);
      assert.equal(created.backlog, true);
      assert.equal(created.title, 'name it better');
      assert.match(created.body, /Follow-up to #7 \(PR #1000\)/);
      assert.match(created.body, /`src\/a\.ts:4`/);
      assert.equal(ok('status')[0].stage, 'ready-to-merge');
      assert.match(spawnSync(process.execPath, [CLI, '-C', root, 'log', '7'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'claude') } }).stdout, new RegExp(`file-issue #${filed.filed} \\(code\\)`));
      const p = join(fixture(), 'prs', '1000.json');
      write(p, { ...JSON.parse(readFileSync(p, 'utf8')), state: 'merged' });
      ok('next');
      assert.equal(ok('status', '--all')[0].stage, 'done');
      assert.deepEqual(ok('log', '--stats').outcomes.fixed, []);
    });
  });

  describe('"fix"', () => {
    before(() => setup('fix'));
    after(teardown);

    it('returns an approve with a should finding to build once, then reaches ready-to-merge', () => {
      toReview(7, []);
      assert.equal(reviewOnce([finding]).stage, 'build');
      const [build] = ok('next');
      assert.equal(build.stage, 'build');
      assert.equal(build.return, 'review');
      const prompt = readFileSync(build.prompt_file, 'utf8');
      assert.match(prompt, /the reviewers approved, and this project fixes their `should` findings before merging \(`review\.should = "fix"`\)/);
      assert.match(prompt, /\[should\] src\/a\.ts:4 \(code\): name it better/);
      assert.equal(JSON.parse(readFileSync(join(fixture(), 'prs', '1000.json'), 'utf8')).draft, true);
      write(build.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
      ok('report', '7');
      assert.equal(ok('gate', '7').stage, 'review');
      assert.equal(reviewOnce([finding]).stage, 'ready-to-merge');
      assert.equal(JSON.parse(readFileSync(join(fixture(), 'prs', '1000.json'), 'utf8')).draft, false);
      const judged = (ok('log', '7') as any[]).filter((e) => e.kind === 'finding' && e.to === 'builder');
      assert.equal(judged.length, 1);
      assert.equal(judged[0].summary, 'name it better');
      assert.equal(typeof judged[0].addressed, 'boolean');
    });
  });
});

describe('a late reviewer report', () => {
  let saved: string;
  before(() => {
    saved = root;
    root = mkdtempSync(join(tmpdir(), 'werk-walk-late-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
    addIssue(7, 'ready');
    writeFileSync(join(fixture(), 'changed', '7.txt'), 'src/ui/button.tsx\n');
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = saved;
  });

  it('counts a reviewer whose result the closing report already used, once', () => {
    let [a] = ok('next');
    write(a.result_file, { verdict: 'accept', type: 'feature', slug: 'dark-mode', risk: 'low', flags: [] });
    ok('report', '7');
    [a] = ok('next');
    write(a.result_file, { spec_markdown: '# Spec' });
    ok('report', '7');
    [a] = ok('next');
    write(a.result_file, { verdict: 'done', pr_title: 'Add dark mode', pr_body: 'Adds a toggle.' });
    ok('report', '7');
    assert.equal(ok('gate', '7').stage, 'review');
    const [code, ux] = ok('next');
    assert.deepEqual([code.reviewer, ux.reviewer], ['code', 'ux']);
    ok('started', '7', '--reviewer', 'code');
    ok('started', '7', '--reviewer', 'ux');
    write(code.result_file, { verdict: 'approve', findings: [] });
    write(ux.result_file, { verdict: 'approve', session: 'rev-ux', findings: [] });
    assert.equal(ok('report', '7', '--reviewer', 'code').stage, 'ready-to-merge');
    const state = join(root, '.werk', 'state', '7.json');
    const entries = () => (ok('log', '7') as any[]).length;
    const before = entries();
    const late = ok('report', '7', '--reviewer', 'ux', '--tokens', '500');
    assert.equal(late.counted, true);
    assert.equal(late.stage, 'ready-to-merge');
    assert.equal(JSON.parse(readFileSync(state, 'utf8')).stage, 'ready-to-merge');
    const reports = (ok('log', '7') as any[]).filter((e) => e.kind === 'report' && e.reviewer === 'ux');
    assert.equal(reports.length, 1);
    assert.deepEqual(
      [reports[0].valid, reports[0].counted, reports[0].session, reports[0].usage],
      [true, true, 'rev-ux', { tokens: 500, source: 'driver' }],
    );
    assert.equal(entries(), before + 1);
    const again = werk('report', '7', '--reviewer', 'ux');
    assert.equal(again.code, 2);
    assert.match(again.out.error, /there is no result to report/);
    assert.equal(entries(), before + 1, 'nothing new is journaled');
    assert.equal(werk('report', '7', '--reviewer', 'security').code, 2);
  });
});

describe('a late reviewer report after a round that sent the job back to build', () => {
  let saved: string;
  before(() => {
    saved = root;
    root = mkdtempSync(join(tmpdir(), 'werk-walk-late-build-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
    addIssue(7, 'ready');
    writeFileSync(join(fixture(), 'changed', '7.txt'), 'src/ui/button.tsx\n');
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = saved;
  });

  it('counts the second reviewer, keeps its session for the next round, and rejects a repeat', () => {
    let [a] = ok('next');
    write(a.result_file, { verdict: 'accept', type: 'feature', slug: 'dark-mode', risk: 'low', flags: [] });
    ok('report', '7');
    [a] = ok('next');
    write(a.result_file, { spec_markdown: '# Spec' });
    ok('report', '7');
    [a] = ok('next');
    write(a.result_file, { verdict: 'done', pr_title: 'Add dark mode', pr_body: 'Adds a toggle.' });
    ok('report', '7');
    assert.equal(ok('gate', '7').stage, 'review');
    const [code, ux] = ok('next');
    assert.deepEqual([code.reviewer, ux.reviewer], ['code', 'ux']);
    ok('started', '7', '--reviewer', 'code');
    ok('started', '7', '--reviewer', 'ux');
    const must = { file: 'src/ui/button.tsx', line: 4, severity: 'must', summary: 'fix this' };
    write(code.result_file, { verdict: 'changes', findings: [must] });
    write(ux.result_file, { verdict: 'changes', findings: [must] });
    assert.equal(ok('report', '7', '--reviewer', 'code').stage, 'build');
    const state = join(root, '.werk', 'state', '7.json');
    const entries = () => (ok('log', '7') as any[]).length;
    const before = entries();
    const late = ok('report', '7', '--reviewer', 'ux', '--session', 'rev-ux', '--tokens', '500');
    assert.equal(late.counted, true);
    assert.equal(late.stage, 'build');
    assert.equal(JSON.parse(readFileSync(state, 'utf8')).stage, 'build');
    const reports = (ok('log', '7') as any[]).filter((e) => e.kind === 'report' && e.reviewer === 'ux');
    assert.equal(reports.length, 1);
    assert.deepEqual(
      [reports[0].valid, reports[0].counted, reports[0].session, reports[0].usage],
      [true, true, 'rev-ux', { tokens: 500, source: 'driver' }],
    );
    assert.equal(entries(), before + 1);
    assert.equal(werk('report', '7', '--reviewer', 'ux').code, 2);
    assert.equal(entries(), before + 1, 'nothing new is journaled');
    [a] = ok('next');
    assert.equal(a.stage, 'build');
    write(a.result_file, { verdict: 'done', pr_title: 'Add dark mode', pr_body: 'Adds a toggle.' });
    ok('report', '7');
    assert.equal(ok('gate', '7').stage, 'review');
    assert.equal(ok('next').find((x: any) => x.reviewer === 'ux')?.session, 'rev-ux');
  });
});

describe('review findings in the journal', () => {
  const entries = () => ok('log', '40') as any[];
  const kinds = () => entries().map((e) => (e.kind === 'transition' ? `${e.from} > ${e.to}` : e.kind === 'finding' ? `finding ${e.reviewer} ${e.to}` : e.kind));
  let worktree: string;

  let before: any[];

  it('a round with changes and an advisory check leaves the advisory finding on the PR, before the transition', () => {
    before = ok('log', '--stats').findings;
    worktree = toReview(40, ['adv']);
    const actions = ok('next', '--only', '40');
    assert.deepEqual(actions.map((a: any) => a.reviewer), ['code', 'lint']);
    const lint = werk('check', '40', '--reviewer', 'lint');
    assert.equal(lint.code, 1);
    write(actions[0].result_file, {
      verdict: 'changes',
      findings: [
        { file: 'a.ts', line: 10, severity: 'must', summary: 'off by one\nmore detail' },
        { file: 'b.ts', line: 40, severity: 'should', summary: 'rename this' },
      ],
    });
    assert.equal(ok('report', '40', '--reviewer', 'code').stage, 'build');
    const all = entries();
    const pr = all.filter((e) => e.kind === 'finding');
    assert.equal(pr.length, 1);
    assert.deepEqual([pr[0].reviewer, pr[0].file, pr[0].to, 'addressed' in pr[0]], ['lint', '', 'pr', false]);
    assert.ok(pr[0].summary.length <= 200 && !pr[0].summary.includes('\n'));
    assert.ok(kinds().lastIndexOf('finding lint pr') < kinds().lastIndexOf('review > build'));
  });

  it('the builder findings are judged at the gate pass, after the gate entry and before the transition', () => {
    mkdirSync(join(fixture(), 'ranges'), { recursive: true });
    writeFileSync(join(fixture(), 'ranges', '40.txt'), 'a.ts:9-11\n');
    const [b] = ok('next', '--only', '40');
    write(b.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    ok('report', '40');
    assert.equal(entries().filter((e) => e.kind === 'finding' && e.to === 'builder').length, 0, 'not judged at the build report');
    assert.equal(ok('gate', '40').stage, 'review');
    const k = kinds();
    const builder = entries().filter((e) => e.kind === 'finding' && e.to === 'builder');
    assert.deepEqual(builder.map((e) => [e.reviewer, e.severity, e.file, e.line, e.addressed]), [
      ['code', 'must', 'a.ts', 10, true],
      ['code', 'should', 'b.ts', 40, false],
    ]);
    assert.equal(builder[0].summary, 'off by one');
    const gate = k.lastIndexOf('gate');
    assert.deepEqual(k.slice(gate, gate + 3), ['gate', 'finding code builder', 'finding code builder']);
    assert.ok(k.lastIndexOf('finding code builder') < k.lastIndexOf('gate > review'));
    assert.equal(JSON.parse(readFileSync(join(root, '.werk', 'state', '40.json'), 'utf8')).review.answering, undefined);
  });

  it('werk log prints the outcomes and --stats the table', () => {
    const [code] = ok('next', '--only', '40');
    write(code.result_file, { verdict: 'approve', findings: [] });
    ok('report', '40', '--reviewer', 'code');
    const text = spawnSync(process.execPath, [CLI, '-C', root, 'log', '40'], { encoding: 'utf8' }).stdout;
    assert.match(text, /finding \[must\] a\.ts:10 \(code\): off by one → addressed$/m);
    assert.match(text, /finding \[should\] b\.ts:40 \(code\): rename this → not addressed$/m);
    assert.match(text, /finding \[must\] \(lint\): .* → on the PR$/m);
    const stats = spawnSync(process.execPath, [CLI, '-C', root, 'log', '--stats'], { encoding: 'utf8' }).stdout;
    assert.match(stats, /^Review findings \(addressed: the next build changed the finding's lines\)$/m);
    const delta = (reviewer: string, severity: string) => {
      const find = (rows: any[]) => rows.find((r) => r.reviewer === reviewer && r.severity === severity) ?? { findings: 0, addressed: 0, not_addressed: 0, unknown: 0 };
      const [a, b] = [find(before), find(ok('log', '--stats').findings)];
      return [b.findings - a.findings, b.addressed - a.addressed, b.not_addressed - a.not_addressed, b.unknown - a.unknown];
    };
    assert.deepEqual(delta('code', 'must'), [1, 1, 0, 0]);
    assert.deepEqual(delta('code', 'should'), [1, 0, 1, 0]);
    assert.deepEqual(delta('lint', 'must'), [1, 0, 0, 1]);
    assert.match(stats, /^ {2}code +must +\d+ +\d+ +\d+ +\d+ +\d+ +\d+%$/m);
    assert.match(stats, /^ {2}code +should +\d+ +\d+ +\d+ +\d+ +\d+ +\d+%$/m);
  });
});

describe('kept findings the gate judges addressed', () => {
  const kept = (n: number) => ok('status', '--all').find((j: any) => j.issue === n).findings?.map((f: any) => `${f.file}:${f.line}`) ?? [];

  it('are dropped from status, the others stay', () => {
    toReview(42, ['security']);
    const actions = ok('next', '--only', '42');
    const byReviewer = (name: string) => actions.find((a: any) => a.reviewer === name);
    write(byReviewer('code').result_file, { verdict: 'changes', findings: [{ file: 'a.ts', line: 10, severity: 'must', summary: 'off by one' }] });
    write(byReviewer('security').result_file, {
      verdict: 'approve',
      findings: [
        { file: 'b.ts', line: 40, severity: 'should', summary: 'rename this' },
        { file: 'c.ts', line: 5, severity: 'should', summary: 'extract this' },
      ],
    });
    assert.equal(ok('report', '42').stage, 'build');
    assert.deepEqual(kept(42), ['b.ts:40', 'c.ts:5']);
    mkdirSync(join(fixture(), 'ranges'), { recursive: true });
    writeFileSync(join(fixture(), 'ranges', '42.txt'), 'a.ts:9-11\nb.ts:39-41\n');
    const [b] = ok('next', '--only', '42');
    write(b.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    ok('report', '42');
    assert.equal(ok('gate', '42').stage, 'review');
    assert.deepEqual(kept(42), ['c.ts:5']);
    const judged = (ok('log', '42') as any[]).filter((e) => e.kind === 'finding' && e.to === 'builder').map((e) => [e.file, e.addressed]);
    assert.deepEqual(judged, [['a.ts', true], ['b.ts', true], ['c.ts', false]]);
    ok('drop', '42');
  });
});

describe('a finding already posted to the PR', () => {
  it('is not posted or journaled again when the same reviewer approves with it after a conflict', () => {
    toReview(41, []);
    const pr = join(fixture(), 'prs', `${ok('status').find((j: any) => j.issue === 41).pr.number}.json`);
    const finding = { file: 'src/a.ts', line: 4, severity: 'should', summary: 'name it better' };
    const posted = () => (JSON.parse(readFileSync(pr, 'utf8')).comments ?? []).filter((c: string) => c.includes('name it better'));
    const stat = () => ok('log', '--stats').findings.find((r: any) => r.reviewer === 'code' && r.severity === 'should')?.findings ?? 0;
    const before = stat();
    const [code] = ok('next', '--only', '41');
    write(code.result_file, { verdict: 'approve', findings: [finding] });
    assert.equal(ok('report', '41').stage, 'ready-to-merge');
    write(pr, { ...JSON.parse(readFileSync(pr, 'utf8')), conflicting: true });
    const [b] = ok('next', '--only', '41');
    assert.equal(b.return, 'conflict');
    write(pr, { ...JSON.parse(readFileSync(pr, 'utf8')), conflicting: false });
    write(b.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    ok('report', '41');
    assert.equal(ok('gate', '41').stage, 'review');
    const [again] = ok('next', '--only', '41');
    write(again.result_file, { verdict: 'approve', findings: [finding] });
    assert.equal(ok('report', '41').stage, 'ready-to-merge');
    assert.equal(posted().length, 1);
    assert.equal((ok('log', '41') as any[]).filter((e) => e.kind === 'finding' && e.to === 'pr').length, 1);
    assert.equal(stat() - before, 1);
  });
});

describe('check reviewers', () => {
  const journal = (n: number) => ok('log', String(n)) as any[];
  let worktree: string;
  let prUrl: string;

  it('review hands out an agent action and an exec action per check, with no prompt for a check', () => {
    worktree = toReview(30, ['checks']);
    writeFileSync(join(worktree, 'axe-fail'), '');
    prUrl = ok('status').find((j: any) => j.issue === 30).pr.url;
    const actions = ok('next', '--only', '30');
    assert.deepEqual(actions.map((a: any) => [a.kind, a.reviewer]), [['agent', 'code'], ['exec', 'size'], ['exec', 'axe']]);
    const [, size, axe] = actions;
    assert.equal(size.command, `werk -C ${root} check 30 --reviewer size`);
    assert.equal(axe.command, `werk -C ${root} check 30 --reviewer axe`);
    assert.deepEqual([size.stage, size.cwd, size.session, size.worktree, size.prompt_file, size.result_file], ['review', root, null, worktree, undefined, undefined]);
    assert.ok(!existsSync(join(worktree, '.werk-job', 'review.size.prompt.md')));
    assert.ok(!existsSync(join(worktree, '.werk-job', 'review.axe.prompt.md')));
  });

  it('usage errors exit 2 and change nothing', () => {
    const state = readFileSync(join(root, '.werk', 'state', '30.json'), 'utf8');
    const log = readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8');
    for (const args of [
      ['check', '30'],
      ['check', '30', '--reviewer', 'nobody'],
      ['check', '30', '--reviewer', 'code'],
      ['check', '30', '--reviewer', 'slow'],
      ['check', '99', '--reviewer', 'size'],
      ['started', '30', '--reviewer', 'axe'],
      ['report', '30', '--reviewer', 'axe'],
    ]) {
      assert.equal(werk(...args).code, 2, args.join(' '));
    }
    assert.match(werk('started', '30', '--reviewer', 'axe').out.error, /reviewer "axe" is a check; werk check runs and reports it/);
    assert.equal(readFileSync(join(root, '.werk', 'state', '30.json'), 'utf8'), state);
    assert.equal(readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8'), log);
  });

  it('an approving check waits for the others; a failing one exits 1', () => {
    const size = werk('check', '30', '--reviewer', 'size');
    assert.equal(size.code, 0);
    assert.deepEqual([size.out.pass, size.out.reviewer, size.out.stage, size.out.waiting_for], [true, 'size', 'review', ['code', 'axe']]);
    assert.match(readFileSync(size.out.log, 'utf8'), new RegExp(`size ok ${prUrl}`));
    const axe = werk('check', '30', '--reviewer', 'axe');
    assert.equal(axe.code, 1);
    assert.deepEqual([axe.out.pass, axe.out.waiting_for], [false, ['code']]);
    assert.equal(axe.out.log, join(root, '.werk', 'state', '30', 'check.axe.log'));
    assert.deepEqual(ok('next', '--only', '30').map((a: any) => a.reviewer), ['code'], 'checks that reported are not handed out again');
  });

  it('the failed check goes back to build as a finding without a location', () => {
    const [code] = ok('next', '--only', '30');
    write(code.result_file, { verdict: 'approve', findings: [] });
    assert.equal(ok('report', '30', '--reviewer', 'code').stage, 'build');
    const [b] = ok('next', '--only', '30');
    // Outside review a check is a usage error that changes nothing.
    const state = readFileSync(join(root, '.werk', 'state', '30.json'), 'utf8');
    const log = readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8');
    const late = werk('check', '30', '--reviewer', 'size');
    assert.equal(late.code, 2);
    assert.match(late.out.error, /is in stage "build", not "review"/);
    assert.equal(readFileSync(join(root, '.werk', 'state', '30.json'), 'utf8'), state);
    assert.equal(readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8'), log);
    const prompt = readFileSync(b.prompt_file, 'utf8');
    const findings = /<findings>([\s\S]*)<\/findings>/.exec(prompt)![1]!;
    assert.match(findings, /- \[must\] \(axe\): check `test ! -e axe-fail/);
    assert.match(findings, /failed \(exit 4\)\nbutton has no label /);
    assert.ok(findings.includes(prUrl), 'the placeholder is filled');
    assert.doesNotMatch(findings, /\(size\)/);
  });

  it('after the fix only the failed check reruns, and its approval finishes the review', () => {
    rmSync(join(worktree, 'axe-fail'));
    const [b] = ok('next', '--only', '30');
    write(b.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    ok('report', '30');
    ok('gate', '30');
    const actions = ok('next', '--only', '30');
    assert.deepEqual(actions.map((a: any) => [a.kind, a.reviewer]), [['exec', 'axe']]);
    const r = werk('check', '30', '--reviewer', 'axe');
    assert.equal(r.code, 0);
    assert.equal(r.out.stage, 'ready-to-merge');
    assert.equal(ok('status').find((j: any) => j.issue === 30).stage, 'ready-to-merge');
  });

  it('the journal has the start, the check and a report without usage', () => {
    const entries = journal(30).filter((e) => e.reviewer === 'axe');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['started', 'check', 'report', 'finding', 'started', 'check', 'report'],
    );
    const [started, failed, reported, finding, , passed] = entries;
    assert.deepEqual([finding.severity, finding.file, finding.to, 'addressed' in finding], ['must', '', 'builder', false], 'a check finding has no file to compare: not judged');
    assert.deepEqual([started.stage, started.command, started.profile, started.model], ['review', "test ! -e axe-fail || { echo 'button has no label' {pr_url}; exit 4; }", undefined, undefined]);
    assert.deepEqual([failed.pass, failed.exit_code, failed.timed_out], [false, 4, undefined]);
    assert.equal(typeof failed.duration_ms, 'number');
    assert.equal(failed.log, join(root, '.werk', 'state', '30', 'check.axe.log'));
    assert.deepEqual([passed.pass, passed.exit_code], [true, 0]);
    assert.deepEqual([reported.stage, reported.valid, reported.usage], ['review', true, undefined]);
    const text = spawnSync(process.execPath, [CLI, '-C', root, 'log', '30'], { encoding: 'utf8' }).stdout;
    assert.match(text, /#30  check \(axe\) failed in \d+\.\ds \(log /);
    assert.match(text, /#30  check \(axe\) passed in /);
  });

  it('log --stats keeps checks out of the gate counts', () => {
    const [j] = ok('log', '30', '--stats').jobs;
    assert.equal(j.gate_runs, 2);
    assert.equal(j.gate_failures, 0);
  });

  it('a check past its timeout is a changes review that says so', () => {
    const wt = toReview(31, ['slow']);
    assert.ok(existsSync(wt));
    const r = werk('check', '31', '--reviewer', 'slow');
    assert.equal(r.code, 1);
    assert.deepEqual([r.out.pass, r.out.waiting_for], [false, ['code']]);
    const result = JSON.parse(readFileSync(join(wt, '.werk-job', 'review.slow.result.json'), 'utf8'));
    assert.equal(result.verdict, 'changes');
    assert.match(result.findings[0].summary, /^check `sleep 5` timed out after 1s/);
    const check = journal(31).find((e) => e.kind === 'check');
    assert.deepEqual([check.pass, check.timed_out], [false, true]);
  });

  it('an advisory check that fails comments on the PR and does not send the job back to build', () => {
    // The earlier cases hold both slots.
    ok('drop', '30');
    ok('drop', '31');
    toReview(32, ['adv']);
    const actions = ok('next', '--only', '32');
    assert.deepEqual(actions.map((a: any) => [a.reviewer, a.advisory]), [['code', undefined], ['lint', true]]);
    const r = werk('check', '32', '--reviewer', 'lint');
    assert.equal(r.code, 1);
    assert.deepEqual(r.out.waiting_for, ['code']);
    const [code] = ok('next', '--only', '32');
    write(code.result_file, { verdict: 'approve', findings: [] });
    assert.equal(ok('report', '32', '--reviewer', 'code').stage, 'ready-to-merge');
    assert.equal(ok('status').find((j: any) => j.issue === 32).counters.review_rounds, 0);
    const pr = ok('status').find((j: any) => j.issue === 32).pr.number;
    const comments = JSON.parse(readFileSync(join(fixture(), 'prs', `${pr}.json`), 'utf8')).comments as string[];
    assert.match(comments[0]!, /advisory review `lint`: changes/);
    assert.match(comments[0]!, /lint found 3 problems/);
  });
});

describe('limits.stop_on_repeated_must', () => {
  let outer: string;
  const state = (n: number) => JSON.parse(readFileSync(join(root, '.werk', 'state', `${n}.json`), 'utf8'));
  const finding = (line: number) => ({ verdict: 'changes', findings: [{ file: 'a.ts', line, severity: 'must', summary: `bug at ${line}\nmore` }] });
  const reviewRound = (n: number, result: unknown) => {
    const [a] = ok('next', '--only', String(n));
    write(a.result_file, result);
    return ok('report', String(n), '--reviewer', 'code');
  };
  const build = (n: number, ranges: string) => {
    const [b] = ok('next', '--only', String(n));
    write(b.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    ok('report', String(n));
    writeFileSync(join(fixture(), 'ranges', `${n}.txt`), ranges);
    return ok('gate', String(n)).stage;
  };

  before(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-repeat-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), `${CONFIG}\n[limits]\nreview_rounds = 5\nstop_on_repeated_must = true\n`);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'ranges'), { recursive: true });
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });

  it('stops on a must the build did not address, naming it, and judges nothing for that round', () => {
    toReview(60, []);
    assert.equal(reviewRound(60, finding(10)).stage, 'build');
    assert.equal(build(60, 'b.ts:1-2\n'), 'review');
    assert.equal(reviewRound(60, finding(11)).stage, 'needs-human');
    assert.equal(state(60).reason, 'reviewer code repeats a must finding the build did not address: a.ts:11 bug at 11');
    assert.equal(state(60).review.unaddressed, undefined);
    assert.equal(state(60).left, 'build');
    assert.equal(state(60).review.answering.findings[0].line, 11);
    const builder = (ok('log', '60') as any[]).filter((e) => e.kind === 'finding' && e.to === 'builder');
    assert.deepEqual(builder.map((e) => [e.line, e.addressed]), [[10, false]]);
  });

  it('a pre-gate rebase does not make base changes count as addressing the finding', () => {
    toReview(62, []);
    assert.equal(reviewRound(62, finding(10)).stage, 'build');
    const [b] = ok('next', '--only', '62');
    write(b.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    ok('report', '62');
    // The builder touched b.ts; the base commits the rebase pulls in touch the finding's lines.
    writeFileSync(join(fixture(), 'ranges', '62.txt'), 'b.ts:1-2\n');
    mkdirSync(join(fixture(), 'ranges-rebased'), { recursive: true });
    writeFileSync(join(fixture(), 'ranges-rebased', '62.txt'), 'a.ts:9-11\nb.ts:1-2\n');
    mkdirSync(join(fixture(), 'behind'), { recursive: true });
    writeFileSync(join(fixture(), 'behind', '62'), '');
    assert.equal(ok('gate', '62').stage, 'review');
    assert.ok(existsSync(join(fixture(), 'heads', '62')), 'the gate rebased first');
    const builder = (ok('log', '62') as any[]).filter((e) => e.kind === 'finding' && e.to === 'builder');
    assert.deepEqual(builder.map((e) => [e.line, e.addressed]), [[10, false]]);
  });

  it('goes back to build when the build addressed the finding', () => {
    toReview(61, []);
    assert.equal(reviewRound(61, finding(10)).stage, 'build');
    assert.equal(build(61, 'a.ts:9-11\n'), 'review');
    assert.equal(reviewRound(61, finding(11)).stage, 'build');
  });
});
