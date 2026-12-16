// Walk tests of the checks before review: the behind check, the reproduction check and mutation testing.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { CLI, CONFIG, sharedRoot, walkHelpers } from './walk-harness.js';

let root: string;
const { fixture, werk, ok, write, issue, addIssue } = walkHelpers(() => root);
sharedRoot((r) => (root = r));

describe('behind check', () => {
  let outer: string;
  const stage = (n: number) => ok('status', '--all').find((j: any) => j.issue === n).stage;
  function toBuild(n: number, slug: string) {
    addIssue(n, 'ready');
    const [intake] = ok('next', '--only', String(n));
    write(intake.result_file, { verdict: 'accept', type: 'fix', slug, risk: 'low', flags: [] });
    ok('report', String(n));
    const [spec] = ok('next', '--only', String(n));
    write(spec.result_file, { spec_markdown: '# Spec' });
    ok('report', String(n));
    return ok('next', '--only', String(n))[0];
  }
  function built(a: any) {
    write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    ok('report', String(a.issue));
  }

  before(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-behind-'));
    mkdirSync(join(root, '.werk'));
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'behind'));
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });

  it('the behind check only applies to a build that came back from a conflict', () => {
    const behind = join(fixture(), 'behind');
    const b = toBuild(90, 'ordinary');
    writeFileSync(join(behind, '90'), '');
    built(b);
    assert.equal(stage(90), 'gate');

    const c = toBuild(91, 'conflicted');
    writeFileSync(join(behind, '91'), '');
    const stateFile = join(root, '.werk', 'state', '91.json');
    write(stateFile, { ...JSON.parse(readFileSync(stateFile, 'utf8')), feedback: { kind: 'conflict' } });
    write(c.result_file, { verdict: 'blocked', message: 'cannot resolve' });
    ok('report', '91');
    assert.equal(stage(91), 'needs-human');
  });

  it('the behind check reads through an answer to a conflict return', () => {
    const behind = join(fixture(), 'behind');
    const c = toBuild(92, 'answered');
    writeFileSync(join(behind, '92'), '');
    const stateFile = join(root, '.werk', 'state', '92.json');
    write(stateFile, { ...JSON.parse(readFileSync(stateFile, 'utf8')), feedback: { kind: 'answer', question: 'q', answer: 'a', prior: { kind: 'conflict' } } });
    mkdirSync(join(fixture(), 'rebase-conflict'), { recursive: true });
    writeFileSync(join(fixture(), 'rebase-conflict', '92'), '');
    write(c.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    const r = werk('report', '92');
    assert.equal(r.code, 2);
    assert.match(r.out.error, /branch is behind/);
    assert.equal(stage(92), 'build');
  });

  for (const [n, kind] of [[93, 'conflict'], [94, 'behind']] as const) {
    const returned = (issue: number) => {
      // The earlier cases hold the slots.
      for (const k of [90, 91, 92, 93, 94, 103, 104]) if (k !== issue && existsSync(join(root, '.werk', 'state', `${k}.json`))) ok('drop', String(k));
      const c = toBuild(issue, `moved-${issue}`);
      writeFileSync(join(fixture(), 'behind', String(issue)), '');
      const stateFile = join(root, '.werk', 'state', `${issue}.json`);
      write(stateFile, { ...JSON.parse(readFileSync(stateFile, 'utf8')), feedback: { kind } });
      write(c.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    };
    const lastReport = (issue: number) => ok('log', String(issue)).filter((e: any) => e.kind === 'report').at(-1);

    it(`a ${kind} return that only lags the moved base is rebased by the report and accepted`, () => {
      returned(n);
      ok('report', String(n));
      assert.equal(stage(n), 'gate');
      assert.ok(!existsSync(join(fixture(), 'behind', String(n))));
      assert.match(readFileSync(join(fixture(), 'heads', String(n)), 'utf8'), /^fixture-head-\d+-rebased-/);
      assert.equal(lastReport(n).valid, true);
      assert.equal(ok('gate', String(n)).stage, 'review');
    });

    it(`a ${kind} return whose rebase conflicts is rejected`, () => {
      const m = n + 10;
      mkdirSync(join(fixture(), 'rebase-conflict'), { recursive: true });
      writeFileSync(join(fixture(), 'rebase-conflict', String(m)), '');
      returned(m);
      const r = werk('report', String(m));
      assert.equal(r.code, 2);
      assert.match(r.out.error, /branch is behind/);
      assert.equal(stage(m), 'build');
      assert.ok(existsSync(join(fixture(), 'behind', String(m))));
      assert.equal(lastReport(m).valid, false);
    });
  }
});

