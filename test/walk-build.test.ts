// Walk tests of the build stage: prompts, carried commits, resume and planted symlinks.

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { CONFIG, sharedRoot, walkHelpers } from './walk-harness.js';

let root: string;
const { fixture, werk, ok, write, issue, addIssue, toReview } = walkHelpers(() => root);
sharedRoot((r) => (root = r));

describe('answered build prompt', () => {
  let outer: string;
  const stage = (n: number) => ok('status', '--all').find((j: any) => j.issue === n).stage;
  /** Takes an issue to build with `feedback` as the return it works from, has the builder stop with a question, and resumes it with an answer; returns the build prompt. */
  function answered(n: number, feedback: object) {
    addIssue(n, 'ready');
    const [intake] = ok('next', '--only', String(n));
    write(intake.result_file, { verdict: 'accept', type: 'fix', slug: `answered-${n}`, risk: 'low', flags: [] });
    ok('report', String(n));
    const [spec] = ok('next', '--only', String(n));
    write(spec.result_file, { spec_markdown: '# Spec' });
    ok('report', String(n));
    const [build] = ok('next', '--only', String(n));
    const stateFile = join(root, '.werk', 'state', `${n}.json`);
    write(stateFile, { ...JSON.parse(readFileSync(stateFile, 'utf8')), feedback });
    write(build.result_file, { verdict: 'blocked', message: 'Postgres or SQLite?' });
    ok('report', String(n));
    assert.equal(stage(n), 'needs-human');
    ok('resume', String(n), '--answer', 'SQLite, please');
    const [again] = ok('next', '--only', String(n));
    assert.equal(again.return, 'answer');
    return readFileSync(again.prompt_file, 'utf8');
  }

  before(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-answered-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });

  it('holds the question, the answer and the review findings the builder was working from', () => {
    const prompt = answered(95, { kind: 'review', findings: [{ file: 'src/db.ts', line: 3, severity: 'must', summary: 'close the handle', reviewer: 'code' }] });
    assert.match(prompt, /Postgres or SQLite\?/);
    assert.match(prompt, /The answer: SQLite, please/);
    assert.match(prompt, /<findings>[\s\S]*\[must\] src\/db\.ts:3 \(code\): close the handle/);
    assert.ok(prompt.indexOf('The answer:') < prompt.indexOf('What you were working from'), 'the answer comes first');
    assert.equal(prompt.split('Commits so far on the branch').length - 1, 1);
  });

  it('holds the answer and the gate log after a gate return', () => {
    const prompt = answered(96, { kind: 'gate', log: 'boom in the check' });
    assert.match(prompt, /The answer: SQLite, please/);
    assert.match(prompt, /<gate-log>[\s\S]*boom in the check/);
    assert.equal(prompt.split('Commits so far on the branch').length - 1, 1);
  });
});

