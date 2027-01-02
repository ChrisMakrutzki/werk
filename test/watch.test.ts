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

  it('watches the files source folder from the start when it does not exist yet, long before the poll', async () => {
    setup(config('stub', '[run]\npoll = "1h"\n').replace('kind = "fixture"\ndir = "fixture"', 'kind = "files"'));
    assert.equal(existsSync(join(root, '.werk', 'issues')), false);
    const w = watcher();
    await until('the lock', () => lock()?.mode === 'watch');
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(w.err(), /not watching/);
    assert.equal(werk('issue', 'new', 'First issue', '--ready', '--no-edit').code, 0);
    await until('#1 claimed', () => stage(1) !== undefined, 10_000);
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
    assert.match(w.err(), /werk {2,}watching: \d+ ready, \d+ in progress, only #7 · checks every 200ms/);
  });

  it('says it is watching and goes idle once, across several wakes', async () => {
    setup(config('stub', FAST));
    const w = watcher();
    const idle = /werk {2,}idle: nothing ready; next check \d\d:\d\d, or at once on a new issue$/gm;
    await until('the idle line', () => idle.test(w.err()));
    const start = w.err().match(/^\d\d:\d\d:\d\d {2}werk {2,}watching: 0 ready, 0 in progress · checks every 200ms and on each change in .+$/gm);
    assert.equal(start?.length, 1, w.err());
    assert.ok(w.err().search(/watching:/) < w.err().search(/idle:/));
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(w.err().match(idle)?.length, 1, w.err());
    w.child.kill('SIGTERM');
    await w.exited;
  });

  it('a job ends an idle spell silently, and the next idle gets one new line', async () => {
    setup(config('stub', FAST));
    const w = watcher();
    const idle = /werk {2,}idle: nothing ready/g;
    const count = () => w.err().match(idle)?.length ?? 0;
    await until('the first idle line', () => count() === 1);
    addIssue(7);
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    await until('the second idle line', () => count() === 2);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(count(), 2, w.err());
    const err = w.err();
    const first = err.search(/#7 /);
    assert.ok(first >= 0);
    const lines = [...err.matchAll(/idle: nothing ready/g)].map((m) => m.index!);
    assert.ok(lines[0]! < first && lines[1]! > err.lastIndexOf('#7 '), err);
    w.child.kill('SIGTERM');
    await w.exited;
  });

  it('says idle: paused while paused, and the ready form again on resume', async () => {
    setup(config('stub', FAST));
    const w = watcher();
    await until('the idle line', () => /idle: nothing ready/.test(w.err()));
    assert.equal(werk('driver', 'pause').code, 0);
    const paused = /werk {2,}idle: paused; werk driver resume to claim again$/gm;
    await until('the paused idle line', () => paused.test(w.err()));
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(w.err().match(paused)?.length, 1, w.err());
    assert.equal(werk('driver', 'resume').code, 0);
    await until('the ready form again', () => (w.err().match(/idle: nothing ready/g)?.length ?? 0) === 2);
    w.child.kill('SIGTERM');
    await w.exited;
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
    assert.match(w.err(), /#7 +gate +trying again in 300ms/);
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
    await until('the gate failed', () => /#7 +gate +trying again/.test(w.err()));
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
    await until('config reloaded', () => /^\d\d:\d\d:\d\d {2}werk {2,}config reloaded$/m.test(w.err()));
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
    await until('the restart', () => /^\d\d:\d\d:\d\d {2}werk {2,}werk changed on disk, restarting$/m.test(err));
    // The re-executed process handles SIGTERM only once it runs its loop, which goes idle at once.
    await until('the restarted watcher idle', () => /idle: nothing ready/.test(err.slice(err.indexOf('werk changed on disk, restarting'))), 60_000);
    assert.equal(w.exitCode, null, 'still running');
    assert.deepEqual([lock()?.mode, lock()?.pid, lock()?.started], ['watch', w.pid, started]);
    addIssue(7);
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge', 60_000);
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

  /** A config whose builds wait for `go-<n>` in the fixture before they write their result. */
  function gatedBuilds(): void {
    setup(config('stub', FAST).replace('[stages.build]\nagent = "stub"', '[stages.build]\nagent = "gated"').replace('[agents.modeled]', '[agents.gated]\ncommand = "gated-agent {result_file} {prompt_file}"\n[agents.modeled]'));
    writeFileSync(join(root, 'bin', 'gated-agent'), `#!/bin/sh\nn=$(echo "$1" | sed -n 's|.*/#\\([0-9]*\\)/.*|\\1|p'); [ -n "$n" ] || n=$(basename "$(dirname "$(dirname "$1")")" | sed 's/[^0-9]//g'); touch "$FIXTURE/building-$n"; while [ ! -e "$FIXTURE/go-$n" ]; do sleep 0.05; done; exec stub-agent "$@"\n`);
    chmodSync(join(root, 'bin', 'gated-agent'), 0o755);
  }

  it('pause claims nothing new while a job in flight goes on; resume claims again', async () => {
    gatedBuilds();
    addIssue(7);
    const w = watcher();
    await until('#7 building', () => existsSync(join(fixture, 'building-7')));
    const p = werk('driver', 'pause');
    assert.equal(p.code, 0, p.err);
    await until('the watcher paused', () => /^\d\d:\d\d:\d\d {2}werk {2,}paused: claiming nothing new; jobs in flight go on$/m.test(w.err()), 5_000);
    assert.match(werk('driver', 'status').out, /^werk run --watch \(pid \d+\) since .*, paused\n/);
    addIssue(8);
    writeFileSync(join(fixture, 'go-7'), '');
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(stage(8), undefined, '#8 not claimed while paused');
    assert.equal(werk('driver', 'resume').code, 0);
    await until('the watcher resumed', () => /^\d\d:\d\d:\d\d {2}werk {2,}resumed: claiming again$/m.test(w.err()), 5_000);
    await until('#8 building', () => existsSync(join(fixture, 'building-8')));
    writeFileSync(join(fixture, 'go-8'), '');
    await until('#8 ready to merge', () => stage(8) === 'ready-to-merge');
    w.child.kill('SIGTERM');
    assert.equal(await w.exited, 143);
  });

  it('a paused plain werk run finishes the job in flight, claims nothing new and exits 0', async () => {
    gatedBuilds();
    addIssue(7);
    mark('go-8');
    const run = spawn(process.execPath, [CLI, '-C', root, 'run'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(run);
    let err = '';
    run.stderr.on('data', (d) => (err += d));
    const exited = new Promise<number | null>((r) => run.on('close', (code) => r(code)));
    await until('#7 building', () => existsSync(join(fixture, 'building-7')));
    const p = werk('driver', 'pause');
    assert.equal(p.code, 0, p.err);
    assert.match(werk('driver', 'status').out, /^werk run \(pid \d+\) since .*, paused\n/);
    addIssue(8);
    writeFileSync(join(fixture, 'go-7'), '');
    assert.equal(await exited, 0, err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(stage(8), undefined, '#8 not claimed while paused');
    assert.match(err, /^\d\d:\d\d:\d\d {2}werk {2,}paused: claiming nothing new; jobs in flight go on$/m);
    assert.equal(lock(), undefined);
    assert.equal(werk('driver', 'resume').code, 2, 'no live driver; the pause ended with the run');
    const again = werk('run');
    assert.equal(again.code, 0, again.err);
    assert.equal(stage(8), 'ready-to-merge');
  });

  it('reports an agent that finishes while a failing next backs off, without waiting for the backoff', async () => {
    gatedBuilds();
    writeFileSync(join(root, '.werk', 'config.toml'), readFileSync(join(root, '.werk', 'config.toml'), 'utf8').replace('max_backoff = "300ms"', 'max_backoff = "1h"'));
    addIssue(7);
    const w = watcher();
    await until('#7 building', () => existsSync(join(fixture, 'building-7')));
    writeFileSync(join(fixture, 'ready-fails'), '');
    await until('next failed', () => /werk next failed: fixture: the board does not answer: trying again in 60s/.test(w.err()), 5_000).catch((e) => assert.fail(`${e.message}\n${w.err()}`));
    writeFileSync(join(fixture, 'go-7'), '');
    await until('#7 reported', () => stage(7) !== 'build', 5_000);
    w.child.kill('SIGTERM');
    assert.equal(await w.exited, 143);
  });

  it('stop starts nothing more, waits for the running agent, reports it and exits 0', async () => {
    gatedBuilds();
    addIssue(7);
    const w = watcher();
    await until('#7 building', () => existsSync(join(fixture, 'building-7')));
    const s = werk('driver', 'stop');
    assert.equal(s.code, 0, s.err);
    assert.match(s.out, /^stopping werk run --watch \(pid \d+\) since .*: it starts nothing more, waits for what runs, then exits\n$/);
    await until('the watcher stopping', () => /^\d\d:\d\d:\d\d {2}werk {2,}stopping: starting nothing more, waiting for what runs$/m.test(w.err()), 5_000);
    assert.match(werk('driver', 'status').out, /, stopping\n/);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(w.child.exitCode, null, 'waits for the build');
    writeFileSync(join(fixture, 'go-7'), '');
    assert.equal(await w.exited, 0, w.err());
    assert.equal(stage(7), 'gate', 'the build was reported; the gate did not start');
    assert.equal(lock(), undefined);
  });

  it('a paused watcher that restarts itself in place stays paused', async () => {
    setup(config('stub', FAST));
    const self = join(root, 'self.js');
    writeFileSync(self, '');
    const w = spawn(process.execPath, [CLI, '-C', root, 'run', '--watch'], { env: { ...env(), WERK_TEST_SELF_FILE: self }, stdio: ['ignore', 'ignore', 'pipe'] });
    procs.push(w);
    let err = '';
    w.stderr.on('data', (d) => (err += d));
    const exited = new Promise<number | null>((r) => w.on('close', (code) => r(code)));
    await until('the lock', () => lock()?.mode === 'watch');
    assert.equal(werk('driver', 'pause').code, 0);
    await until('paused', () => /^\d\d:\d\d:\d\d {2}werk {2,}paused: /m.test(err), 5_000);
    const later = new Date(Date.now() + 5000);
    utimesSync(self, later, later);
    await until('the restart', () => /^\d\d:\d\d:\d\d {2}werk {2,}werk changed on disk, restarting$/m.test(err));
    // The re-executed process handles SIGTERM only once it runs its loop, which says it is idle: paused.
    await until('the restarted watcher idle', () => /idle: paused/.test(err.slice(err.indexOf('werk changed on disk, restarting'))), 60_000);
    addIssue(7);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(lock()?.paused, true);
    assert.equal(stage(7), undefined, 'claims nothing after the restart');
    w.kill('SIGTERM');
    assert.equal(await exited, 143);
  });

  it('stop exits 0 after a failure it recovered from', async () => {
    setup(config('stub', FAST));
    const real = readFileSync(join(root, 'bin', 'werk'), 'utf8');
    writeFileSync(join(root, 'bin', 'werk'), `#!/bin/sh\nfor a; do if [ "$a" = gate ] && [ ! -e "${root}/gate-failed" ]; then touch "${root}/gate-failed"; exit 2; fi; done\n${real.split('\n').slice(1).join('\n')}`);
    chmodSync(join(root, 'bin', 'werk'), 0o755);
    addIssue(7);
    const w = watcher();
    await until('#7 ready to merge', () => stage(7) === 'ready-to-merge');
    assert.match(w.err(), /#7 +gate +trying again/);
    assert.equal(werk('driver', 'stop').code, 0);
    assert.equal(await w.exited, 0, w.err());
  });

  it('stop --now sends SIGTERM: the agents stop and it exits 143', async () => {
    gatedBuilds();
    addIssue(7);
    const w = watcher();
    await until('#7 building', () => existsSync(join(fixture, 'building-7')));
    const s = werk('driver', 'stop', '--now');
    assert.equal(s.code, 0, s.err);
    assert.match(s.out, /^sent SIGTERM to werk run --watch/);
    assert.equal(await w.exited, 143);
    assert.equal(stage(7), 'build');
    assert.equal(lock(), undefined);
  });

  it('refuses --once with --watch', () => {
    const r = werk('run', '--once', '--watch');
    assert.equal(r.code, 2);
    assert.match(r.err, /--once and --watch do not go together/);
  });
});
