// `werk run` with sandboxed profiles: repo commands (gate, check, verify) run through `container exec`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { addIssue, cache, calls, envs, execs, extraEnv, fixture, isJobEnv, jobEnvFiles, journal, name, probes, registerHooks, root, runD, runRm, sandboxed, sandboxedBeforeEach, setup, stage, state, stubCalls, werk, worktree } from './run-harness.js';

registerHooks();

describe('werk run, sandboxed profiles', () => {
  beforeEach(sandboxedBeforeEach);

  // ── repo commands of a sandboxed job run through `container exec` ────────

  const IN_BOX = 'test "$IN_CONTAINER" = 1';
  const GATE = `${IN_BOX} && echo "$WERK_ISSUE:[$CLAUDE_CODE_OAUTH_TOKEN]" >> "$FIXTURE/gate.calls"`;
  /** A sandboxed project whose gate command only passes inside the fake container. */
  const resetup = (cfg: string) => {
    rmSync(root, { recursive: true, force: true });
    setup(cfg.replace('command = "test ! -e fail"', `command = '${GATE}'`));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  };
  const content = (f: string) => readFileSync(join(fixture, f), 'utf8');
  const tokenBlankedAfterEnvFile = (command: string) => assert.ok(execs().filter((c) => c.at(-1) === command).every((c) => c.includes('--env-file') && c.indexOf('-e') > c.indexOf('--env-file')), 'the blanked token comes after the env file');
  /** Takes issue `n` through intake, spec and build to the gate without running anything. */
  function toGate(n: number) {
    addIssue(n);
    const results = [
      { verdict: 'accept', type: 'feature', slug: 'thing', risk: 'low', flags: [] },
      { spec_markdown: '# Spec' },
      { verdict: 'done', pr_title: 'T', pr_body: 'B.' },
    ];
    for (const result of results) {
      const [a] = JSON.parse(werk('--json', 'next', '--only', String(n)).out) as { result_file: string }[];
      writeFileSync(a!.result_file, JSON.stringify(result));
      assert.equal(werk('report', String(n)).code, 0);
    }
    assert.equal(stage(n), 'gate');
  }

  it('runs the gate command in the job container with the token blanked, never on the host', () => {
    resetup(sandboxed());
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(content('gate.calls'), '7:[]\n');
    const [gate] = execs().filter((c) => c.at(-1) === GATE);
    assert.ok(isJobEnv(7, gate![2]!), gate!.join(' '));
    assert.deepEqual(execs().filter((c) => c.at(-1) === GATE), [['exec', '--env-file', gate![2]!, '-e', 'CLAUDE_CODE_OAUTH_TOKEN=', '-e', 'WERK_ISSUE=7', '-w', worktree(7), name(7), 'timeout', '-k', '10', '10', 'sh', '-c', GATE]]);
    tokenBlankedAfterEnvFile(GATE);
    assert.equal(runD().length, 1, 'werk run starts the container once for the gate action and the agents');
  });

  it('runs a check reviewer in the job container with WERK_REVIEWER', () => {
    const CHECK = `${IN_BOX} && echo "$WERK_ISSUE:$WERK_REVIEWER:[$CLAUDE_CODE_OAUTH_TOKEN]" >> "$FIXTURE/check.calls"`;
    resetup(`${sandboxed()}\n[[reviewers]]\nname = "size"\ncheck = '${CHECK}'\nalways = true\n`);
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(content('check.calls'), '7:size:[]\n');
    const [check] = execs().filter((c) => c.at(-1) === CHECK);
    assert.ok(isJobEnv(7, check![2]!), check!.join(' '));
    assert.deepEqual(execs().filter((c) => c.at(-1) === CHECK), [['exec', '--env-file', check![2]!, '-e', 'CLAUDE_CODE_OAUTH_TOKEN=', '-e', 'WERK_ISSUE=7', '-e', 'WERK_REVIEWER=size', '-w', worktree(7), name(7), 'timeout', '-k', '10', '10', 'sh', '-c', CHECK]]);
    tokenBlankedAfterEnvFile(CHECK);
  });

  const verifyFixture = () => {
    mkdirSync(join(fixture, 'changed'));
    mkdirSync(join(fixture, 'added-ranges'));
    writeFileSync(join(fixture, 'changed', '7.status'), 'A test/new.test.ts\nM src/app.ts\n');
    writeFileSync(join(fixture, 'added-ranges', '7.txt'), 'src/app.ts:10-20\n');
    writeFileSync(join(fixture, 'mutation-out.json'), JSON.stringify({ mutants: 3, survived: [] }));
  };
  const REPRO = `echo "$WERK_VERIFY:$PWD:[$CLAUDE_CODE_OAUTH_TOKEN]" >> "$FIXTURE/repro.calls"; ${IN_BOX} && exit 1; exit 0`;
  const MUTATION = `${IN_BOX} && echo "$WERK_VERIFY:$PWD" >> "$FIXTURE/mutation.calls" && cp "$FIXTURE/mutation-out.json" {out} && cp {ranges} "$FIXTURE/ranges.copy"`;

  it('runs the reproduction and mutation commands in the container, in the verify dir', () => {
    resetup(`${sandboxed()}\n[verify]\nrepro = '${REPRO}'\nmutation = '${MUTATION}'\n`);
    verifyFixture();
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const verify = join(root, '.werk', 'state', '7', 'verify');
    assert.match(content('repro.calls'), /^repro:.*\/\.werk\/state\/7\/verify\/7:\[\]\n$/, 'the checkout is under the verify dir; no token');
    assert.match(content('mutation.calls'), /^mutation:.*\/\.werk\/state\/7\/verify\/7\n$/);
    assert.equal(content('ranges.copy'), 'src/app.ts:10-20\n');
    assert.ok(existsSync(join(verify, 'mutation.json')), '{out} points into the verify dir');
    const [repro] = execs().filter((c) => c.at(-1) === REPRO);
    const [mut] = execs().filter((c) => c.at(-1)!.startsWith(`${IN_BOX} && echo "$WERK_VERIFY`));
    assert.ok(repro!.includes('WERK_VERIFY=repro') && repro![repro!.indexOf('-w') + 1]!.startsWith(`${verify}/`));
    assert.ok(mut!.includes('WERK_VERIFY=mutation') && mut![mut!.indexOf('-w') + 1]!.startsWith(`${verify}/`));
    assert.ok(mut!.at(-1)!.includes(`${verify}/mutation.json`) && mut!.at(-1)!.includes(`${verify}/mutation-ranges.txt`));
    assert.equal(execs().filter((c) => c[1] === name(7) && c[2] === 'test' && c[3] === '-d').length, 2, 'the checkout is probed before each command');
    assert.deepEqual(journal().filter((e) => e.kind === 'repro').map((e) => e.kind === 'repro' && e.reproduced), [true]);
    assert.ok(journal().some((e) => e.kind === 'mutation' && e.mutants === 3 && !e.error));
  });

  it('errors, and never reads a missing checkout as a reproduced failure, when the container predates the verify mount', () => {
    resetup(`${sandboxed()}\n[verify]\nrepro = 'exit 1'\n`);
    verifyFixture();
    toGate(7);
    mkdirSync(join(fixture, 'container', 'containers'), { recursive: true });
    writeFileSync(join(fixture, 'container', 'containers', name(7)), JSON.stringify({ status: 'running', env: '', hide: true }));
    const g = werk('--json', 'gate', '7');
    assert.equal(g.code, 1);
    assert.match((JSON.parse(g.out) as { error: string }).error, new RegExp(`container ${name(7)} cannot see .*container delete --force ${name(7)}.*run the gate again`));
    assert.ok(!journal().some((e) => e.kind === 'repro'));
    assert.deepEqual(readdirSync(join(root, '.werk', 'state', '7', 'verify')), [], 'the base checkout is removed');
  });

  for (const check of ['repro', 'mutation'] as const) it(`a verify dir planted as a symlink under a running container fails the ${check === 'repro' ? 'reproduction check' : 'mutation run'}, writing nothing through it`, () => {
    resetup(`${sandboxed()}\n[verify]\n${check} = '${check === 'repro' ? REPRO : MUTATION}'\n`);
    verifyFixture();
    toGate(7);
    mkdirSync(join(fixture, 'container', 'containers'), { recursive: true });
    writeFileSync(join(fixture, 'container', 'containers', name(7)), JSON.stringify({ status: 'running', env: '' }));
    const outside = mkdtempSync(join(tmpdir(), 'werk-outside-'));
    try {
      rmSync(state(7, 'verify'), { recursive: true, force: true });
      symlinkSync(outside, state(7, 'verify'));
      const g = werk('--json', 'gate', '7');
      const out = JSON.parse(g.out) as { repro?: string; mutation?: string };
      assert.equal(runD().length, 0, 'the running container is reused');
      if (check === 'repro') {
        const e = journal().filter((j) => j.kind === 'repro');
        assert.equal(e.length, 1);
        assert.ok(e[0]!.kind === 'repro' && !e[0]!.reproduced);
        const reason = e[0]!.kind === 'repro' ? e[0]!.reason : undefined;
        assert.match(reason ?? '', /^could not prepare the verify dir: .*is not a directory owned by you/);
        assert.equal(out.repro, reason);
        assert.ok(!existsSync(join(fixture, 'repro.calls')), 'the repro command never ran');
      } else {
        const e = journal().filter((j) => j.kind === 'mutation');
        assert.equal(e.length, 1);
        assert.ok(e[0]!.kind === 'mutation' && e[0]!.mutants === 0 && e[0]!.survived.length === 0);
        const error = e[0]!.kind === 'mutation' ? e[0]!.error : undefined;
        assert.match(error ?? '', /^mutation run could not prepare \.werk\/state\/7\/verify: .*is not a directory owned by you/);
        assert.equal(out.mutation, error);
        assert.ok(!existsSync(join(fixture, 'mutation.calls')), 'the mutation command never ran');
      }
      assert.deepEqual(readdirSync(outside), [], 'nothing is written through the link');
      assert.ok(lstatSync(state(7, 'verify')).isSymbolicLink(), 'the link is neither followed nor replaced');
      assert.notEqual(stage(7), 'review');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('starts the job container for `werk gate` when there is none, then runs the gate through exec', () => {
    resetup(sandboxed());
    toGate(7);
    assert.equal(runD().length, 0);
    const g = werk('--json', 'gate', '7');
    assert.equal(g.code, 0, g.err);
    assert.equal(runD().length, 1);
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 1, 'setup ran');
    assert.ok(existsSync(state(7, 'verify')));
    assert.equal(content('gate.calls'), '7:[]\n');
    assert.equal(stage(7), 'review');
  });

  describe('a running job container', () => {
    const withCheck = () => {
      resetup(`${sandboxed()}\n[[reviewers]]\nname = "size"\ncheck = 'test "$IN_CONTAINER" = 1 && echo "$WERK_REVIEWER" >> "$FIXTURE/check.calls"'\nalways = true\n`);
      toGate(7);
      assert.equal(werk('gate', '7').code, 0);
      assert.equal(runD().length, 1);
      assert.deepEqual(jobEnvFiles(7), [], 'the gate process removed its own file');
      mkdirSync(dirname(cache(7, 'x')), { recursive: true });
    };

    it('gets a proxy and env file of its own for a werk check: no second start, another process\'s file untouched, its own gone after', () => {
      withCheck();
      const other = cache(7, `container.${process.pid}.env`);
      writeFileSync(other, 'HTTP_PROXY=http://127.0.0.1:1\nMARK=1\n');
      const probesBefore = probes(name(7)).length;
      const c = werk('check', '7', '--reviewer', 'size');
      assert.equal(c.code, 0, c.err);
      assert.equal(runD().length, 1);
      assert.equal(probes(name(7)).length, probesBefore + 1, 'the check probes the container itself');
      const own = execs().filter((x) => x.at(-1)!.includes('WERK_REVIEWER'))[0]!;
      assert.ok(isJobEnv(7, own[2]!) && own[2] !== other, own.join(' '));
      assert.equal(readFileSync(other, 'utf8'), 'HTTP_PROXY=http://127.0.0.1:1\nMARK=1\n');
      assert.deepEqual(jobEnvFiles(7), [basename(other)], 'the check removed its own file');
      assert.equal(content('check.calls'), 'size\n');
    });

    it('whose env file belongs to a dead process gets a proxy and env file of its own, and the next start removes the stale file', () => {
      withCheck();
      const dead = spawnSync('true');
      const stale = cache(7, `container.${dead.pid}.env`);
      writeFileSync(stale, 'HTTP_PROXY=http://127.0.0.1:1\nMARK=1\n');
      const c = werk('check', '7', '--reviewer', 'size');
      assert.equal(c.code, 0, c.err);
      assert.equal(runD().length, 1, 'the container is not created again');
      const own = execs().filter((x) => x.at(-1)!.includes('WERK_REVIEWER'))[0]!;
      const env = envs().filter((e) => e.file === own[2]).at(-1)!.content;
      assert.ok(!env.includes('MARK=1'));
      assert.match(env, /^HTTP_PROXY=http:\/\/[^:]+:\d+$/m);
      assert.ok(!existsSync(stale), 'a file of a process that no longer runs is removed');
      assert.equal(content('check.calls'), 'size\n');
    });
  });

  it('refuses `werk gate` when the container cannot start: error, no journal entry, no attempt, gate never ran', () => {
    resetup(sandboxed());
    toGate(7);
    extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
    const g = werk('--json', 'gate', '7');
    assert.notEqual(g.code, 0);
    assert.match((JSON.parse(g.out) as { error: string }).error, /^sandbox box: CLAUDE_CODE_OAUTH_TOKEN is not set/);
    assert.ok(!journal().some((e) => e.kind === 'gate' || (e.kind === 'started' && e.stage === 'gate')));
    assert.equal(stage(7), 'gate');
    assert.equal((JSON.parse(werk('--json', 'status').out) as { counters: { gate_attempts: number } }[])[0]!.counters.gate_attempts, 0);
    assert.ok(!existsSync(join(fixture, 'gate.calls')));
    assert.deepEqual(calls().filter((c) => c[0] !== 'inspect'), [], 'nothing started, nothing ran');
  });

  it('refuses `werk check` the same way', () => {
    resetup(`${sandboxed()}\n[[reviewers]]\nname = "size"\ncheck = 'echo hi'\nalways = true\n`);
    toGate(7);
    assert.equal(werk('gate', '7').code, 0);
    extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
    rmSync(join(fixture, 'container'), { recursive: true, force: true });
    const c = werk('check', '7', '--reviewer', 'size');
    assert.equal(c.code, 1);
    assert.match(c.err, /werk: sandbox box: CLAUDE_CODE_OAUTH_TOKEN is not set/);
    assert.ok(!journal().some((e) => e.kind === 'check'));
  });

  it('times out a sandboxed gate like a host one', () => {
    resetup(sandboxed());
    const cfg = join(root, '.werk', 'config.toml');
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(`command = '${GATE}'\ntimeout = "10s"`, 'command = "sleep 30"\ntimeout = "1s"'));
    toGate(7);
    const g = werk('--json', 'gate', '7');
    assert.equal(g.code, 1);
    const gate = journal().find((e) => e.kind === 'gate');
    assert.ok(gate && gate.kind === 'gate' && gate.timed_out === true && !gate.pass);
    assert.match(readFileSync(state(7, 'gate.log'), 'utf8'), /\[werk\] gate timed out after 1s\n$/);
  });

  it('makes no container call for a profile without a sandbox', () => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed().replace('[stages.spec]\nagent = "stub"', '[agents.plain]\ncommand = "stub-agent {result_file} {prompt_file}"\n[stages.spec]\nagent = "plain"'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stubCalls('spec'), 1);
    assert.ok(!calls().some((c) => c.includes(name(7, '-spec'))), 'the plain spec ran on the host');
    assert.equal(runRm().length, 1, 'only intake ran in a one-shot');
  });

  it('with no sandbox configured never calls container', () => {
    rmSync(root, { recursive: true, force: true });
    setup();
    addIssue(7);
    assert.equal(werk('run').code, 0);
    assert.equal(calls().length, 0);
  });
});
