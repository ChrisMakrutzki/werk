// Walk tests of jobs in their worktrees: config, dependencies, and the order of overlapping jobs.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { claudeProjectDir } from '../src/usage.js';
import { newJob } from '../src/types.js';
import { CLI, CONFIG, sharedRoot, walkHelpers } from './walk-harness.js';

let root: string;
const { fixture, werk, ok, write, issue, addIssue, toReview } = walkHelpers(() => root);
sharedRoot((r) => (root = r));

describe('from a job worktree', () => {
  let saved: string;
  let wt: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
  const from = (cwd: string | null, ...args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...(cwd === null ? ['-C', wt] : []), '--json', ...args], { cwd: cwd ?? undefined, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'claude') } });
    return { code: r.status, out: r.stdout, stderr: r.stderr };
  };
  before(() => {
    saved = root;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'werk-walk-wt-')));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    writeFileSync(join(root, '.gitignore'), '.werk/state/\nfixture/\nclaude/\n');
    git(root, 'init', '-q');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'init');
    wt = join(realpathSync(mkdtempSync(join(tmpdir(), 'werk-walk-wt-sibling-'))), 'w-#9');
    git(root, 'worktree', 'add', '-q', wt, '-b', 'fix/w-#9');
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
    addIssue(9, 'in_progress');
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    write(join(root, '.werk', 'state', '9.json'), {
      ...newJob(9), stage: 'build', branch: 'fix/w-#9', worktree: wt,
      intake: { verdict: 'accept', type: 'fix', slug: 'w', risk: 'low', flags: [] },
    });
  });
  after(() => {
    rmSync(join(wt, '..'), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    root = saved;
  });

  it('carries its own checked-in config, so the upward walk alone would stop there', () => {
    assert.ok(existsSync(join(wt, '.werk', 'config.toml')));
  });

  it('acts on the main checkout: started and report from the worktree', () => {
    const [build] = ok('next', '--only', '9');
    assert.equal(build.stage, 'build');
    assert.equal(build.cwd, wt);
    const started = from(wt, 'started', '9', '--session', 's1');
    assert.equal(started.code, 0, `${started.out} ${started.stderr}`);
    assert.equal(started.stderr, '');
    assert.ok((ok('log', '9') as any[]).some((e) => e.kind === 'started' && e.stage === 'build' && e.session === 's1'), 'the agent start is journaled');
    write(build.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    const reported = from(wt, 'report', '9');
    assert.equal(reported.code, 0, `${reported.out} ${reported.stderr}`);
    assert.equal(ok('status').find((j: any) => j.issue === 9).stage, 'gate');
  });

  it('finds job 9 from a subfolder of the worktree and with -C <worktree>', () => {
    mkdirSync(join(wt, 'sub'));
    for (const r of [from(join(wt, 'sub'), 'status'), from(null, 'status')]) {
      assert.equal(r.code, 0, r.stderr);
      assert.ok(JSON.parse(r.out).some((j: any) => j.issue === 9));
    }
  });
});

