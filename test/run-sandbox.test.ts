// `werk run` with sandboxed profiles: the job container, its env files, the probe and network refusals, and a model profile in the container.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { repoSlug } from '../src/config.js';
import { addIssue, bind, cache, calls, claudeCalls, claudeRun, CLI, deleted, env, envs, execs, extraEnv, fixture, isJobEnv, isProbe, jobEnvFiles, journal, mark, modelSandboxed, name, networks, noStateEnvs, probes, procs, registerHooks, root, runD, runRm, sandboxed, sandboxedBeforeEach, setup, sleepUntil, stage, state, stubCalls, stubLines, TOKEN, verb, werk, worktree } from './run-harness.js';

registerHooks();

describe('werk run, sandboxed profiles', () => {
  beforeEach(sandboxedBeforeEach);

  it('walks an issue to ready-to-merge: detached one-shots for intake and spec, one job container for build and review, one network', () => {
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const wt = worktree(7);

    const shots = runRm();
    assert.deepEqual(shots.map((c) => c[c.indexOf('--name') + 1]), [name(7, '-intake'), name(7, '-spec')]);
    for (const c of shots) {
      assert.ok(!c.includes('--env-file'), 'a one-shot only sleeps; its exec brings the env file');
      assert.ok(c.includes('-d'));
      assert.deepEqual([c[c.indexOf('--network') + 1], c[c.indexOf('--network') + 2]], [name(7), '--no-dns']);
      assert.equal(c[c.indexOf('-w') + 1], root);
      const mounts = c.filter((_, i) => c[i - 1] === '--mount');
      assert.deepEqual(mounts, [bind(root, true), bind(join(root, '.werk', 'state', '7'))]);
      assert.deepEqual(c.slice(-3), [`werk-${repoSlug(root)}`, 'sleep', 'infinity']);
    }
    for (const stg of ['intake', 'spec']) {
      const ex = execs().filter((c) => c[c.indexOf('-w') + 2] === name(7, `-${stg}`));
      assert.deepEqual(ex.map((c) => c.slice(0, 8)), [['exec', '--env-file', cache(7, `container.${stg}.env`), '-w', root, name(7, `-${stg}`), 'sh', '-c']]);
      assert.match(ex[0]!.at(-1)!, /^stub-agent /);
    }
    assert.deepEqual(deleted().filter((n) => n !== name(7)), [name(7, '-intake'), name(7, '-spec')], 'each one-shot is deleted when its exec ends');

    const [up, ...more] = runD();
    assert.equal(more.length, 0, 'one run -d for the job container');
    assert.equal(up![up!.indexOf('--name') + 1], name(7));
    assert.ok(!up!.includes('--env-file'));
    assert.deepEqual([up![up!.indexOf('--network') + 1], up![up!.indexOf('--network') + 2]], [name(7), '--no-dns']);
    assert.deepEqual(up!.slice(-3), [`werk-${repoSlug(root)}`, 'sleep', 'infinity']);
    assert.deepEqual(up!.filter((_, i) => up![i - 1] === '--mount'), [bind(wt), bind(join(root, '.werk', 'state', '7', 'claude')), bind(join(root, '.werk', 'state', '7', 'verify'))], 'a fixture worktree has no git mounts');
    assert.deepEqual(up!.filter((_, i) => up![i - 1] === '-v'), [`${name(7)}-node_modules:${join(wt, 'node_modules')}`]);
    assert.deepEqual(verb('volume', 'create'), [['volume', 'create', `${name(7)}-node_modules`]]);

    assert.deepEqual(verb('network', 'create'), [['network', 'create', '--internal', name(7)]], 'one network per job, shared by every container');
    assert.deepEqual(networks(), [name(7)]);
    for (const c of [...shots, up!]) assert.equal(c[c.indexOf('--network') + 1], name(7));

    const ex = execs();
    const setupCalls = ex.filter((c) => c.at(-1)!.startsWith('echo setup'));
    const envFile = setupCalls[0]![2]!;
    assert.ok(isJobEnv(7, envFile), envFile);
    assert.deepEqual(setupCalls, [['exec', '--env-file', envFile, '-w', wt, name(7), 'sh', '-c', 'echo setup >> "$FIXTURE/setup.log"']]);
    assert.equal(readFileSync(join(fixture, 'setup.log'), 'utf8'), 'setup\n');
    const agents = ex.filter((c) => c.at(-1)!.startsWith('stub-agent ') && c[5] === name(7));
    assert.equal(agents.length, 2, 'build and review');
    for (const c of agents) assert.deepEqual(c.slice(0, 8), ['exec', '--env-file', envFile, '-w', wt, name(7), 'sh', '-c']);
    assert.ok(agents[0]!.at(-1)!.startsWith(`stub-agent '${wt}/.werk-job/build.result.json' `), agents[0]!.at(-1));
    assert.match(agents[1]!.at(-1)!, /review\.code\.result\.json' /);
    assert.ok(journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.equal(ex.length, 6, 'intake, spec, setup, build, the gate command, review');

    // The probe runs once per container and werk process (the gate runs in a process of its own), with no env file, before anything else runs in it.
    assert.deepEqual(probes().map((c) => c[1]), [name(7, '-intake'), name(7, '-spec'), name(7), name(7)]);
    for (const c of probes()) assert.ok(!c.includes('--env-file') && c.includes('1.1.1.1:443') && c.includes('[2606:4700:4700::1111]:443'), c.join(' '));
    const all = calls();
    const at = (pred: (c: string[]) => boolean) => all.findIndex(pred);
    const probeAt = at((c) => isProbe(c) && c[1] === name(7));
    assert.ok(probeAt > at((c) => c[0] === 'run' && c.includes(name(7))));
    assert.ok(probeAt < at((c) => c.at(-1)!.startsWith('echo setup')));
    assert.ok(probeAt < at((c) => c.at(-1)!.startsWith(`stub-agent '${wt}`)));
    assert.equal(deleted().includes(name(7)), false, 'the job container outlives the run');
    assert.deepEqual(verb('network', 'delete'), []);
  });

  it('puts the proxy URL of a live proxy in every env file, and the proxy logs what the container asks for', () => {
    rmSync(root, { recursive: true, force: true });
    const ask = `node -e "const s=require('net').connect(new URL(process.env.HTTPS_PROXY).port,'127.0.0.1');s.write('CONNECT evil.example:443 HTTP/1.1\\\\r\\\\n\\\\r\\\\n');s.on('data',d=>{require('fs').appendFileSync(process.env.FIXTURE+'/proxy.seen',String(d).split('\\\\r')[0]+'\\\\n');s.destroy()})"`;
    setup(sandboxed(ask));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(join(fixture, 'proxy.seen'), 'utf8'), 'HTTP/1.1 403 Forbidden\n', 'the proxy answered on the port of the env file');
    assert.match(readFileSync(state(7, 'proxy.log'), 'utf8'), /^\S+ deny evil\.example:443\n$/);
    const urls = new Set(envs().map((e) => /^HTTPS_PROXY=(.*)$/m.exec(e.content)![1]));
    assert.ok(urls.size >= 1);
    for (const e of envs()) {
      const url = /^HTTPS_PROXY=(http:\/\/127\.0\.0\.1:\d+)$/m.exec(e.content)![1]!;
      for (const k of ['HTTP_PROXY', 'http_proxy', 'https_proxy']) assert.ok(e.content.includes(`\n${k}=${url}\n`), k);
      assert.ok(e.content.includes('\nNO_PROXY=localhost,127.0.0.1,::1\n') && e.content.includes('\nno_proxy=localhost,127.0.0.1,::1\n'));
    }
  });

  describe('a model profile', () => {
    it('with model_command runs in the container, never on the host', () => {
      setup(modelSandboxed());
      addIssue(7);
      const r = werk('run');
      assert.equal(r.code, 0, r.err);
      assert.equal(stage(7), 'ready-to-merge');
      const shots = runRm();
      assert.deepEqual(shots.map((c) => c[c.indexOf('--name') + 1]), [name(7, '-intake'), name(7, '-spec')]);
      const wt = worktree(7);
      const stubs = execs().filter((c) => c.at(-1)!.startsWith('stub-agent '));
      const oneShots = stubs.filter((c) => c[5] !== name(7));
      assert.deepEqual(oneShots.map((c) => c[5]), [name(7, '-intake'), name(7, '-spec')]);
      for (const c of oneShots) {
        assert.deepEqual(c.slice(6, 8), ['sh', '-c']);
        assert.match(c.at(-1)!, /^stub-agent .* m-x$/);
      }
      const agents = stubs.filter((c) => c[5] === name(7));
      assert.equal(agents.length, 2, 'build and review');
      for (const c of agents) assert.deepEqual([c[0], c[3], c[4], c[5], c[6], c[7]], ['exec', '-w', wt, name(7), 'sh', '-c']);
      assert.equal(stubLines(), stubs.length, 'every stub call is a container call');
      assert.match(r.err, /#7 +build +started \(model m-x\)/);
    });

    it('without model_command is a usage error: nothing started, no container call', () => {
      setup(modelSandboxed(''));
      addIssue(7);
      const r = werk('run');
      assert.equal(r.code, 2, r.err);
      assert.match(r.err, /profile "modeled" uses a model \("m-x"\); set \[run\] model_command/);
      assert.equal(journal().filter((e) => e.kind === 'started').length, 0);
      assert.equal(stubLines(), 0);
      assert.deepEqual(calls(), []);
    });

    it('runs a model build through container exec with its stream parsed and its usage recorded', () => {
      setup(modelSandboxed(claudeRun()));
      addIssue(7);
      const r = werk('run');
      assert.equal(r.code, 0, r.err);
      assert.equal(stage(7), 'ready-to-merge');
      const agents = execs().filter((c) => c.at(-1)!.startsWith('stub-claude '));
      assert.equal(agents.length, claudeCalls().length, 'every stub-claude call is a container call');
      const build = agents.find((c) => c[5] === name(7) && c.at(-1)!.includes('build.result.json'))!;
      assert.deepEqual([build[0], build[3], build[4], build[5], build[6], build[7]], ['exec', '-w', worktree(7), name(7), 'sh', '-c']);
      assert.match(build.at(-1)!, /^stub-claude --session-id [0-9a-f-]{36} --model m-x --result \S+ --prompt \S+ 'Read `.*` and follow it\. Work in `.*`\.'$/);
      const sid = claudeCalls('build')[0]!.sid;
      assert.deepEqual(journal().filter((e) => e.kind === 'started' && e.stage === 'build').map((e) => (e as { session?: string }).session), [sid]);
      assert.ok(!existsSync(state(7, 'build.log')), 'the live log is not in the job dir');
      assert.match(readFileSync(join(root, '.werk', 'state', 'live', '7', 'build.log'), 'utf8'), /init {2}session [0-9a-f-]{36} model m-x\n[\s\S]*tool {2}Bash echo hi\n[\s\S]*done {2}success in 1\.5s, 3 turns, 120 tokens\n$/);
      const report = journal().find((e) => e.kind === 'report' && e.stage === 'build' && e.valid)!;
      assert.ok(report.kind === 'report' && report.usage?.source === 'stream' && report.usage.tokens === 120);
    });

    it('a stall stop removes the job container, and the job waits for a person', () => {
      setup(modelSandboxed(claudeRun('stall_minutes = 0.01\n')));
      addIssue(7);
      mark('claude-stall');
      const r = werk('run');
      assert.equal(r.code, 0, r.err);
      assert.equal(stage(7), 'needs-human');
      const [stop] = journal().filter((e) => e.kind === 'stopped');
      assert.ok(stop && stop.kind === 'stopped' && stop.why === 'stall' && stop.stage === 'build');
      assert.ok(deleted().includes(name(7)), `the job container is removed: ${JSON.stringify(deleted())}`);
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.match(readFileSync(join(root, '.werk', 'state', 'live', '7', 'build.log'), 'utf8'), /werk {2}stopped: build stalled: no event from the agent for 0\.01 minutes; werk stopped it\n$/);
      assert.match(r.err, /#7 +build +stopped \(stall\)/);
    });
  });

  it('reuses the container when a review sends the job back to build', () => {
    addIssue(7);
    mark('changes-once');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(stubCalls('build'), 2);
    assert.equal(stubCalls('review.code'), 2);
    assert.equal(runD().length, 1);
    assert.equal(probes(name(7)).length, 3, 'one probe per container per werk process: the run and a gate process for each build');
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 1);
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('stub-agent ') && c[5] === name(7)).length, 4);
    assert.equal(verb('volume', 'create').length, 1);
    assert.equal(verb('network', 'create').length, 1);
  });

  it('reuses a container that still runs in a later werk run, with a new probe and an env file of its own, without setup', () => {
    addIssue(7);
    mark('changes-once');
    let runs = 0;
    for (let i = 0; i < 15 && stage(7) !== 'ready-to-merge'; i++, runs++) assert.equal(werk('run', '--once').code, 0);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(stubCalls('build'), 2);
    assert.equal(runD().length, 1);
    assert.equal(verb('inspect', name(7)).length >= 3, true, 'each later start looks the container up');
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 1);
    const jobRuns = probes(name(7)).length;
    assert.ok(jobRuns >= 2 && jobRuns <= 2 * runs, `${jobRuns} probes in ${runs} runs`);
    assert.equal(verb('network', 'create').length, 1, 'the network is reused');
    const writes = envs().filter((e) => isJobEnv(7, e.file));
    assert.ok(execs().filter((c) => c.includes(name(7))).every((c) => c.includes('--env-file')) && writes.length >= 2, 'every exec of the job container carries an env file');
    const ports = new Set(writes.map((e) => /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:(\d+)$/m.exec(e.content)![1]));
    assert.ok(ports.size >= 2, `each process's env file names its own proxy port: ${[...ports]}`);
  });

  it('hands the container only the allowed environment, in 0600 files that are gone with the container', () => {
    extraEnv.MY_VAR = 'listed-value';
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed().replace('[sandboxes.box]', '[sandboxes.box]\nenv = ["MY_VAR", "UNSET_ONE"]'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    const all = calls();
    assert.ok(all.length > 5);
    for (const c of all) {
      assert.ok(!c.some((a) => a.includes(TOKEN) || a.includes('ghp_nope') || a.includes('listed-value')), `no secret on argv: ${c.join(' ')}`);
      assert.ok(!c.includes('--ssh'), c.join(' '));
      // Only a repo command's exec passes -e: the blanked token and the WERK_* variables.
      const dash = c.filter((_, i) => c[i - 1] === '-e');
      assert.ok(isProbe(c) || dash.every((a) => a === 'CLAUDE_CODE_OAUTH_TOKEN=' || /^WERK_[A-Z]+=/.test(a)), c.join(' '));
      assert.ok(isProbe(c) || !c.some((a) => /^--env(=|$)/.test(a)), c.join(' '));
    }
    const seen = envs();
    assert.ok(seen.length >= 5);
    for (const e of seen) {
      assert.equal(e.mode, '600');
      assert.equal(e.cmd, 'exec');
      assert.deepEqual(
        e.content.trim().split('\n').map((l) => l.split('=')[0]),
        ['CLAUDE_CODE_OAUTH_TOKEN', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'CLAUDE_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'MY_VAR'],
      );
      assert.ok(e.content.includes(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`));
      assert.ok(e.content.includes('GIT_COMMITTER_EMAIL=ada@example.com\n'));
      assert.ok(e.content.includes(`CLAUDE_CONFIG_DIR=${join(root, '.werk', 'state', '7', 'claude')}\n`));
      assert.ok(e.content.includes('MY_VAR=listed-value\n'));
      assert.ok(!/GH_TOKEN|GITHUB_TOKEN|SSH_AUTH_SOCK|UNSET_ONE/.test(e.content));
    }
    for (const c of all.filter((c) => c[0] === 'run')) assert.ok(!c.includes('--env-file'), c.join(' '));
    for (const c of probes()) assert.ok(!c.includes('--env-file'), c.join(' '));
    for (const c of execs()) assert.ok(c.includes('--env-file'), c.join(' '));
    assert.deepEqual(jobEnvFiles(7), [], 'the job container keeps no env file once its processes end');
    assert.ok(!existsSync(cache(7, 'container.intake.env')) && !existsSync(cache(7, 'container.spec.env')), 'a one-shot removes its own');
    assert.ok(existsSync(state(7, 'claude')));
    assert.ok(envs().length > 0);
    for (const e of envs()) {
      assert.ok(!e.file.startsWith(root), `${e.file} is outside the main checkout`);
      assert.equal(e.mode, '600');
      assert.equal(statSync(dirname(e.file)).mode & 0o777, 0o700);
    }
    noStateEnvs(7);
  });

  it('on SIGTERM during a sandboxed build removes the container, its volume, its network and env file; a later run starts again', async () => {
    addIssue(7);
    mark('sleep');
    const child = spawn(process.execPath, [CLI, '-C', root, 'run'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(child);
    const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    await sleepUntil(() => existsSync(join(fixture, 'build.pid')));
    assert.ok(existsSync(join(fixture, 'build.pid')), 'the build runs in the container');
    assert.equal(jobEnvFiles(7).length, 1);
    child.kill('SIGTERM');
    assert.equal(await exited, 143);
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.deepEqual(jobEnvFiles(7), []);
    noStateEnvs(7);
    assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
    assert.deepEqual(networks(), []);
    assert.equal(stage(7), 'build');

    rmSync(join(fixture, 'sleep'));
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(runD().length, 2, 'the container is created again');
    assert.equal(verb('network', 'create').length, 2, 'and so is the network');
    assert.equal(readFileSync(join(fixture, 'setup.log'), 'utf8'), 'setup\nsetup\n', 'and setup runs again');
  });
});
