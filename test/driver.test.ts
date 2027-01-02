// The driver lock (.werk/state/driver.json): one driver per project, `werk run` or a session, through the real CLI.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type DriverLock, startDetached } from '../src/driver.js';
import { addIssue, CLI, env, fixture, procs, registerHooks, root, sleepUntil, stage, stubCalls, werk } from './run-harness.js';

registerHooks();

const lockFile = () => join(root, '.werk', 'state', 'driver.json');
const lock = (): DriverLock | undefined => (existsSync(lockFile()) ? (JSON.parse(readFileSync(lockFile(), 'utf8')) as DriverLock) : undefined);
const plant = (l: Partial<DriverLock>) => {
  mkdirSync(join(root, '.werk', 'state'), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(lockFile(), JSON.stringify({ mode: 'run', started: now, seen: now, ...l }));
};
/** A process that is alive for the test, and one that is gone. */
const liveProcess = () => {
  const p = spawn('sleep', ['30']);
  procs.push(p);
  return p.pid!;
};
const deadPid = () => spawnSync('true').pid!;
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

describe('driver lock', () => {
  it('of many claims racing for a stale lock, exactly one takes it', async () => {
    plant({ mode: 'session', seen: hoursAgo(3) });
    const claims = Array.from({ length: 6 }, () => {
      const c = spawn(process.execPath, [CLI, '-C', root, 'driver', 'claim'], { env: env(), stdio: 'ignore' });
      procs.push(c);
      return new Promise<number | null>((r) => c.on('close', (code) => r(code)));
    });
    const codes = await Promise.all(claims);
    assert.deepEqual(codes.sort(), [0, 2, 2, 2, 2, 2]);
  });

  it('werk run holds it with its pid while it runs and removes it when it exits on SIGTERM', async () => {
    addIssue(7);
    writeFileSync(join(fixture, 'sleep'), '');
    const child = spawn(process.execPath, [CLI, '-C', root, 'run', '--only', '7'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(child);
    const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    for (let i = 0; i < 300 && stubCalls('build') === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([lock()?.mode, lock()?.pid, lock()?.only], ['run', child.pid, 7]);
    const status = werk('driver', 'status');
    assert.match(status.out, new RegExp(`^werk run \\(pid ${child.pid}, only #7\\) since \\d\\d:\\d\\d, seen \\d\\d:\\d\\d\\nrunning: #7 build\\n$`));
    assert.match(werk('status').out, new RegExp(`\\ndriver: werk run \\(pid ${child.pid}, only #7\\)`));
    child.kill('SIGTERM');
    assert.equal(await exited, 143);
    assert.equal(lock(), undefined);
    assert.equal(werk('driver', 'status').out, 'no driver\n');
  });

  it('a second werk run refuses while a live one holds it, and changes nothing', () => {
    addIssue(7);
    const pid = liveProcess();
    plant({ pid });
    const r = werk('run');
    assert.equal(r.code, 2);
    assert.match(r.err, new RegExp(`^werk: another driver works this project: werk run \\(pid ${pid}\\) since .*; run one driver per project at a time\\n$`));
    assert.equal(lock()?.pid, pid, 'the holder keeps its lock');
    assert.equal(stage(7), undefined, 'nothing claimed');
  });

  it('werk run takes over the lock of a run that is gone, says so, and removes it at the end', () => {
    addIssue(7);
    const pid = deadPid();
    plant({ pid });
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, new RegExp(`^\\d\\d:\\d\\d:\\d\\d {2}werk {2,}took over the driver lock of werk run \\(pid ${pid}\\) since .*, not running$`, 'm'));
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(lock(), undefined);
  });

  it('werk next refuses while a live werk run drives the project', () => {
    addIssue(7);
    plant({ pid: liveProcess() });
    const r = werk('next');
    assert.equal(r.code, 2);
    assert.match(r.err, /^werk: werk run \(pid \d+\) since .* drives this project; run one driver per project at a time\n$/);
    assert.equal(stage(7), undefined);
  });

  it('a session claims it, keeps it fresh through next, and releases it; werk run refuses it meanwhile', () => {
    addIssue(7);
    const c = werk('driver', 'claim');
    assert.equal(c.code, 0, c.err);
    assert.equal(c.out, 'driver lock claimed for this session\n');
    assert.deepEqual([lock()?.mode, lock()?.pid], ['session', undefined]);
    writeFileSync(lockFile(), JSON.stringify({ ...lock(), seen: hoursAgo(1) }));
    assert.equal(werk('next').code, 0);
    assert.ok(Date.now() - Date.parse(lock()!.seen) < 60_000, 'next refreshed it');
    const again = werk('driver', 'claim');
    assert.equal(again.code, 2);
    assert.match(again.err, /^werk: a session driver since .* drives this project; run one driver per project at a time \(--force replaces it, once that session has ended\)\n$/);
    const r = werk('run');
    assert.equal(r.code, 2);
    assert.match(r.err, /\(werk driver release, once that session has ended\)\n$/);
    assert.equal(werk('driver', 'release').out, 'driver lock released\n');
    assert.equal(lock(), undefined);
    assert.equal(werk('driver', 'release').out, 'no session holds the driver lock\n');
  });

  it('a session lock unseen for over two hours is stale: werk run takes it over', () => {
    plant({ mode: 'session', started: hoursAgo(5), seen: hoursAgo(3) });
    assert.match(werk('driver', 'status').out, /^a session driver since .*, stale\n$/);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /^\d\d:\d\d:\d\d {2}werk {2,}took over the driver lock of a session driver since .*, stale$/m);
    assert.equal(lock(), undefined);
  });

  it('claim --force replaces a live holder and names it', () => {
    plant({ mode: 'session' });
    const r = werk('--json', 'driver', 'claim', '--force');
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out) as { claimed: boolean; replaced: DriverLock };
    assert.deepEqual([out.claimed, out.replaced.mode], [true, 'session']);
    assert.equal(lock()?.mode, 'session');
  });

  it('a lock that does not parse is replaced', () => {
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    writeFileSync(lockFile(), '{torn');
    assert.equal(werk('driver', 'status').out, 'no driver\n');
    assert.equal(werk('driver', 'claim').code, 0);
    assert.equal(lock()?.mode, 'session');
  });

  it('driver takes status, claim [--force] or release', () => {
    for (const args of [['driver'], ['driver', 'halt'], ['driver', 'status', '--force'], ['driver', 'claim', 'x'], ['driver', 'pause', '--now']]) {
      const r = werk(...args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.err, /usage: werk driver status\|claim \[--force\]\|release\|start \[--only <issue>\]\|pause\|resume\|stop \[--now\]|--force goes with werk driver claim|--now goes with werk driver stop/);
    }
  });

  it('pause, resume and stop need a live driver; a session driver cannot be stopped from outside', () => {
    for (const sub of ['pause', 'resume', 'stop']) {
      const r = werk('driver', sub);
      assert.equal(r.code, 2);
      assert.equal(r.err, `werk: no driver works this project; nothing to ${sub}\n`);
    }
    assert.equal(werk('driver', 'claim').code, 0);
    const r = werk('driver', 'stop');
    assert.equal(r.code, 2);
    assert.match(r.err, /a session driver stops in its session/);
  });

  it('a paused session driver claims nothing through next, and claims again after resume', () => {
    addIssue(7);
    assert.equal(werk('driver', 'claim').code, 0);
    assert.match(werk('driver', 'pause').out, /^paused a session driver since .*: it claims no ready issue until werk driver resume; jobs in flight go on\n$/);
    assert.equal(werk('driver', 'pause').out, 'already paused\n');
    assert.match(werk('driver', 'status').out, /, paused\n$/);
    assert.equal(werk('next').code, 0);
    assert.equal(stage(7), undefined, 'not claimed while paused');
    assert.equal(werk('driver', 'resume').out, 'resumed: the driver claims ready issues again\n');
    assert.equal(werk('next').code, 0);
    assert.equal(stage(7), 'intake');
    assert.equal(lock()?.paused, undefined);
  });
});

describe('startDetached', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'werk-detached-'));

  it('rejects with the spawn error, and leaves no unhandled error behind', async () => {
    const d = dir();
    await assert.rejects(startDetached([process.execPath, '-e', ''], { cwd: join(d, 'missing'), log: join(d, 'watch.log') }), /ENOENT/);
  });

  it('resolves for a child that exits at once, and says how it ended', async () => {
    const d = dir();
    const log = join(d, 'watch.log');
    const h = await startDetached([process.execPath, '-e', 'console.log("hello"); process.exit(3)'], { cwd: d, log });
    await sleepUntil(() => h.exited() !== undefined);
    assert.equal(h.exited(), '3');
    assert.match(readFileSync(log, 'utf8'), /hello/);
  });

  it('reports a running child as not exited', async () => {
    const d = dir();
    const h = await startDetached(['sleep', '30'], { cwd: d, log: join(d, 'watch.log') });
    try {
      assert.equal(h.exited(), undefined);
    } finally {
      process.kill(h.pid, 'SIGTERM');
    }
  });
});
