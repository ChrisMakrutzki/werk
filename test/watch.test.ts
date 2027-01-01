// `werk run --watch` against a fixture source: it stays up when idle, starts new issues, backs off failures, reloads its
// config and restarts itself in place when werk's code changes.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { DriverLock } from '../src/driver.js';
import { addIssue, CLI, config, env, fixture, mark, procs, registerHooks, root, setup, stage, stubCalls, werk } from './run-harness.js';

registerHooks();

const FAST = '[run]\npoll = "200ms"\nmax_backoff = "300ms"\n';
const lock = (): DriverLock | undefined => {
  const f = join(root, '.werk', 'state', 'driver.json');
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as DriverLock) : undefined;
};

/** Starts `werk run --watch` with these arguments; `err()` is its stderr so far. */
function watcher(...args: string[]) {
  const child: ChildProcess = spawn(process.execPath, [CLI, '-C', root, 'run', '--watch', ...args], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(child);
  let out = '';
  let err = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (err += d));
  const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return { child, exited, out: () => out, err: () => err };
}

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('werk run --watch', () => {
  it('stays up when idle, picks up an issue that turns ready, goes idle again, and exits 143 on SIGTERM', async () => {
    setup(config('stub', FAST));
    const w = watcher();
    await until('the lock', () => lock()?.mode === 'watch');
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(w.child.exitCode, null, 'still up with nothing to do');
    assert.match(werk('driver', 'status').out, /^werk run --watch \(pid \d+\) since /);
    addIssue(7);
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    addIssue(8);
    await until('#8 ready to merge', () => stage(8) === 'ready-to-merge');
    assert.equal(w.child.exitCode, null);
    w.child.kill('SIGTERM');
    assert.equal(await w.exited, 143);
    assert.match(w.out(), /^#7 ready-to-merge/m);
    assert.match(w.out(), /^#8 ready-to-merge/m);
    assert.equal(lock(), undefined);
  });

  it('starts a new issue at once when the source folder changes, long before the poll', async () => {
    setup(config('stub', '[run]\npoll = "1h"\n'));
    const w = watcher();
    await until('the lock', () => lock()?.mode === 'watch');
    await new Promise((r) => setTimeout(r, 300));
    addIssue(7);
    await until('#7 claimed', () => stage(7) !== undefined, 10_000);
    w.child.kill('SIGTERM');
    await w.exited;
  });

  it('with --only exits 0 once that job is done', async () => {
    setup(config('stub', FAST).replace('auto = "never"', 'auto = "always"'));
    addIssue(7);
    addIssue(8);
    const w = watcher('--only', '7');
    assert.equal(await w.exited, 0, w.err());
    assert.equal(stage(7), 'done');
    assert.equal(stage(8), undefined, 'only #7');
  });

  it('tries a failing exec action again after a backoff, not in a tight loop, and the job goes on once it passes', async () => {
    setup(config('stub', FAST));
    // The gate's `werk` exits 2 twice (a werk error, not a failed gate), then works.
    const real = readFileSync(join(root, 'bin', 'werk'), 'utf8');
    writeFileSync(join(root, 'bin', 'werk'), `#!/bin/sh\nfor a; do if [ "$a" = gate ]; then n=$(cat "${root}/gate-fails" 2>/dev/null || echo 0); if [ "$n" -lt 2 ]; then echo $((n + 1)) > "${root}/gate-fails"; perl -MTime::HiRes=time -e 'printf "%d\\n", time * 1000' >> "${root}/gate-times"; exit 2; fi; fi; done\n${real.split('\n').slice(1).join('\n')}`);
    chmodSync(join(root, 'bin', 'werk'), 0o755);
    addIssue(7);
    const w = watcher();
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    const times = readFileSync(join(root, 'gate-times'), 'utf8').trim().split('\n').map(Number);
    assert.equal(times.length, 2);
    assert.ok(times[1]! - times[0]! >= 250, `backed off ${times[1]! - times[0]!}ms`);
    assert.match(w.err(), /#7 gate: trying again in 300ms/);
    w.child.kill('SIGTERM');
    assert.equal(await w.exited, 143);
  });

  it('forgets the backoff of an action its job no longer has: an idle watcher then waits for the poll', async () => {
    setup(config('stub', '[run]\npoll = "1h"\nmax_backoff = "300ms"\n'));
    const real = readFileSync(join(root, 'bin', 'werk'), 'utf8');
    writeFileSync(join(root, 'bin', 'werk'), `#!/bin/sh\nfor a; do if [ "$a" = gate ]; then exit 2; fi; done\n${real.split('\n').slice(1).join('\n')}`);
    chmodSync(join(root, 'bin', 'werk'), 0o755);
    addIssue(7);
    const w = watcher();
    await until('the gate failed', () => /#7 gate: trying again/.test(w.err()));
    assert.equal(werk('drop', '7').code, 0);
    await new Promise((r) => setTimeout(r, 800));
    const seen = lock()!.seen;
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(lock()!.seen, seen, 'no pass while idle: it waits for the poll');
    w.child.kill('SIGTERM');
    await w.exited;
  });

  it('reloads an edited config, and keeps the last one while an edit does not load', async () => {
    setup(config('stub', FAST));
    const w = watcher();
    await until('the lock', () => lock()?.mode === 'watch');
    const file = join(root, '.werk', 'config.toml');
    const good = readFileSync(file, 'utf8');
    writeFileSync(file, `${good}\nnot toml [[\n`);
    await until('a warning', () => /the config does not load, keeping the last one/.test(w.err()));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(w.err().match(/the config does not load/g)!.length, 1, 'said once');
    writeFileSync(file, good.replace('concurrency = 2', 'concurrency = 1'));
    await until('config reloaded', () => /^config reloaded$/m.test(w.err()));
    addIssue(7);
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    w.child.kill('SIGTERM');
    await w.exited;
  });

  it('keeps the last routines while a routine file does not load, and still exits on SIGTERM', async () => {
    setup(config('stub', FAST));
    const w = watcher();
    await until('the lock', () => lock()?.mode === 'watch');
    mkdirSync(join(root, '.werk', 'routines'), { recursive: true });
    writeFileSync(join(root, '.werk', 'routines', 'half.md'), '---\nevery: 7d\nagent: nope\n---\nhalf written\n');
    await until('a warning', () => /the config does not load, keeping the last one: routines are invalid/.test(w.err()));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(w.child.exitCode, null, 'still up');
    // Every werk command refuses the bad file too; once it is fixed, the watcher goes on.
    rmSync(join(root, '.werk', 'routines', 'half.md'));
    addIssue(7);
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    w.child.kill('SIGTERM');
    assert.equal(await w.exited, 143);
  });

  it('restarts itself in place when its own code changes, keeping its pid and lock', async () => {
    setup(config('stub', FAST));
    const self = join(root, 'self.js');
    writeFileSync(self, '');
    const w = spawn(process.execPath, [CLI, '-C', root, 'run', '--watch'], { env: { ...env(), WERK_TEST_SELF_FILE: self }, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(w);
    let err = '';
    w.stderr.on('data', (d) => (err += d));
    const exited = new Promise<number | null>((r) => w.on('close', (code) => r(code)));
    await until('the lock', () => lock()?.mode === 'watch');
    const started = lock()!.started;
    // The lock comes before the loop notes werk's mtime; the first pass's `seen` comes after.
    await until('a first pass', () => lock()!.seen !== started);
    const later = new Date(Date.now() + 5000);
    utimesSync(self, later, later);
    await until('the restart', () => /^werk changed on disk, restarting$/m.test(err));
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(w.exitCode, null, 'still running');
    assert.deepEqual([lock()?.mode, lock()?.pid, lock()?.started], ['watch', w.pid, started]);
    addIssue(7);
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    w.kill('SIGTERM');
    assert.equal(await exited, 143);
    assert.equal(lock(), undefined);
  });

  it('leaves an action rejected twice alone until its job changes, then starts it again', async () => {
    setup(config('stub', FAST));
    mark('always-invalid');
    addIssue(7);
    const w = watcher();
    await until('the give-up', () => /result rejected twice, left for a person/.test(w.err()));
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(stubCalls('build'), 2, 'not started again while the job stands still');
    rmSync(join(fixture, 'always-invalid'));
    writeFileSync(join(root, 'spec.md'), '# Spec, amended\n');
    assert.equal(werk('spec', 'edit', '7', '--file', join(root, 'spec.md')).code, 0);
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    assert.equal(stubCalls('build'), 3);
    w.child.kill('SIGTERM');
    await w.exited;
  });

  it('refuses --once with --watch', () => {
    const r = werk('run', '--once', '--watch');
    assert.equal(r.code, 2);
    assert.match(r.err, /--once and --watch do not go together/);
  });
});
