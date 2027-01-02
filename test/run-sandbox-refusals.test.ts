// `werk run` with sandboxed profiles: removal on merge and drop, refused mounts, probe and network refusals, and a failing setup.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { addIssue, cache, calls, deleted, execs, extraEnv, fixture, jobEnvFiles, journal, logLines, name, networks, refusedWith, registerHooks, root, runD, sandboxed, sandboxedBeforeEach, setup, stage, state, stubCalls, verb, werk } from './run-harness.js';

registerHooks();

describe('werk run, sandboxed profiles', () => {
  beforeEach(sandboxedBeforeEach);

  it('removes the container, volume and network when the job merges, before the worktree', () => {
    addIssue(7);
    assert.equal(werk('run').code, 0);
    assert.ok(!deleted().includes(name(7)));
    assert.deepEqual(verb('network', 'delete'), []);
    const prs = join(fixture, 'prs');
    const p = join(prs, readdirSync(prs)[0]!);
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), state: 'merged' }));
    assert.equal(werk('next').code, 0);
    assert.equal(stage(7), 'done');
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.deepEqual(networks(), []);
    assert.deepEqual(jobEnvFiles(7), []);
    const order = calls().map((c) => c.join(' '));
    const last = (pre: string) => order.map((l, i) => (l.startsWith(pre) ? i : -1)).filter((i) => i >= 0).at(-1)!;
    assert.ok(last(`delete --force ${name(7)}`) < last('volume delete') && last('volume delete') < last('network delete'), 'container, volume, network');
    const effects = journal().flatMap((e) => (e.kind === 'effect' ? [e.effect] : []));
    assert.ok(effects.indexOf('remove-sandbox') >= 0 && effects.indexOf('remove-sandbox') < effects.indexOf('remove-worktree'), effects.join(','));
  });

  it('werk drop removes the container, volume and network; --dry-run only lists the step', () => {
    addIssue(7);
    assert.equal(werk('run').code, 0);
    const before = calls().length;
    const dry = werk('--json', 'drop', '7', '--dry-run');
    assert.equal(dry.code, 0, dry.err);
    const steps = (JSON.parse(dry.out) as { steps: string[] }).steps;
    assert.equal(steps[0], `remove container ${name(7)}`);
    assert.equal(calls().length, before);
    writeFileSync(state(7, 'container.env'), 'old');
    const r = werk('drop', '7');
    assert.equal(r.code, 0, r.err);
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.equal(stage(7), undefined);
    assert.ok(!existsSync(state(7, 'container.env')), 'the legacy env file is gone');
    assert.ok(!existsSync(dirname(cache(7, 'x'))), 'the env files and their empty folder are gone');
  });

  for (const dir of ['claude', 'verify']) it(`refuses a build whose ${dir} dir is a symlink, mounting nothing`, () => {
    const outside = mkdtempSync(join(tmpdir(), 'werk-outside-'));
    try {
      addIssue(7);
      writeFileSync(join(fixture, `link-${dir}`), outside);
      const r = werk('run');
      assert.equal(r.code, 1, r.err);
      assert.ok(logLines(r.err, '#7', 'build', `sandbox box: ${state(7, dir)} is not a directory owned by you`, true).length > 0, r.err);
      assert.equal(runD().length, 0);
      assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.deepEqual(networks(), []);
      assert.deepEqual(readdirSync(outside), []);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  for (const dir of ['claude', 'verify']) it(`refuses a build whose ${dir} dir is swapped while the container starts, removing the container`, () => {
    const outside = mkdtempSync(join(tmpdir(), 'werk-outside-'));
    try {
      addIssue(7);
      extraEnv.FAKE_RUN_SWAP = state(7, dir);
      extraEnv.FAKE_RUN_OUTSIDE = outside;
      const r = werk('run');
      assert.equal(r.code, 1, r.err);
      assert.ok(logLines(r.err, '#7', 'build', `sandbox box: ${state(7, dir)} changed while the container started`, true).length > 0, r.err);
      assert.equal(runD().length, 1);
      assert.ok(calls().some((c) => c[0] === 'delete' && c.includes('--force') && c.includes(name(7))));
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.deepEqual(networks(), []);
      assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
      assert.deepEqual(readdirSync(outside), []);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('aborts when the probe connects to the internet directly, naming apple/container#2062, and leaves nothing behind', () => {
    refusedWith('open', /network probe connected to 1\.1\.1\.1:443 directly; the network is not isolated \(apple\/container#2062\)/);
  });

  it('aborts when the probe prints garbage, with network probe failed', () => {
    refusedWith('garbage', /#7 +intake +sandbox box: network probe failed: unexpected output "not json at all"/);
  });

  it('aborts a job container whose probe fails: container, volume, network and env file are gone, the build never starts', () => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed().replace('[agents.stub]', '[agents.plain]\ncommand = "stub-agent {result_file} {prompt_file}"\n[agents.stub]').replace('[stages.intake]\nagent = "stub"', '[stages.intake]\nagent = "plain"').replace('[stages.spec]\nagent = "stub"', '[stages.spec]\nagent = "plain"'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    extraEnv.FAKE_PROBE = 'open';
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /#7 +build +sandbox box: network probe connected to 1\.1\.1\.1:443 directly/);
    assert.equal(stubCalls('build'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
    assert.deepEqual(networks(), []);
    assert.deepEqual(jobEnvFiles(7), []);
    assert.equal(verb('volume', 'delete').length, 1);
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 0, 'setup never ran');
  });

  it('runs on and warns once per job when host ports answered the probe', () => {
    extraEnv.FAKE_PROBE = 'host-open';
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const line = 'werk: warning: #7: host ports are reachable from the sandbox (services listening on 0.0.0.0); see docs/reference.md "Network"';
    assert.equal(logLines(r.err, '#7', '', 'warning: host ports are reachable from the sandbox (services listening on 0.0.0.0); see docs/reference.md "Network"').length, 1);
    assert.ok(readFileSync(state(7, 'intake.run.log'), 'utf8').includes(`${line}\n`));
  });

  it('names the host listeners in the host-port warning', () => {
    extraEnv.FAKE_PROBE = 'host-open';
    extraEnv.FAKE_LSOF = 'p501\\ncnode\\nn*:5173\\np502\\ncpostgres\\nn*:5432\\nn[::]:5432\\np503\\ncredis-server\\nn127.0.0.1:6379\\n';
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    const line = 'werk: warning: #7: host ports are reachable from the sandbox; listening on all interfaces: node:5173, postgres:5432; bind them to 127.0.0.1, see docs/reference.md "Network"';
    assert.equal(logLines(r.err, '#7', '', 'warning: host ports are reachable from the sandbox; listening on all interfaces: node:5173, postgres:5432; bind them to 127.0.0.1, see docs/reference.md "Network"').length, 1);
    assert.ok(readFileSync(state(7, 'intake.run.log'), 'utf8').includes(`${line}\n`));
  });

  it('prints no host-port warning when the probe finds none', () => {
    addIssue(7);
    assert.doesNotMatch(werk('run').err, /host ports are reachable/);
  });

  it('refuses a network of that name that is not internal', () => {
    mkdirSync(join(fixture, 'container', 'networks'), { recursive: true });
    writeFileSync(join(fixture, 'container', 'networks', name(7)), 'nat');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.ok(r.err.includes(`could not create network ${name(7)}: it exists but is not an internal (hostOnly) network (mode nat)`), r.err);
    assert.ok(!journal().some((e) => e.kind === 'started'));
    assert.equal(calls().filter((c) => c[0] === 'run').length, 0);
    assert.deepEqual(verb('network', 'delete'), []);
    assert.ok(networks().includes(name(7)));
    assert.equal(readFileSync(join(fixture, 'container', 'networks', name(7)), 'utf8'), 'nat');
  });

  it('leaves a network that is not internal alone when the job container is refused', () => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed().replace('[agents.stub]', '[agents.plain]\ncommand = "stub-agent {result_file} {prompt_file}"\n[agents.stub]').replace('[stages.intake]\nagent = "stub"', '[stages.intake]\nagent = "plain"').replace('[stages.spec]\nagent = "stub"', '[stages.spec]\nagent = "plain"'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    mkdirSync(join(fixture, 'container', 'networks'), { recursive: true });
    writeFileSync(join(fixture, 'container', 'networks', name(7)), 'nat');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.ok(r.err.includes(`could not create network ${name(7)}: it exists but is not an internal (hostOnly) network (mode nat)`), r.err);
    assert.equal(stubCalls('build'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.deepEqual(verb('network', 'delete'), []);
    assert.ok(networks().includes(name(7)));
    assert.ok(!existsSync(state(7, 'container.env')));
  });

  it('refuses the action when the network cannot be created, before any volume or container', () => {
    extraEnv.FAKE_NET = 'fail';
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.ok(logLines(r.err, '#7', 'intake', `sandbox box: could not create network ${name(7)}: boom: cannot create network`, true).length > 0, r.err);
    assert.ok(!journal().some((e) => e.kind === 'started'));
    assert.equal(calls().filter((c) => c[0] === 'run' || c[0] === 'volume').length, 0);
  });

  it('refuses without CLAUDE_CODE_OAUTH_TOKEN: nothing starts, nothing is journaled as started, exit 1', () => {
    addIssue(7);
    extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.match(r.err, /#7 +intake +sandbox box: no Claude token/);
    assert.equal(stubCalls('intake'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started'));
    assert.equal(calls().length, 0);
    assert.equal(stage(7), 'intake');
  });

  it('refuses without a git identity', () => {
    addIssue(7);
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n');
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.match(r.err, /#7 +intake +sandbox box: git user\.email is not set/);
    assert.ok(!journal().some((e) => e.kind === 'started'));
  });

  it('refuses when container is not on PATH', () => {
    addIssue(7);
    mkdirSync(join(root, 'empty'));
    extraEnv.PATH = `${join(root, 'empty')}:/usr/bin:/bin`;
    rmSync(join(root, 'bin', 'container'));
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.match(r.err, /#7 +intake +sandbox box: container is not on PATH/);
  });

  it('removes the container, volume and env file when setup fails, and refuses the action naming the log', () => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed('echo broke; exit 3'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1);
    const log = state(7, 'build.run.log');
    assert.ok(logLines(r.err, '#7', 'build', `sandbox box: setup failed (exit 3), see ${log}`, true).length > 0, r.err);
    assert.match(readFileSync(log, 'utf8'), /broke/);
    assert.equal(stubCalls('build'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.deepEqual(jobEnvFiles(7), []);
    assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
    assert.deepEqual(networks(), []);
  });
});
