// `werk agent` in sandboxed profiles: the container start lock, stops by a sibling process, markers, stalls and signals.

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { makeCtx, stopped } from '../src/engine.js';
import { addIssue, calls, claudeCalls, deleted, envs, execs, fixture, jobEnvFiles, journal, liveLog, mark, name, registerHooks, root, runD, sandboxedBeforeEach, setup, sleepUntil, stage, werk } from './run-harness.js';
import { claudeSandboxed, gone, markerFile, only, prompt, reports, sh, spawnAgent, startedE, toBuild } from './run-agent-harness.js';

registerHooks();

describe('werk run, sandboxed profiles', () => {
  beforeEach(sandboxedBeforeEach);

  describe('werk agent', () => {
    /** Holds the job's container start lock from this process, as a sibling `werk agent` mid-start would. */
    const holdStartLock = () => {
      const lock = join(root, '.werk', 'state', '7.start.lock');
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'pid'), `${process.pid}\n`);
      return lock;
    };
    const stopBuild = () => stopped(makeCtx(root, loadConfig(root)), 7, { stage: 'build', why: 'stall', reason: 'stopped by a sibling' });

    it('does not launch a job stopped by another process while it waits on the start lock', async () => {
      setup(claudeSandboxed());
      toBuild();
      rmSync(join(root, 'container.log'), { force: true });
      const lock = holdStartLock();
      const { exited } = spawnAgent(only(7, 'build'));
      await sleepUntil(() => existsSync(markerFile(7, 'build')));
      await new Promise((r) => setTimeout(r, 300));
      await stopBuild();
      rmSync(lock, { recursive: true, force: true });
      const r = await exited;
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'needs-human' });
      assert.equal(runD().length, 0, JSON.stringify(runD()));
      assert.equal(calls().filter((c) => c[0] === 'exec' && c.includes('stub-claude')).length, 0);
      assert.equal(claudeCalls('build').length, 0);
      assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
      assert.ok(!reports().some((e) => e.stage === 'build'));
      assert.ok(!existsSync(markerFile(7, 'build')));
      assert.doesNotMatch(r.err, /sandbox /);
    });

    it('does not rerun a job stopped between an invalid result and the rerun', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('invalid-first');
      mark('claude-slow');
      const a = only(7, 'build');
      const { exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      const lock = holdStartLock();
      await sleepUntil(() => existsSync(a.prompt_file!) && prompt(a).includes('werk rejected your result'));
      await stopBuild();
      rmSync(lock, { recursive: true, force: true });
      const r = await exited;
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'needs-human' });
      assert.equal(claudeCalls('build').length, 1);
      assert.equal(startedE().filter((e) => e.stage === 'build').length, 1);
      assert.deepEqual(reports().filter((e) => e.stage === 'build').map((e) => e.valid), [false]);
      assert.equal(runD().length, 1, JSON.stringify(runD()));
      assert.doesNotMatch(r.err, /sandbox /);
    });

    it('leaves a running agent\'s prompt alone in next, also once the process is gone while the journal says it runs', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('claude-stall');
      const a = only(7, 'build');
      const { child, exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      assert.ok(existsSync(markerFile(7, 'build')), 'a live agent leaves a marker');
      assert.equal(gone(Number(readFileSync(markerFile(7, 'build'), 'utf8'))), false, 'it names a live process');
      appendFileSync(a.prompt_file!, '\nKEEP THIS\n');
      assert.equal(werk('next', '--only', '7').code, 0);
      assert.match(prompt(a), /KEEP THIS/);
      child.kill('SIGTERM');
      const r = await exited;
      assert.equal(r.code, 143, r.err);
      assert.ok(!existsSync(markerFile(7, 'build')));
      // `started` is journaled and no report followed, so the journal says it still runs and next leaves the prompt alone.
      assert.equal(werk('next', '--only', '7').code, 0);
      assert.match(prompt(a), /KEEP THIS/);
    });

    it('refuses a second agent for a running action and leaves the first one\'s marker', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('claude-stall');
      const a = only(7, 'build');
      const { child, exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      const first = readFileSync(markerFile(7, 'build'), 'utf8');
      const calls = claudeCalls('build').length;
      const started = journal().filter((e) => e.kind === 'started').length;
      const r = sh(a);
      assert.equal(r.code, 2, r.err);
      const { error } = JSON.parse(r.out) as { error: string };
      assert.match(error, /already runs in werk agent \(pid \d+\)/);
      assert.ok(error.includes(`pid ${first.trim()}`), error);
      assert.equal(claudeCalls('build').length, calls);
      assert.equal(journal().filter((e) => e.kind === 'started').length, started);
      assert.equal(readFileSync(markerFile(7, 'build'), 'utf8'), first);
      child.kill('SIGTERM');
      assert.equal((await exited).code, 143);
      assert.ok(!existsSync(markerFile(7, 'build')));
    });

    it('exits 2 naming the action when the marker cannot be claimed, and starts nothing', () => {
      setup(claudeSandboxed());
      toBuild();
      const a = only(7, 'build');
      mkdirSync(dirname(markerFile(7, 'build')), { recursive: true });
      symlinkSync(join(root, 'missing'), markerFile(7, 'build'));
      const calls = claudeCalls('build').length;
      const started = journal().filter((e) => e.kind === 'started').length;
      const r = sh(a);
      assert.equal(r.code, 2, r.err);
      const { error } = JSON.parse(r.out) as { error: string };
      assert.match(error, /^#7 build is being claimed by another werk agent at the same moment; nothing started/);
      assert.equal(claudeCalls('build').length, calls);
      assert.equal(journal().filter((e) => e.kind === 'started').length, started);
    });

    it('ignores a marker whose process is gone', () => {
      setup(claudeSandboxed());
      toBuild();
      const a = only(7, 'build');
      mkdirSync(dirname(markerFile(7, 'build')), { recursive: true });
      writeFileSync(markerFile(7, 'build'), '2147483646\n');
      appendFileSync(a.prompt_file!, '\nSTALE\n');
      assert.equal(werk('next', '--only', '7').code, 0);
      assert.doesNotMatch(prompt(a), /STALE/);
      assert.ok(!existsSync(markerFile(7, 'build')), 'cleared');
    });

    it('stops a stalled agent: needs-human, journaled before the job container is removed, exit 0', () => {
      setup(claudeSandboxed('stall_minutes = 0.01\n'));
      toBuild();
      mark('claude-stall');
      const r = sh(only(7, 'build'));
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'needs-human' });
      assert.equal(stage(7), 'needs-human');
      const [stop] = journal().filter((e) => e.kind === 'stopped');
      assert.ok(stop && stop.kind === 'stopped' && stop.why === 'stall' && stop.stage === 'build');
      assert.equal(reports().filter((e) => e.stage === 'build').length, 0);
      assert.ok(deleted().includes(name(7)));
      const deletes = readFileSync(join(root, 'container.log.deletes'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { name: string; stopped: boolean });
      const mine = deletes.filter((d) => d.name === name(7));
      assert.ok(mine.length > 0 && mine.every((d) => d.stopped), `stopped is journaled before the container goes: ${JSON.stringify(mine)}`);
      assert.match(liveLog(7, 'build'), /werk {2}stopped: build stalled/);
      assert.ok(!existsSync(markerFile(7, 'build')));
    });

    it('prints a job that moved on and does nothing more', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('claude-stall');
      const a = only(7, 'build');
      const { exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      // A person drops the job while the agent runs; the agent then finishes (it ends with the container).
      const pid = Number(readFileSync(join(fixture, 'claude.pid'), 'utf8'));
      assert.equal(werk('drop', '7').code, 0);
      process.kill(pid, 'SIGTERM');
      const r = await exited;
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'dropped' });
      assert.ok(!journal().some((e) => e.kind === 'report' && e.stage === 'build'));
    });

    it('kills the agent on SIGTERM: exit 143, nothing reported, its one-shot removed', async () => {
      setup(claudeSandboxed());
      addIssue(7);
      mark('claude-hang');
      const a = only(7, 'intake');
      const { child, exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      assert.ok(existsSync(markerFile(7, 'intake')));
      const pid = Number(readFileSync(join(fixture, 'claude.pid'), 'utf8'));
      const envFile = execs().find((c) => c.at(-1)!.includes('stub-claude'))![2]!;
      const port = Number(/^HTTPS_PROXY=http:\/\/127\.0\.0\.1:(\d+)$/m.exec(envs().find((e) => e.file === envFile)!.content)![1]);
      const connects = (): Promise<string> =>
        new Promise((res) => {
          const socket = connect({ host: '127.0.0.1', port });
          socket.once('connect', () => (socket.destroy(), res('connected')));
          socket.once('error', (e: NodeJS.ErrnoException) => res(e.code ?? String(e)));
        });
      assert.equal(await connects(), 'connected', 'the proxy of this process listens');
      child.kill('SIGTERM');
      const r = await exited;
      assert.equal(r.code, 143, r.err);
      assert.equal(r.out, '');
      assert.equal(await connects(), 'ECONNREFUSED', 'no proxy outlives the process');
      assert.ok(!existsSync(envFile), 'its env file is removed');
      assert.ok(!journal().some((e) => e.kind === 'report'));
      assert.ok(gone(pid), 'the agent is gone');
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.ok(deleted().includes(name(7, '-intake')));
      assert.ok(!existsSync(markerFile(7, 'intake')));
    });

    it('removes the job container on an interrupt only when no other live werk agent of the job runs', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('claude-hang');
      const a = only(7, 'build');
      // A sibling that is alive keeps the container.
      mkdirSync(dirname(markerFile(7, 'review.code')), { recursive: true });
      writeFileSync(markerFile(7, 'review.code'), `${process.pid}\n`);
      const first = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      first.child.kill('SIGINT');
      assert.equal((await first.exited).code, 130);
      assert.equal(deleted().includes(name(7)), false, 'left to the sibling');
      assert.deepEqual(jobEnvFiles(7), [], 'the interrupted process removed its own env file');
      rmSync(markerFile(7, 'review.code'));
      const second = spawnAgent(only(7, 'build'));
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      second.child.kill('SIGTERM');
      assert.equal((await second.exited).code, 143);
      assert.ok(deleted().includes(name(7)), 'removed when nobody else needs it');
      assert.deepEqual(jobEnvFiles(7), [], 'no env file of the job container is left');
    });
  });
});