describe('started takes no Claude config dir', () => {
  let saved: string;
  const wt = () => join(root, 'wt');
  const started = () => (ok('log', '9') as any[]).filter((e) => e.kind === 'started');
  before(() => {
    saved = root;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'werk-walk-cdir-')));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
    mkdirSync(wt());
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    for (const n of [8, 9, 10]) addIssue(n, 'in_progress');
    const intake = { verdict: 'accept', type: 'fix', slug: 'w', risk: 'low', flags: [] };
    write(join(root, '.werk', 'state', '8.json'), { ...newJob(8), stage: 'intake' });
    write(join(root, '.werk', 'state', '9.json'), { ...newJob(9), stage: 'build', branch: 'fix/w-#9', worktree: wt(), intake });
    write(join(root, '.werk', 'state', '10.json'), { ...newJob(10), stage: 'review', branch: 'fix/w-#10', worktree: wt(), intake, review: { verdicts: {}, pending: ['code'] } });
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = saved;
  });

  it('exits 2 on --claude-dir like any unknown option, and journals nothing', () => {
    for (const n of ['8', '9', '10']) assert.equal(werk('started', n, '--claude-dir', join(root, 'x')).code, 2, `#${n}`);
    for (const n of ['8', '9', '10']) assert.equal((ok('log', n) as any[]).filter((e) => e.kind === 'started').length, 0, `#${n}`);
  });

  it('journals the session only and reads the build usage from the default Claude config dir', () => {
    ok('started', '9', '--session', 's');
    assert.deepEqual(started().map((e) => [e.session, e.claude_dir]), [['s', undefined]]);
    const project = claudeProjectDir(wt(), join(root, 'claude'));
    mkdirSync(project, { recursive: true });
    const line = (id: string, input: number) => JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id, usage: { input_tokens: input, output_tokens: 20 } } });
    writeFileSync(join(project, 's.jsonl'), `${line('m1', 100)}\n`);
    const [a] = ok('next', '--only', '9');
    write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B' });
    ok('report', '9');
    const report = (ok('log', '9') as any[]).filter((e) => e.kind === 'report').at(-1);
    assert.equal(report.usage.source, 'transcript');
    assert.equal(report.usage.tokens, 120);
  });
});