describe('carried commits', () => {
  let outer: string;
  const carriedFile = (n: number) => join(fixture(), 'carried', `${n}.txt`);
  const pushes = () => (existsSync(join(fixture(), 'pushes.log')) ? readFileSync(join(fixture(), 'pushes.log'), 'utf8') : '');
  const stage = (n: number) => ok('status', '--all').find((j: any) => j.issue === n).stage;

  /** Takes an issue to build, returning its build action. */
  function toBuild(n: number, slug: string) {
    addIssue(n, 'ready');
    const [intake] = ok('next', '--only', String(n));
    write(intake.result_file, { verdict: 'accept', type: 'fix', slug, risk: 'low', flags: [] });
    ok('report', String(n));
    const [spec] = ok('next', '--only', String(n));
    write(spec.result_file, { spec_markdown: '# Spec' });
    ok('report', String(n));
    const [build] = ok('next', '--only', String(n));
    return build;
  }
  function built(a: any) {
    write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    ok('report', String(a.issue));
  }

  before(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-carried-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'carried'));
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });

  it('the build prompt names the base branch', () => {
    const a = toBuild(80, 'first');
    assert.match(readFileSync(a.prompt_file, 'utf8'), /starts from `main` and stays based on it only/);
  });

  it('a passing gate that carries an unfinished job goes back to build, with no push and no PR', () => {
    const b = toBuild(81, 'second');
    built(b);
    const first = JSON.parse(readFileSync(join(root, '.werk', 'state', '80.json'), 'utf8'));
    writeFileSync(carriedFile(81), `${first.branch}\n`);
    const g = werk('gate', '81');
    assert.equal(g.code, 1);
    assert.equal(g.out.pass, false);
    assert.deepEqual(g.out.carried, [{ issue: 80, branch: first.branch }]);
    assert.equal(g.out.stage, 'build');
    assert.equal(pushes().includes('second'), false);
    assert.equal(existsSync(join(fixture(), 'prs')), false);
    assert.equal(ok('status').find((j: any) => j.issue === 81).counters.gate_attempts, 1);
    assert.deepEqual((ok('log', '81') as any[]).filter((e) => e.kind === 'gate').at(-1).carried, [80]);
    const [a] = ok('next', '--only', '81');
    const prompt = readFileSync(a.prompt_file, 'utf8');
    assert.match(prompt, /#80/);
    assert.ok(prompt.includes(first.branch));
    assert.match(prompt, /rebase/);
    assert.match(prompt, /<\/commits>\s*Last step[^]*write the result file[^]*`done`[^]*`blocked`[^]*then stop/i);
    assert.match(prompt, /Last step[^]*werk removed your previous result file, so write the result file again/);
    rmSync(carriedFile(81));
    built(a);
    assert.equal(ok('gate', '81').stage, 'review');
    assert.ok(existsSync(join(fixture(), 'prs', '1000.json')));
  });

  it('a job that is done is not counted', () => {
    const p = join(root, '.werk', 'state', '80.json');
    const state = JSON.parse(readFileSync(p, 'utf8'));
    write(p, { ...state, stage: 'done' });
    const c = toBuild(82, 'third');
    built(c);
    writeFileSync(carriedFile(82), `${state.branch}\n`);
    assert.equal(ok('gate', '82').stage, 'review');
  });
});