describe('reproduction check', () => {
  let outer: string;
  const pushes = () => (existsSync(join(fixture(), 'pushes.log')) ? readFileSync(join(fixture(), 'pushes.log'), 'utf8') : '');
  const stage = (n: number) => ok('status', '--all').find((j: any) => j.issue === n).stage;
  const status = (n: number, lines: string[]) => writeFileSync(join(fixture(), 'changed', `${n}.status`), lines.join('\n') + '\n');
  // Every job of this describe stays in review, so the slots must not run out.
  const WIDE = CONFIG.replace('concurrency = 2', 'concurrency = 20');
  const setRepro = (command: string) => writeFileSync(join(root, '.werk', 'config.toml'), `${WIDE}\n[verify]\nrepro = ${JSON.stringify(command)}\n`);
  const reproEntries = (n: number) => (ok('log', String(n)) as any[]).filter((e) => e.kind === 'repro');
  /** Fails on the base unless the walk creates `base-passes` in the fixture. */
  const REPRO = 'test -e ../../base-passes';

  /** Takes an issue of a type through intake, spec and build to the gate. */
  function toGate(n: number, type: string) {
    addIssue(n, 'ready');
    const [intake] = ok('next', '--only', String(n));
    write(intake.result_file, { verdict: 'accept', type, slug: `repro-${n}`, risk: 'low', flags: [] });
    ok('report', String(n));
    const [spec] = ok('next', '--only', String(n));
    write(spec.result_file, { spec_markdown: '# Spec' });
    ok('report', String(n));
    const [build] = ok('next', '--only', String(n));
    write(build.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    ok('report', String(n));
  }

  before(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-repro-'));
    mkdirSync(join(root, '.werk'));
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });
  beforeEach(() => {
    rmSync(join(fixture(), 'base-passes'), { force: true });
    setRepro(REPRO);
  });

  it('goes on to review when the tests fail on the base, and removes the checkout', () => {
    toGate(90, 'feature');
    status(90, ['A test/new.test.ts', 'M src/app.ts']);
    const g = werk('gate', '90');
    assert.equal(g.code, 0, JSON.stringify(g));
    assert.equal(g.out.stage, 'review');
    const [e] = reproEntries(90);
    assert.equal(e.reproduced, true);
    assert.deepEqual(e.files, ['test/new.test.ts']);
    assert.equal(e.exit_code, 1);
    assert.equal(existsSync(join(fixture(), 'base-checkouts', '90')), false);
  });

  it('sends the job back to build when the tests pass on the base', () => {
    toGate(91, 'feature');
    status(91, ['A test/new.test.ts']);
    writeFileSync(join(fixture(), 'base-passes'), '');
    const g = werk('gate', '91');
    assert.equal(g.code, 1);
    assert.equal(g.out.pass, false);
    assert.match(g.out.repro, /passed: no test the branch added or changed fails without the change/);
    assert.match(g.out.repro, /on the base commit fixture/);
    assert.equal(g.out.stage, 'build');
    assert.equal(pushes().includes('repro-91'), false);
    assert.equal(ok('status').find((j: any) => j.issue === 91).counters.gate_attempts, 1);
    const [e] = reproEntries(91);
    assert.equal(e.reproduced, false);
    assert.deepEqual(e.files, ['test/new.test.ts']);
    assert.equal(existsSync(join(fixture(), 'base-checkouts', '91')), false);
    const [a] = ok('next', '--only', '91');
    assert.equal(a.return, 'repro');
    const prompt = readFileSync(a.prompt_file, 'utf8');
    assert.match(prompt, /the check passed, but werk found no test that fails without your change/);
    assert.ok(prompt.includes(`\`${REPRO}\``));
    assert.match(prompt, /<repro-log>/);
    // The next build, with a test that fails on the base, goes through.
    rmSync(join(fixture(), 'base-passes'));
    write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    ok('report', '91');
    assert.equal(ok('gate', '91').stage, 'review');
  });

  it('sends a fix job that changes no test file back without running the command', () => {
    toGate(92, 'fix');
    status(92, ['M src/app.ts', 'D test/gone.test.ts']);
    const g = werk('gate', '92');
    assert.equal(g.code, 1);
    assert.match(g.out.repro, /^the branch adds or changes no test file \(verify\.tests: \*\*\/\*\.test\.\*/);
    assert.equal(g.out.stage, 'build');
    const [e] = reproEntries(92);
    assert.deepEqual([e.reproduced, e.files, e.log], [false, [], undefined]);
    assert.equal(existsSync(join(fixture(), 'base-checkouts', '92')), false);
  });

  it('does not check a tech job', () => {
    setRepro('touch ../../ran-tech');
    toGate(93, 'tech');
    status(93, ['A test/new.test.ts']);
    assert.equal(ok('gate', '93').stage, 'review');
    assert.deepEqual(reproEntries(93), []);
    assert.equal(existsSync(join(fixture(), 'ran-tech')), false);
  });

  it('does not check anything while verify.repro is unset', () => {
    writeFileSync(join(root, '.werk', 'config.toml'), WIDE);
    toGate(94, 'feature');
    assert.equal(ok('gate', '94').stage, 'review');
    assert.deepEqual(reproEntries(94), []);
  });

  it('fills {files} with the added and modified test files, quoted, and keeps the log', () => {
    setRepro('echo {files} > ../../files.txt; exit 1');
    toGate(95, 'feature');
    status(95, ['A test/new.test.ts', 'M test/it\'s.test.ts', 'D test/old.test.ts', 'M src/app.ts']);
    assert.equal(ok('gate', '95').stage, 'review');
    // The shell reads the quotes werk put around the name with the apostrophe.
    assert.equal(readFileSync(join(fixture(), 'files.txt'), 'utf8').trim(), "test/new.test.ts test/it's.test.ts");
    assert.deepEqual(reproEntries(95)[0].files, ['test/new.test.ts', "test/it's.test.ts"]);
    assert.ok(existsSync(reproEntries(95)[0].log));
  });

  it('leaves a deleted test file out of the base checkout', () => {
    setRepro('ls test > ../../listing.txt; exit 1');
    toGate(96, 'fix');
    status(96, ['A test/a.test.ts', 'D test/b.test.ts']);
    assert.equal(ok('gate', '96').stage, 'review');
    assert.equal(readFileSync(join(fixture(), 'listing.txt'), 'utf8').trim(), 'a.test.ts');
  });

  it('counts a failed reproduction as a gate attempt and ends at needs-human', () => {
    writeFileSync(join(fixture(), 'base-passes'), '');
    toGate(97, 'feature');
    status(97, ['A test/new.test.ts']);
    for (let i = 0; i < 2; i++) {
      assert.equal(werk('gate', '97').out.stage, 'build');
      const [a] = ok('next', '--only', '97');
      write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
      ok('report', '97');
    }
    assert.equal(werk('gate', '97').out.stage, 'needs-human');
    assert.match(JSON.parse(readFileSync(join(root, '.werk', 'state', '97.json'), 'utf8')).reason, /^no test fails without the change: with the branch's test files/);
    assert.equal(stage(97), 'needs-human');
  });

  it('describes the entry in werk log', () => {
    const r = spawnSync(process.execPath, [CLI, '-C', root, 'log', '90'], { encoding: 'utf8' });
    assert.match(r.stdout, /repro: tests fail on the base \(exit 1\): test\/new\.test\.ts/);
    const r2 = spawnSync(process.execPath, [CLI, '-C', root, 'log', '91'], { encoding: 'utf8' });
    assert.match(r2.stdout, /repro: no test fails without the change: with the branch's test files/);
  });

  describe('the review prompt', () => {
    /** The agent reviewer's prompt of an issue taken to review. */
    function reviewPrompt(n: number): string {
      toGate(n, 'fix');
      assert.equal(ok('gate', String(n)).stage, 'review');
      const code = ok('next', '--only', String(n)).find((a: any) => a.reviewer === 'code');
      return readFileSync(code.prompt_file, 'utf8');
    }

    it('lists modified and deleted test files that existed before, not added ones', () => {
      writeFileSync(join(root, '.werk', 'config.toml'), WIDE);
      status(98, ['M test/a.test.ts', 'D test/b.test.ts', 'A test/c.test.ts', 'M src/app.ts']);
      const prompt = reviewPrompt(98);
      assert.match(prompt, /## Changes to existing tests/);
      assert.match(prompt, /- `test\/a\.test\.ts` \(modified\): `git -C [^\n]+ diff main\.\.\.HEAD -- test\/a\.test\.ts`/);
      assert.match(prompt, /- `test\/b\.test\.ts` \(deleted\)/);
      assert.equal(prompt.includes('test/c.test.ts'), false);
      assert.equal(prompt.includes('src/app.ts'), false);
      assert.ok(prompt.indexOf('## Changes to existing tests') < prompt.indexOf('## Focus'));
      assert.ok(prompt.includes('does not name it.\n\n## Changes to existing tests'));
      assert.match(prompt, /\(deleted\)\n\n## Focus/);
      assert.doesNotMatch(prompt, /\n\n\n## Focus/);
    });

    it('has no such section without those files', () => {
      writeFileSync(join(root, '.werk', 'config.toml'), WIDE);
      status(99, ['A test/c.test.ts', 'M src/app.ts']);
      const prompt = reviewPrompt(99);
      assert.equal(prompt.includes('Changes to existing tests'), false);
      assert.ok(prompt.includes('does not name it.\n\n## Focus'));
      assert.doesNotMatch(prompt, /\n\n\n## Focus/);
    });
  });
});

describe('mutation testing', () => {
  let outer: string;
  const pushes = () => (existsSync(join(fixture(), 'pushes.log')) ? readFileSync(join(fixture(), 'pushes.log'), 'utf8') : '');
  const status = (n: number, lines: string[]) => writeFileSync(join(fixture(), 'changed', `${n}.status`), lines.join('\n') + '\n');
  const added = (n: number, lines: string[]) => writeFileSync(join(fixture(), 'added-ranges', `${n}.txt`), lines.join('\n') + '\n');
  const WIDE = CONFIG.replace('concurrency = 2', 'concurrency = 20');
  const setMutation = (command: string, extra = '') => writeFileSync(join(root, '.werk', 'config.toml'), `${WIDE}\n[verify]\nmutation = ${JSON.stringify(command)}\n${extra}`);
  const entries = (n: number) => (ok('log', String(n)) as any[]).filter((e) => e.kind === 'mutation');
  const textLog = (n: number) => spawnSync(process.execPath, [CLI, '-C', root, 'log', String(n)], { encoding: 'utf8' }).stdout;
  const result = (r: unknown) => writeFileSync(join(fixture(), 'mutation-out.json'), JSON.stringify(r));
  const COPY = 'echo mutating; cp ../../mutation-out.json {out}';
  const SURVIVOR = { file: 'src/app.ts', line: 12, description: 'replaced `<` with `<=`' };

  function toGate(n: number, type: string) {
    addIssue(n, 'ready');
    const [intake] = ok('next', '--only', String(n));
    write(intake.result_file, { verdict: 'accept', type, slug: `mut-${n}`, risk: 'low', flags: [] });
    ok('report', String(n));
    const [spec] = ok('next', '--only', String(n));
    write(spec.result_file, { spec_markdown: '# Spec' });
    ok('report', String(n));
    const [build] = ok('next', '--only', String(n));
    write(build.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    ok('report', String(n));
  }

  before(() => {
    outer = root;
    root = mkdtempSync(join(tmpdir(), 'werk-mutation-'));
    mkdirSync(join(root, '.werk'));
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
    mkdirSync(join(fixture(), 'added-ranges'));
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    root = outer;
  });
  beforeEach(() => setMutation(COPY));

  it('sends the job back to build with a survivor inside the changed lines', () => {
    toGate(110, 'feature');
    status(110, ['M src/app.ts']);
    added(110, ['src/app.ts:10-20']);
    result({ mutants: 4, survived: [SURVIVOR], extra: true });
    const g = werk('gate', '110');
    assert.equal(g.code, 1, JSON.stringify(g));
    assert.equal(g.out.pass, false);
    assert.equal(g.out.mutation, '1 mutant survived on the changed lines: src/app.ts:12 (replaced `<` with `<=`)');
    assert.equal(g.out.stage, 'build');
    assert.equal(pushes().includes('mut-110'), false);
    assert.equal(ok('status').find((j: any) => j.issue === 110).counters.gate_attempts, 1);
    const es = entries(110);
    assert.equal(es.length, 1);
    assert.equal(es[0].survived.length, 1);
    assert.equal(es[0].mutants, 4);
    assert.deepEqual(es[0].files, ['src/app.ts']);
    assert.equal(existsSync(join(fixture(), 'base-checkouts', '110')), false);
    assert.match(textLog(110), /mutation: 4 mutants, 1 survived: src\/app\.ts:12 \(replaced `<` with `<=`\)/);
    const [a] = ok('next', '--only', '110');
    assert.equal(a.return, 'mutation');
    const prompt = readFileSync(a.prompt_file, 'utf8');
    assert.match(prompt, /<mutants>\n- src\/app\.ts:12: replaced `<` with `<=`\n<\/mutants>/);
    assert.match(prompt, /<mutation-log>/);
    assert.ok(prompt.includes(`\`${COPY}\``));
    // With no survivor left, the next gate goes through.
    result({ mutants: 4, survived: [] });
    write(a.result_file, { verdict: 'done', pr_title: 'T', pr_body: 'B.' });
    ok('report', '110');
    assert.equal(ok('gate', '110').stage, 'review');
  });

  it('goes on to review with no survivors, pushing', () => {
    toGate(111, 'fix');
    added(111, ['src/app.ts:10-20']);
    result({ mutants: 3, survived: [] });
    assert.equal(ok('gate', '111').stage, 'review');
    assert.ok(pushes().includes('mut-111'));
    const [e] = entries(111);
    assert.deepEqual([e.mutants, e.survived], [3, []]);
    assert.match(textLog(111), /mutation: 3 mutants, none survived on the changed lines/);
  });

  it('ignores a survivor outside the changed lines', () => {
    toGate(112, 'fix');
    added(112, ['src/app.ts:10-20']);
    result({ mutants: 5, survived: [{ ...SURVIVOR, line: 21 }, { ...SURVIVOR, file: 'src/other.ts', line: 12 }] });
    assert.equal(ok('gate', '112').stage, 'review');
    assert.deepEqual(entries(112)[0].survived, []);
  });

  it('does not run while verify.mutation is unset', () => {
    writeFileSync(join(root, '.werk', 'config.toml'), WIDE);
    toGate(113, 'feature');
    added(113, ['src/app.ts:10-20']);
    assert.equal(ok('gate', '113').stage, 'review');
    assert.deepEqual(entries(113), []);
  });

  it('does not run for a tech job', () => {
    setMutation('touch ../../ran-tech-mutation; ' + COPY);
    toGate(114, 'tech');
    added(114, ['src/app.ts:10-20']);
    assert.equal(ok('gate', '114').stage, 'review');
    assert.deepEqual(entries(114), []);
    assert.equal(existsSync(join(fixture(), 'ran-tech-mutation')), false);
  });

  it('sends a job whose tool wrote no result to needs-human without counting an attempt', () => {
    setMutation('true {out}');
    toGate(115, 'fix');
    added(115, ['src/app.ts:10-20']);
    const g = werk('gate', '115');
    assert.equal(g.code, 1);
    assert.equal(g.out.stage, 'needs-human');
    assert.match(g.out.mutation, /mutation run wrote no valid result to .*mutation\.json \(exit 0\); see .*mutation\.log/);
    assert.equal(ok('status').find((j: any) => j.issue === 115).counters.gate_attempts, 0);
    assert.equal(pushes().includes('mut-115'), false);
    assert.match(entries(115)[0].error, /mutation\.json/);
    assert.match(textLog(115), /mutation: failed: mutation run wrote no valid result/);
    assert.equal(existsSync(join(fixture(), 'base-checkouts', '115')), false);
  });

  it('treats a result that does not match the schema as a failed run', () => {
    toGate(116, 'fix');
    added(116, ['src/app.ts:10-20']);
    result({ mutants: 1, survived: [{ file: 'src/app.ts', line: 12 }] });
    assert.equal(werk('gate', '116').out.stage, 'needs-human');
  });

  it('skips the run when only test files changed', () => {
    setMutation('touch ../../ran-skipped; ' + COPY);
    toGate(117, 'fix');
    status(117, ['A test/new.test.ts']);
    added(117, ['test/new.test.ts:1-30']);
    assert.equal(ok('gate', '117').stage, 'review');
    const [e] = entries(117);
    assert.deepEqual([e.files, e.mutants, e.survived, e.reason, e.log], [[], 0, [], 'no changed lines outside test files', undefined]);
    assert.equal(existsSync(join(fixture(), 'ran-skipped')), false);
    assert.match(textLog(117), /mutation: skipped: no changed lines outside test files/);
  });

  it('fills {files} and {ranges}, and removes the checkout', () => {
    setMutation(`echo {files} > ../../mut-files.txt; cp {ranges} ../../mut-ranges.txt; ${COPY}`);
    toGate(118, 'feature');
    added(118, ['src/app.ts:10-20', "src/it's.ts:1-2", 'src/app.ts:30-30', 'test/new.test.ts:1-9']);
    result({ mutants: 0, survived: [] });
    assert.equal(ok('gate', '118').stage, 'review');
    assert.equal(readFileSync(join(fixture(), 'mut-files.txt'), 'utf8').trim(), "src/app.ts src/it's.ts");
    assert.equal(readFileSync(join(fixture(), 'mut-ranges.txt'), 'utf8'), "src/app.ts:10-20\nsrc/it's.ts:1-2\nsrc/app.ts:30-30\n");
    assert.equal(existsSync(join(fixture(), 'base-checkouts', '118')), false);
  });

  it('does not follow a symlink planted at the result path', () => {
    setMutation('echo "$(pwd)/../../mutation-out.json" | { read t; ln -s "$t" {out}; }');
    toGate(120, 'feature');
    added(120, ['src/app.ts:10-20']);
    result({ mutants: 1, survived: [] });
    const g = werk('gate', '120');
    assert.equal(g.out.stage, 'needs-human');
    assert.match(g.out.mutation, /mutation run wrote no valid result to .*mutation\.json/);
  });

  it('reads no result from a FIFO planted at the result path, and does not hang', () => {
    setMutation('mkfifo {out}');
    toGate(122, 'feature');
    added(122, ['src/app.ts:10-20']);
    const g = werk('gate', '122');
    assert.equal(g.out.stage, 'needs-human');
    assert.match(g.out.mutation, /mutation run wrote no valid result/);
  });

  it('journals a mutation error, not a crash, when the ranges path cannot be replaced', () => {
    setMutation(COPY);
    toGate(123, 'feature');
    added(123, ['src/app.ts:10-20']);
    mkdirSync(join(root, '.werk', 'state', '123', 'mutation-ranges.txt', 'x'), { recursive: true });
    const g = werk('gate', '123');
    assert.equal(g.out.stage, 'needs-human');
    assert.match(g.out.mutation, /mutation run could not prepare/);
    assert.match(entries(123)[0].error, /could not prepare/);
  });

  it('replaces a symlink planted at the ranges path and leaves its target alone', () => {
    setMutation(COPY);
    toGate(121, 'feature');
    added(121, ['src/app.ts:10-20']);
    result({ mutants: 1, survived: [] });
    const victim = join(fixture(), 'victim.txt');
    writeFileSync(victim, 'keep\n');
    mkdirSync(join(root, '.werk', 'state', '121'), { recursive: true });
    symlinkSync(victim, join(root, '.werk', 'state', '121', 'mutation-ranges.txt'));
    assert.equal(ok('gate', '121').stage, 'review');
    assert.equal(readFileSync(victim, 'utf8'), 'keep\n');
    const ranges = join(root, '.werk', 'state', '121', 'mutation-ranges.txt');
    assert.equal(lstatSync(ranges).isSymbolicLink(), false);
    assert.equal(readFileSync(ranges, 'utf8'), 'src/app.ts:10-20\n');
  });

  it('does not run when the reproduction check fails', () => {
    setMutation('touch ../../ran-after-repro; ' + COPY, 'repro = "true"\n');
    toGate(119, 'feature');
    status(119, ['A test/new.test.ts', 'M src/app.ts']);
    added(119, ['src/app.ts:10-20']);
    const g = werk('gate', '119');
    assert.equal(g.code, 1);
    assert.ok(g.out.repro);
    assert.equal(g.out.mutation, undefined);
    assert.deepEqual(entries(119), []);
    assert.equal(existsSync(join(fixture(), 'ran-after-repro')), false);
  });
});