describe('dependencies', () => {
  let outer: string;
  const body = (n: number, text: string) => write(join(fixture(), 'issues', `${n}.json`), { ...issue(n), body: text });
  const waiting = (n: number) => (ok('log', String(n)) as any[]).filter((e) => e.kind === 'waiting');
  const logText = (n: number) => spawnSync(process.execPath, [CLI, '-C', root, 'log', String(n)], { encoding: 'utf8' }).stdout;

  before(() => {
    // Its own project, so the slots the earlier walks hold do not count.
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-deps-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });

  it('holds an issue back while its dependency is open, without a job, a slot or a second log line', () => {
    addIssue(51, 'in_progress');
    addIssue(50, 'ready');
    body(50, 'Depends on #51');
    assert.deepEqual(ok('next', '--only', '50'), []);
    assert.deepEqual(ok('status'), []);
    assert.equal(issue(50).status, 'ready');
    assert.deepEqual(issue(50).comments, []);
    assert.deepEqual(waiting(50).map((e) => e.on), [[51]]);
    assert.match(logText(50), /#50 {2}waiting on #51\n$/);
    assert.deepEqual(ok('next', '--only', '50'), []);
    assert.equal(waiting(50).length, 1);
  });

  it('claims it once the dependency is closed', () => {
    write(join(fixture(), 'issues', '51.json'), { ...issue(51), open: false });
    const [a] = ok('next', '--only', '50');
    assert.deepEqual([a.issue, a.stage], [50, 'intake']);
    assert.ok((ok('log', '50') as any[]).some((e) => e.kind === 'claimed'));
  });

  it('does not let a blocked issue use up a free slot', () => {
    addIssue(60, 'in_progress');
    addIssue(61, 'ready');
    body(61, 'Depends on #60');
    addIssue(62, 'ready');
    // #50 holds one of the two slots; #61 comes first in board order but is blocked.
    const actions = ok('next');
    assert.deepEqual(actions.map((a: any) => a.issue).sort(), [50, 62]);
    assert.equal(issue(61).status, 'ready');
  });

  it('holds an issue back on a dependency it cannot fetch, records the error and still claims others', () => {
    ok('drop', '62');
    addIssue(70, 'ready');
    body(70, 'depends on #999 and #51');
    addIssue(71, 'ready');
    const actions = ok('next');
    assert.deepEqual(actions.map((a: any) => a.issue), [50, 71]);
    const [w] = waiting(70);
    assert.deepEqual(w.on, [999]);
    assert.match(w.error, /#999/);
    assert.match(logText(70), /waiting on #999: .*#999/);
  });

  it('FixtureSource.ready() drops closed issues', async () => {
    addIssue(80, 'ready');
    addIssue(81, 'ready');
    write(join(fixture(), 'issues', '81.json'), { ...issue(81), open: false });
    const { FixtureSource } = await import('../src/fixture.js');
    assert.ok(!(await new FixtureSource(fixture()).ready()).some((i) => i.number === 81));
    assert.ok((await new FixtureSource(fixture()).ready()).some((i) => i.number === 80));
  });
});

describe('limits.awaiting_review', () => {
  let outer: string;
  const text = (...args: string[]) => spawnSync(process.execPath, [CLI, '-C', root, ...args], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'claude') } }).stdout;

  before(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-cap-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), `${CONFIG}\n[limits]\nawaiting_review = 2\n`);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'prs'), { recursive: true });
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    for (const n of [12, 15]) {
      addIssue(n, 'ready_to_merge');
      write(join(fixture(), 'prs', `${n}00.json`), { number: n * 100, branch: `fix/x-#${n}`, title: 't', body: 'b', draft: false, state: 'open', checks: 'pending' });
      write(join(root, '.werk', 'state', `${n}.json`), {
        ...newJob(n), stage: 'ready-to-merge', prText: { pr_title: 'T', pr_body: 'B.' }, branch: `fix/x-#${n}`, worktree: join(fixture(), 'worktrees', `w-#${n}`), pr: { number: n * 100, url: 'u' },
        intake: { verdict: 'accept', type: 'fix', slug: 'x', risk: 'high', flags: [] },
      });
    }
    addIssue(20, 'ready');
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });

  it('holds the claim, says so in status and the log, and keeps status --json an array', () => {
    ok('next');
    assert.equal(issue(20).status, 'ready');
    assert.ok(Array.isArray(ok('status')));
    assert.match(text('status').trimEnd(), /\nclaiming paused: 2 PRs wait for a person \(#12, #15\), limits\.awaiting_review = 2$/);
    assert.match(text('log', '20'), /waiting on #12, #15: limits\.awaiting_review \(2\) reached, PRs wait for a person/);
  });
});

describe('findings outside the diff do not block', () => {
  const entries = (n: number) => ok('log', String(n)) as any[];
  const outsideFindings = (n: number) => entries(n).filter((e) => e.kind === 'finding' && e.outside_diff);
  const prComments = (n: number) => {
    const pr = ok('status').find((j: any) => j.issue === n).pr.number;
    return JSON.parse(readFileSync(join(fixture(), 'prs', `${pr}.json`), 'utf8')).comments as string[];
  };
  const ranges = (n: number, text: string) => {
    mkdirSync(join(fixture(), 'diff-ranges'), { recursive: true });
    writeFileSync(join(fixture(), 'diff-ranges', `${n}.txt`), text);
  };
  const review = (n: number, findings: { file: string; line: number; severity: 'must' | 'should'; summary: string }[]) => {
    const [code] = ok('next', '--only', String(n));
    write(code.result_file, { verdict: findings.some((f) => f.severity === 'must') ? 'changes' : 'approve', findings });
    return ok('report', String(n), '--reviewer', 'code');
  };
  const state = (n: number) => JSON.parse(readFileSync(join(root, '.werk', 'state', `${n}.json`), 'utf8'));
  // Jobs count against the concurrency limit until they end.
  afterEach(() => {
    for (const n of [90, 91, 92, 93, 94, 95, 96, 97]) if (existsSync(join(root, '.werk', 'state', `${n}.json`))) werk('drop', String(n));
  });

  it('a must on an unchanged line counts as approve: ready to merge, on the PR with the marker', () => {
    toReview(90, []);
    ranges(90, 'a.ts:10-12\n');
    assert.equal(review(90, [{ file: 'a.ts', line: 40, severity: 'must', summary: 'far away' }]).stage, 'ready-to-merge');
    assert.deepEqual(prComments(90).filter((c) => c.includes('outside the diff')), ['**werk** · review `code`: outside the diff (does not block)\n\n- [must] a.ts:40: far away']);
    const f = entries(90).filter((e) => e.kind === 'finding');
    assert.equal(f.length, 1);
    assert.deepEqual([f[0].to, f[0].outside_diff, f[0].severity], ['pr', true, 'must']);
    assert.equal(state(90).review.verdicts.code, 'approve');
    assert.equal(state(90).review.findings, undefined);
    assert.deepEqual(ok('status').find((j: any) => j.issue === 90).findings, [{ reviewer: 'code', severity: 'must', file: 'a.ts', line: 40, summary: 'far away', outside_diff: true }]);
    assert.match(spawnSync(process.execPath, [CLI, '-C', root, 'log', '90'], { encoding: 'utf8' }).stdout, /a\.ts:40 \(code\): far away → on the PR \(outside the diff\)$/m);
  });

  it('a file the branch did not touch is outside', () => {
    toReview(91, []);
    ranges(91, 'a.ts:10-12\n');
    assert.equal(review(91, [{ file: 'b.ts', line: 11, severity: 'must', summary: 'other file' }]).stage, 'ready-to-merge');
    assert.equal(outsideFindings(91).length, 1);
  });

  it('a must inside a changed hunk still blocks; the outside finding of the same review goes to the PR only', () => {
    toReview(92, []);
    ranges(92, 'a.ts:10-12\n');
    const r = review(92, [
      { file: 'a.ts', line: 11, severity: 'must', summary: 'in the hunk' },
      { file: 'a.ts', line: 40, severity: 'must', summary: 'far away' },
    ]);
    assert.equal(r.stage, 'build');
    assert.deepEqual(state(92).feedback.findings.map((f: any) => f.summary), ['in the hunk']);
    assert.deepEqual(state(92).review.answering.findings.map((f: any) => f.summary), ['in the hunk']);
    assert.equal(state(92).review.verdicts.code, 'changes');
    assert.equal(prComments(92).filter((c) => c.includes('outside the diff')).length, 1);
    assert.match(prComments(92).find((c) => c.includes('outside the diff'))!, /a\.ts:40: far away/);
    const [build] = ok('next', '--only', '92');
    const prompt = readFileSync(build.prompt_file, 'utf8');
    assert.match(prompt, /in the hunk/);
    assert.doesNotMatch(prompt, /far away/);
    assert.equal(entries(92).filter((e) => e.kind === 'finding').length, 1, 'the in-diff finding is journaled at the gate pass, the outside one at the report');
    assert.equal(outsideFindings(92).length, 1);
    assert.deepEqual(ok('status').find((j: any) => j.issue === 92).findings, [{ reviewer: 'code', severity: 'must', file: 'a.ts', line: 40, summary: 'far away', outside_diff: true }]);
  });

  it('status lists a blocking approve\'s inside and outside findings, the outside one marked', () => {
    toReview(97, []);
    ranges(97, 'a.ts:10-12\n');
    const r = review(97, [
      { file: 'a.ts', line: 11, severity: 'should', summary: 'in the hunk' },
      { file: 'a.ts', line: 40, severity: 'should', summary: 'far away' },
    ]);
    assert.equal(r.stage, 'ready-to-merge');
    assert.deepEqual(ok('status').find((j: any) => j.issue === 97).findings, [
      { reviewer: 'code', severity: 'should', file: 'a.ts', line: 11, summary: 'in the hunk' },
      { reviewer: 'code', severity: 'should', file: 'a.ts', line: 40, summary: 'far away', outside_diff: true },
    ]);
    const text = spawnSync(process.execPath, [CLI, '-C', root, 'status'], { encoding: 'utf8' }).stdout;
    assert.match(text, /^ {2}finding \[should\] a\.ts:11 \(code\): in the hunk$/m);
    assert.match(text, /^ {2}finding \[should\] a\.ts:40 \(code, outside the diff\): far away$/m);
  });

  it('three lines of slack count as in the diff, four do not', () => {
    toReview(93, []);
    ranges(93, 'a.ts:10-12\n');
    assert.equal(review(93, [{ file: 'a.ts', line: 15, severity: 'must', summary: 'near' }]).stage, 'build');
    ok('drop', '93');
    toReview(94, []);
    ranges(94, 'a.ts:10-12\n');
    assert.equal(review(94, [{ file: 'a.ts', line: 16, severity: 'must', summary: 'too far' }]).stage, 'ready-to-merge');
  });

  it('a check reviewer failure with no file still blocks while ranges are present', () => {
    toReview(95, ['checks']);
    writeFileSync(join(ok('status').find((j: any) => j.issue === 95).worktree, 'axe-fail'), '');
    ranges(95, 'a.ts:10-12\n');
    const [code] = ok('next', '--only', '95');
    write(code.result_file, { verdict: 'approve', findings: [] });
    ok('report', '95', '--reviewer', 'code');
    assert.equal(werk('check', '95', '--reviewer', 'size').out.stage, 'review');
    assert.equal(werk('check', '95', '--reviewer', 'axe').out.stage, 'build');
    assert.equal(outsideFindings(95).length, 0);
  });

  it('without a diff-ranges file nothing is split', () => {
    toReview(96, []);
    assert.equal(review(96, [{ file: 'a.ts', line: 40, severity: 'must', summary: 'anywhere' }]).stage, 'build');
    assert.equal(outsideFindings(96).length, 0);
  });
});

describe('overlapping jobs are built one after the other', () => {
  let outer: string;
  const statusOf = (n: number) => ok('status', '--all').find((j: any) => j.issue === n);
  const waiting = (n: number) => (ok('log', String(n)) as any[]).filter((e) => e.kind === 'waiting');

  beforeEach(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-overlap-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG.replace('concurrency = 2', 'concurrency = 3'));
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });

  /** Takes issue `n` through intake and spec; `files` goes in the spec result. Returns the stage it ends in. */
  function specced(n: number, files?: string[]): string {
    addIssue(n, 'ready');
    const [i] = ok('next', '--only', String(n));
    write(i.result_file, { verdict: 'accept', type: 'feature', slug: `s${n}`, risk: 'low', flags: [] });
    ok('report', String(n));
    const [s] = ok('next', '--only', String(n));
    write(s.result_file, { spec_markdown: `# Spec ${n}`, ...(files ? { files } : {}) });
    return ok('report', String(n)).stage;
  }

  /** Ends job `n` the way a merged PR does. */
  function merge(n: number) {
    const state = join(root, '.werk', 'state', `${n}.json`);
    write(state, { ...JSON.parse(readFileSync(state, 'utf8')), stage: 'ready-to-merge', pr: { number: 9000 + n, url: `fixture://pr/${9000 + n}` } });
    write(join(fixture(), 'prs', `${9000 + n}.json`), { number: 9000 + n, branch: `feature/s${n}-#${n}`, title: 't', body: 'b', draft: false, state: 'merged', checks: 'passing' });
    ok('next', '--only', String(n));
    assert.equal(statusOf(n).stage, 'done');
  }

  const buildActions = () => (ok('next') as any[]).filter((a) => a.stage === 'build').map((a) => a.issue);

  it('holds the later job until the earlier one is merged, while a job without overlap builds', () => {
    mkdirSync(join(fixture(), 'prs'), { recursive: true });
    specced(301, ['src/a.ts']);
    specced(302, ['./src/a.ts', 'README.md']);
    specced(303, ['src/c.ts']);
    assert.deepEqual(ok('status').map((j: any) => [j.issue, j.stage]), [[301, 'build'], [302, 'build'], [303, 'build']]);
    assert.ok(statusOf(301).worktree && statusOf(303).worktree);
    assert.equal(statusOf(302).worktree, null);
    assert.equal(issue(302).status, 'in_progress');
    assert.deepEqual(buildActions(), [301, 303]);
    assert.deepEqual(buildActions(), [301, 303]);
    assert.equal(statusOf(302).waiting_on, 'slot');
    assert.equal(statusOf(302).waiting_for, '#301 to merge first (overlapping files: src/a.ts)');
    assert.match(issue(302).sticky, /Waiting for: #301 to merge first/);
    assert.deepEqual(waiting(302).map((e) => [e.on, e.files]), [[[301], ['src/a.ts']]]);
    assert.match(spawnSync(process.execPath, [CLI, '-C', root, 'log', '302'], { encoding: 'utf8' }).stdout, /#302 {2}waiting on #301: overlapping files src\/a\.ts\n/);
    const before = readFileSync(join(root, '.werk', 'state', '302.json'), 'utf8');
    for (const args of [['agent', '302'], ['report', '302']]) {
      const r = werk(...args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.out.error, /build has not started.*#301/);
    }
    assert.equal(readFileSync(join(root, '.werk', 'state', '302.json'), 'utf8'), before);

    merge(301);
    const actions = ok('next').filter((a: any) => a.stage === 'build');
    assert.deepEqual(actions.map((a: any) => a.issue), [302, 303]);
    assert.ok(statusOf(302).worktree);
    assert.equal(statusOf(302).waiting_for, 'the agent');
    assert.equal(waiting(302).length, 1);
  });

  /** Job 341 (A) in needs-human after failing checks, reached through build, gate, review and `next`, with its PR in `prState`, and job 342 (B) held behind it on overlapping files. Returns 341's PR number. */
  function parked(prState: 'open' | 'merged' | 'closed'): number {
    mkdirSync(join(fixture(), 'prs'), { recursive: true });
    writeFileSync(join(root, '.werk', 'config.local.toml'), '[merge]\nauto = "always"\n');
    specced(341, ['src/a.ts']);
    specced(342, ['src/a.ts']);
    const [build, ...others] = (ok('next') as any[]).filter((a) => a.stage === 'build');
    assert.deepEqual([build.issue, ...others.map((a) => a.issue)], [341]);
    write(build.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    ok('report', '341');
    assert.equal(ok('gate', '341').stage, 'review');
    const [review] = ok('next', '--only', '341');
    assert.equal(review.reviewer, 'code');
    write(review.result_file, { verdict: 'approve', findings: [] });
    assert.equal(ok('report', '341', '--reviewer', 'code').stage, 'ready-to-merge');
    const number: number = JSON.parse(readFileSync(join(root, '.werk', 'state', '341.json'), 'utf8')).pr.number;
    const prFile = join(fixture(), 'prs', `${number}.json`);
    const pr = (fields: object) => write(prFile, { ...JSON.parse(readFileSync(prFile, 'utf8')), ...fields });
    pr({ checks: 'failing' });
    assert.equal(ok('next', '--only', '341').length, 0);
    const a = statusOf(341);
    assert.equal(a.stage, 'needs-human');
    assert.match(a.waiting_for, new RegExp(`PR #${number} cannot auto-merge: checks failed: ci`));
    assert.equal(issue(341).status, 'needs_human');
    assert.deepEqual(transitions(341, 'checks-failed').map((e: any) => [e.from, e.to]), [['ready-to-merge', 'needs-human']]);
    pr({ state: prState });
    assert.equal(statusOf(342).waiting_for, '#341 to merge first (overlapping files: src/a.ts)');
    return number;
  }

  const transitions = (n: number, event: string) => ok('log', String(n)).filter((e: any) => e.kind === 'transition' && e.event === event);

  it('a needs-human job whose PR a person merged ends done, and releases the job held behind it', () => {
    parked('merged');
    assert.equal(issue(341).status, 'needs_human');
    const worktree = statusOf(341).worktree;
    assert.ok(worktree);
    ok('next');
    const a = ok('status', '--all').find((j: any) => j.issue === 341);
    assert.equal(a.stage, 'done');
    assert.equal(a.worktree, null);
    assert.ok(!existsSync(worktree));
    assert.equal(issue(341).status, 'done');
    assert.deepEqual(transitions(341, 'merged').map((e: any) => [e.from, e.to]), [['needs-human', 'done']]);
    assert.deepEqual(buildActions(), [342]);
  });

  it('a needs-human job whose PR was closed unmerged keeps its place, and journals the closing once', () => {
    const number = parked('closed');
    ok('next');
    for (let i = 0; i < 2; i++) {
      const a = statusOf(341);
      assert.equal(a.stage, 'needs-human');
      assert.match(a.waiting_for, new RegExp(`PR #${number} was closed without merging; reopen it and resume, or drop the job`));
      assert.ok(a.worktree);
      assert.equal(JSON.parse(readFileSync(join(root, '.werk', 'state', '341.json'), 'utf8')).left, 'ready-to-merge');
      assert.equal(issue(341).status, 'needs_human');
      assert.equal(statusOf(342).waiting_for, '#341 to merge first (overlapping files: src/a.ts)');
      ok('next');
    }
    assert.deepEqual(transitions(341, 'closed').map((e: any) => [e.from, e.to]), [['needs-human', 'needs-human']]);
  });

  it('a needs-human job whose PR is open is left alone', () => {
    parked('open');
    const state = join(root, '.werk', 'state', '341.json');
    const before = readFileSync(state, 'utf8');
    const log = JSON.stringify(ok('log', '341'));
    ok('next');
    assert.equal(readFileSync(state, 'utf8'), before);
    assert.equal(JSON.stringify(ok('log', '341')), log);
    assert.equal(issue(341).status, 'needs_human');
  });

  it('builds all of them at once with serialize_overlapping = false, and releases a job held before', () => {
    specced(311, ['src/a.ts']);
    specced(312, ['src/a.ts']);
    assert.equal(statusOf(312).worktree, null);
    writeFileSync(join(root, '.werk', 'config.local.toml'), '[limits]\nserialize_overlapping = false\n');
    assert.deepEqual(buildActions(), [311, 312]);
    assert.ok(statusOf(312).worktree);
    assert.equal(specced(313, ['src/a.ts']), 'build');
    assert.ok(statusOf(313).worktree);
  });

  it('a held job takes no slot', () => {
    writeFileSync(join(root, '.werk', 'config.local.toml'), 'concurrency = 2\n');
    specced(321, ['src/a.ts']);
    specced(322, ['src/a.ts']);
    addIssue(323, 'ready');
    const actions = ok('next');
    assert.deepEqual(actions.map((a: any) => [a.issue, a.stage]), [[321, 'build'], [323, 'intake']]);
  });

  it('releases overlapping held jobs one at a time, lowest issue first', () => {
    specced(331, ['src/a.ts']);
    specced(332, ['src/a.ts', 'x']);
    specced(333, ['src/a.ts', 'x']);
    assert.deepEqual(buildActions(), [331]);
    assert.equal(statusOf(333).waiting_for, '#331 to merge first (overlapping files: src/a.ts)');
    mkdirSync(join(fixture(), 'prs'), { recursive: true });
    merge(331);
    assert.deepEqual(buildActions(), [332]);
    assert.equal(statusOf(333).waiting_for, '#332 to merge first (overlapping files: src/a.ts, x)');
    assert.deepEqual(waiting(333).map((e) => e.on), [[331], [332]]);
    merge(332);
    assert.deepEqual(buildActions(), [333]);
  });

  it('a held job without blockers waits for a free slot', () => {
    writeFileSync(join(root, '.werk', 'config.local.toml'), 'concurrency = 2\n');
    mkdirSync(join(fixture(), 'prs'), { recursive: true });
    specced(341, ['src/a.ts']);
    specced(342, ['src/a.ts']);
    specced(343);
    merge(341);
    assert.equal(specced(344), 'build');
    ok('next', '--only', '342');
    assert.equal(statusOf(342).worktree, null);
    assert.equal(statusOf(342).waiting_for, 'a free slot');
    merge(343);
    assert.deepEqual(buildActions(), [342, 344]);
  });
});