describe('needs-human resume', () => {
  let saved: string;
  const stateFile = () => join(root, '.werk', 'state', '30.json');
  const setStatus = (status: string) => write(join(fixture(), 'issues', '30.json'), { ...issue(30), status });

  before(() => {
    saved = root;
    root = mkdtempSync(join(tmpdir(), 'werk-walk-resume-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
    addIssue(30, 'ready');
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = saved;
  });

  /** A job in build, blocked → needs-human; the stale blocked result stays on disk. */
  function blockedInBuild() {
    let [a] = ok('next', '--only', '30');
    if (a.stage === 'intake') {
      write(a.result_file, { verdict: 'accept', type: 'fix', slug: 'resume', risk: 'low', flags: [] });
      ok('report', '30');
      [a] = ok('next', '--only', '30');
      write(a.result_file, { spec_markdown: '# Resume' });
      ok('report', '30');
      [a] = ok('next', '--only', '30');
    }
    assert.equal(a.stage, 'build');
    write(a.result_file, { verdict: 'blocked', message: 'need a decision' });
    assert.equal(ok('report', '30').stage, 'needs-human');
    return a;
  }

  it('moving the card to ready resumes a needs-human job, without restarting it', () => {
    const a = blockedInBuild();
    assert.equal(issue(30).status, 'needs_human');
    assert.deepEqual(ok('next', '--only', '30'), []);
    const waiting = ok('status').find((j: any) => j.issue === 30).waiting_for;
    assert.match(waiting, /`werk resume 30` or the card moved back to ready \(need a decision/);
    setStatus('ready');
    const [b] = ok('next', '--only', '30');
    assert.equal(b.stage, 'build');
    assert.equal(b.worktree, a.worktree);
    assert.equal(ok('status').find((j: any) => j.issue === 30).stage, 'build');
    const log = ok('log', '30') as any[];
    assert.equal(log.filter((e) => e.kind === 'claimed').length, 1);
    assert.equal(log.filter((e) => e.kind === 'transition').at(-1).event, 'resume');
    assert.equal(issue(30).status, 'in_progress');
    assert.ok(!existsSync(b.result_file), 'the stale blocked result is gone');
  });

  it('only the ready status resumes', () => {
    const [a] = ok('next', '--only', '30');
    write(a.result_file, { verdict: 'blocked', message: 'again' });
    ok('report', '30');
    setStatus('in_progress');
    assert.deepEqual(ok('next', '--only', '30'), []);
    assert.equal(ok('status').find((j: any) => j.issue === 30).stage, 'needs-human');
  });

  it('resume keeps a result written while waiting, and drops an older one', () => {
    // Still needs-human from the test before; its blocked result predates the transition.
    const file = join(JSON.parse(readFileSync(stateFile(), 'utf8')).worktree, '.werk-job', 'build.result.json');
    assert.ok(existsSync(file));
    ok('resume', '30');
    assert.ok(!existsSync(file), 'stale result dropped');
    const [a] = ok('next', '--only', '30');
    write(a.result_file, { verdict: 'blocked', message: 'third' });
    ok('report', '30');
    // The builder finishes while the job waits: a result after the transition.
    const state = JSON.parse(readFileSync(stateFile(), 'utf8'));
    write(stateFile(), { ...state, updated: new Date(Date.now() - 60_000).toISOString() });
    write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B' });
    assert.equal(ok('resume', '30').stage, 'build');
    assert.ok(existsSync(a.result_file), 'fresh result kept');
    const [b] = ok('next', '--only', '30');
    assert.equal(b.result_file, a.result_file);
    assert.equal(ok('report', '30').stage, 'gate');
  });
});

describe('the prompt of a started agent action', () => {
  let saved: string;
  let victimDir: string;
  let victim: string;
  const PRECIOUS = 'precious\n';
  const untouched = () => assert.equal(readFileSync(victim, 'utf8'), PRECIOUS);
  const stageOf = (n: number): string => ok('status').find((j: any) => j.issue === n).stage;

  before(() => {
    saved = root;
    root = mkdtempSync(join(tmpdir(), 'werk-walk-prompt-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG.replace('concurrency = 2', 'concurrency = 20'));
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = saved;
  });
  beforeEach(() => {
    victimDir = mkdtempSync(join(tmpdir(), 'werk-victim-'));
    victim = join(victimDir, 'victim');
    writeFileSync(victim, PRECIOUS);
  });
  afterEach(() => rmSync(victimDir, { recursive: true, force: true }));

  /** Claims issue `n` and walks it to its build action. */
  function toBuild(n: number) {
    addIssue(n, 'ready');
    let [a] = ok('next', '--only', String(n));
    write(a.result_file, { verdict: 'accept', type: 'fix', slug: 'prompt', risk: 'low', flags: [] });
    ok('report', String(n));
    [a] = ok('next', '--only', String(n));
    write(a.result_file, { spec_markdown: '# Spec\n\nThe spec.' });
    ok('report', String(n));
    [a] = ok('next', '--only', String(n));
    assert.equal(a.stage, 'build');
    return a;
  }

  /** Replaces the file with a link to the victim. */
  const swap = (file: string) => {
    rmSync(file, { force: true });
    symlinkSync(victim, file);
  };

  it('is left alone by next while the agent runs', () => {
    const a = toBuild(43);
    ok('started', '43');
    appendFileSync(a.prompt_file, 'marker\n');
    const [b, ...rest] = ok('next', '--only', '43');
    assert.equal(rest.length, 0);
    assert.equal(b.stage, 'build');
    assert.equal(b.prompt_file, a.prompt_file);
    assert.equal(b.result_file, a.result_file);
    assert.match(readFileSync(a.prompt_file, 'utf8'), /marker\n$/);
  });

  it('is given up by next when the journal says the agent runs and the prompt is a link', () => {
    const a = toBuild(44);
    ok('started', '44');
    swap(a.prompt_file);
    assert.deepEqual(ok('next', '--only', '44'), []);
    assert.ok((ok('log', '44') as any[]).some((e) => e.kind === 'abandoned' && e.stage === 'build'));
    assert.equal(stageOf(44), 'needs-human');
    const moved = (ok('log', '44') as any[]).filter((e) => e.kind === 'transition').at(-1);
    assert.equal(moved.event, 'stopped');
    assert.ok(moved.reason.includes(`${a.prompt_file} is not a regular file`), moved.reason);
    assert.ok(lstatSync(a.prompt_file).isSymbolicLink());
    untouched();
  });

  for (const whole of [false, true]) {
    it(`does not count another reviewer's linked prompt in a ${whole ? 'whole-round' : 'reviewer'} report`, () => {
      const n = whole ? 46 : 45;
      toReview(n, ['security']);
      const actions = ok('next', '--only', String(n));
      const code = actions.find((x: any) => x.reviewer === 'code');
      const security = actions.find((x: any) => x.reviewer === 'security');
      ok('started', String(n), '--reviewer', 'code');
      ok('started', String(n), '--reviewer', 'security');
      swap(security.prompt_file);
      write(security.result_file, { verdict: 'approve', findings: [] });
      write(code.result_file, { verdict: 'approve', findings: [] });
      const r = ok('report', String(n), ...(whole ? [] : ['--reviewer', 'code']));
      assert.deepEqual(r.waiting_for, ['security']);
      assert.equal(r.stage, 'review');
      const log = ok('log', String(n)) as any[];
      assert.ok(log.some((e) => e.kind === 'abandoned' && e.stage === 'review' && e.reviewer === 'security'));
      const rep = log.filter((e) => e.kind === 'report').at(-1);
      assert.equal(rep.valid, true);
      assert.deepEqual(rep.waiting_for, ['security']);
      assert.ok(!log.some((e) => e.kind === 'transition' && e.from === 'review'));
      assert.equal(stageOf(n), 'review');
      assert.ok(lstatSync(security.prompt_file).isSymbolicLink());
      untouched();
      assert.deepEqual(ok('next', '--only', String(n)), []);
      assert.equal(stageOf(n), 'needs-human');
      untouched();
    });
  }

  it('is refused by report, and next gives the job up', () => {
    const a = toBuild(40);
    ok('started', '40');
    swap(a.prompt_file);
    write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    const r = werk('report', '40');
    assert.equal(r.code, 1);
    const message = `${r.out.error ?? ''}${r.stderr}`;
    assert.ok(message.includes(`${a.prompt_file} is not a regular file`), message);
    assert.ok((ok('log', '40') as any[]).some((e) => e.kind === 'abandoned' && e.stage === 'build'));
    assert.equal(stageOf(40), 'build');
    assert.ok(lstatSync(a.prompt_file).isSymbolicLink());
    untouched();

    assert.deepEqual(ok('next', '--only', '40'), []);
    assert.equal(stageOf(40), 'needs-human');
    const moved = (ok('log', '40') as any[]).filter((e) => e.kind === 'transition').at(-1);
    assert.equal(moved.event, 'stopped');
    assert.ok(moved.reason.includes(`${a.prompt_file} is not a regular file`), moved.reason);
    assert.ok(lstatSync(a.prompt_file).isSymbolicLink());
    untouched();

    rmSync(a.prompt_file);
    assert.equal(ok('resume', '40').stage, 'build');
    const [c] = ok('next', '--only', '40');
    assert.equal(c.stage, 'build');
    assert.ok(lstatSync(c.prompt_file).isFile());
    untouched();
  });

  it('is written again when the stage ran again, and given up when it is a link by then', () => {
    const a = toBuild(41);
    const b = toBuild(42);
    for (const [n, x] of [[41, a], [42, b]] as const) {
      ok('started', String(n));
      write(x.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
      assert.equal(ok('report', String(n)).stage, 'gate');
      writeFileSync(join(x.worktree, 'fail'), '');
      assert.equal(werk('gate', String(n)).out.stage, 'build');
      rmSync(join(x.worktree, 'fail'));
    }
    swap(b.prompt_file);
    const actions = ok('next');
    const again = actions.find((x: any) => x.issue === 41);
    assert.equal(again.return, 'gate');
    assert.ok(lstatSync(again.prompt_file).isFile());
    assert.match(readFileSync(again.prompt_file, 'utf8'), /This is a return[\s\S]*<gate-log>/);
    assert.ok(!actions.some((x: any) => x.issue === 42));
    assert.equal(stageOf(41), 'build');
    assert.equal(stageOf(42), 'needs-human');
    assert.ok(lstatSync(b.prompt_file).isSymbolicLink());
    untouched();
  });
});

describe('approving reviewers rerun when the build touched their findings', () => {
  let outer: string;
  const state = (n: number) => JSON.parse(readFileSync(join(root, '.werk', 'state', `${n}.json`), 'utf8'));
  const reviewers = (n: number) => (ok('next', '--only', String(n)) as any[]).map((a) => a.reviewer).sort();
  // Round 1: code asks for changes on a.ts:10, security approves with a should on b.ts:40.
  const roundOne = (n: number) => {
    toReview(n, ['security']);
    const actions = ok('next', '--only', String(n)) as any[];
    const result = (r: string) =>
      r === 'code'
        ? { verdict: 'changes', findings: [{ file: 'a.ts', line: 10, severity: 'must', summary: 'bug' }] }
        : { verdict: 'approve', findings: [{ file: 'b.ts', line: 40, severity: 'should', summary: 'rename' }] };
    for (const a of actions) ok('started', String(n), '--reviewer', a.reviewer);
    for (const a of actions) {
      write(a.result_file, result(a.reviewer));
      ok('report', String(n), '--reviewer', a.reviewer);
    }
    assert.equal(state(n).stage, 'build');
  };
  const build = (n: number, ranges: string) => {
    const [b] = ok('next', '--only', String(n));
    write(b.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    ok('report', String(n));
    writeFileSync(join(fixture(), 'ranges', `${n}.txt`), ranges);
    return ok('gate', String(n)).stage;
  };
  const transitionReviewers = (n: number) => (ok('log', String(n)) as any[]).filter((e) => e.kind === 'transition' && e.to === 'review').at(-1).reviewers;

  before(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-rerun-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'ranges'), { recursive: true });
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });

  it('reruns both reviewers when the build touched both findings', () => {
    roundOne(70);
    assert.equal(build(70, 'a.ts:9-11\nb.ts:39-41\n'), 'review');
    assert.deepEqual(reviewers(70), ['code', 'security']);
    assert.match(String(transitionReviewers(70)), /code[\s\S]*security/);
    ok('drop', '70');
  });

  it('reruns only code when the build touched only its lines', () => {
    roundOne(71);
    assert.equal(build(71, 'a.ts:9-11\n'), 'review');
    assert.deepEqual(reviewers(71), ['code']);
    ok('drop', '71');
  });

  it('after a conflict, every reviewer with a verdict reviews the resolution', () => {
    toReview(72, ['security']);
    const first = ok('next', '--only', '72') as any[];
    for (const a of first) ok('started', '72', '--reviewer', a.reviewer);
    for (const a of first) {
      write(a.result_file, { verdict: 'approve', findings: [] });
      ok('report', '72', '--reviewer', a.reviewer);
    }
    assert.equal(state(72).stage, 'ready-to-merge');
    const p = join(fixture(), 'prs', `${state(72).pr.number}.json`);
    write(p, { ...JSON.parse(readFileSync(p, 'utf8')), conflicting: true });
    const [b] = ok('next', '--only', '72');
    assert.equal(b.return, 'conflict');
    write(p, { ...JSON.parse(readFileSync(p, 'utf8')), conflicting: false });
    write(b.result_file, { verdict: 'done', pr_title: 'Checked', pr_body: 'Body.' });
    ok('report', '72');
    ok('gate', '72');
    assert.deepEqual(reviewers(72), ['code', 'security']);
  });
});

describe('symlinks planted by a container', () => {
  let victimDir: string;
  let victim: string;
  const PRECIOUS = 'precious\n';
  const state = (n: number, f: string) => join(root, '.werk', 'state', String(n), f);
  /** Plants a link at `path` to the victim file. */
  const plant = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { force: true });
    symlinkSync(victim, path);
  };
  const untouched = () => assert.equal(readFileSync(victim, 'utf8'), PRECIOUS);
  const worktreeOf = (n: number): string => ok('status').find((j: any) => j.issue === n).worktree;

  before(() => writeFileSync(join(root, '.werk', 'config.toml'), CONFIG.replace('concurrency = 2', 'concurrency = 20')));
  after(() => writeFileSync(join(root, '.werk', 'config.toml'), CONFIG));
  beforeEach(() => {
    victimDir = mkdtempSync(join(tmpdir(), 'werk-victim-'));
    victim = join(victimDir, 'victim');
    writeFileSync(victim, PRECIOUS);
  });
  afterEach(() => rmSync(victimDir, { recursive: true, force: true }));

  it('spec.md is replaced by a regular file, the target untouched', () => {
    addIssue(90, 'ready');
    const [intake] = ok('next', '--only', '90');
    write(intake.result_file, { verdict: 'accept', type: 'fix', slug: 'planted', risk: 'low', flags: [] });
    ok('report', '90');
    const [spec] = ok('next', '--only', '90');
    write(spec.result_file, { spec_markdown: '# Spec\n\nThe spec.' });
    plant(state(90, 'spec.md'));
    assert.equal(ok('report', '90').stage, 'build');
    untouched();
    assert.ok(lstatSync(state(90, 'spec.md')).isFile());
    assert.equal(readFileSync(state(90, 'spec.md'), 'utf8'), '# Spec\n\nThe spec.');
  });

  it('a spec.md link is never read into a prompt', () => {
    writeFileSync(victim, 'SECRET-CONTENT\n');
    plant(state(90, 'spec.md'));
    const r = werk('next', '--only', '90');
    assert.notEqual(r.code, 0);
    assert.match(r.out.error ?? r.stderr, /spec\.md is not a regular file/);
    assert.equal(readFileSync(victim, 'utf8'), 'SECRET-CONTENT\n');
    rmSync(state(90, 'spec.md'));
    writeFileSync(state(90, 'spec.md'), '# Spec\n\nThe spec.');
  });

  it('a prompt file link is replaced by a regular file', () => {
    const wt = worktreeOf(90);
    plant(join(wt, '.werk-job', 'build.prompt.md'));
    const [a] = ok('next', '--only', '90');
    untouched();
    assert.ok(lstatSync(a.prompt_file).isFile());
    assert.match(readFileSync(a.prompt_file, 'utf8'), /<spec>/);
  });

  it('a result file that is a link is refused with exit 2, and the job stays', () => {
    const [a] = ok('next', '--only', '90');
    const valid = join(victimDir, 'valid.json');
    write(valid, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    rmSync(a.result_file, { force: true });
    symlinkSync(valid, a.result_file);
    const r = werk('report', '90');
    assert.equal(r.code, 2);
    assert.match(r.out.error, /is not a regular file/);
    assert.equal(ok('status').find((j: any) => j.issue === 90).stage, 'build');
    rmSync(a.result_file);
    write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    assert.equal(ok('report', '90').stage, 'gate');
  });

  it('a dangling result file link is refused as a link, not reported missing', () => {
    addIssue(92, 'ready');
    const [intake] = ok('next', '--only', '92');
    write(intake.result_file, { verdict: 'accept', type: 'fix', slug: 'dangling', risk: 'low', flags: [] });
    ok('report', '92');
    const [spec] = ok('next', '--only', '92');
    write(spec.result_file, { spec_markdown: '# Spec\n\nThe spec.' });
    assert.equal(ok('report', '92').stage, 'build');
    const [a] = ok('next', '--only', '92');
    rmSync(a.result_file, { force: true });
    symlinkSync(join(victimDir, 'missing'), a.result_file);
    const r = werk('report', '92');
    assert.equal(r.code, 2);
    assert.match(r.out.error, /is not a regular file/);
    assert.doesNotMatch(r.out.error, /does not exist/);
    rmSync(a.result_file);
  });

  it('a dangling spec.md link is an error naming the path, not "(no spec)"', () => {
    addIssue(124, 'ready');
    const [intake] = ok('next', '--only', '124');
    write(intake.result_file, { verdict: 'accept', type: 'fix', slug: 'dangling-spec', risk: 'low', flags: [] });
    ok('report', '124');
    const [spec] = ok('next', '--only', '124');
    write(spec.result_file, { spec_markdown: '# Spec\n\nThe spec.' });
    assert.equal(ok('report', '124').stage, 'build');
    plant(state(124, 'spec.md'));
    rmSync(victim);
    const r = werk('next', '--only', '124');
    assert.notEqual(r.code, 0);
    assert.match(r.out.error ?? r.stderr, /spec\.md is not a regular file/);
    assert.doesNotMatch(JSON.stringify(r.out), /\(no spec\)/);
    rmSync(state(124, 'spec.md'));
  });

  it('gate.log link is replaced, the target untouched', () => {
    plant(state(90, 'gate.log'));
    assert.equal(ok('gate', '90').stage, 'review');
    untouched();
    assert.ok(lstatSync(state(90, 'gate.log')).isFile());
  });

  it('a check log and its result file are replaced, and the check reports normally', () => {
    const wt = toReview(91, ['checks']);
    plant(state(91, 'check.size.log'));
    plant(join(wt, '.werk-job', 'review.size.result.json'));
    const r = werk('check', '91', '--reviewer', 'size');
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.pass, true);
    untouched();
    assert.ok(lstatSync(state(91, 'check.size.log')).isFile());
    assert.ok(lstatSync(join(wt, '.werk-job', 'review.size.result.json')).isFile());
    assert.match(readFileSync(state(91, 'check.size.log'), 'utf8'), /size ok/);
  });
});
