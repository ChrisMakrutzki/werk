// `werk driver start` and `[run] launch`: the watcher outlives the command, the lock refuses a second one.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CLI, addIssue, extraEnv, registerHooks, root, setup, config, sleepUntil, werk } from './run-harness.js';

registerHooks();

const lock = () => JSON.parse(readFileSync(join(root, '.werk', 'state', 'driver.json'), 'utf8')) as { mode: string; pid: number; started: string };
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const kill = async (pid: number) => {
  process.kill(pid, 'SIGTERM');
  await sleepUntil(() => !alive(pid));
  assert.ok(!alive(pid));
};

describe('werk driver start', () => {
  it('starts a detached watcher that holds the lock, and a second start refuses', async () => {
    addIssue(7, 'new');
    const r = werk('driver', 'start', '--only', '7');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^werk run --watch \(pid \d+, only #7\) since \d\d:\d\d, seen \d\d:\d\d\n$/);
    const held = lock();
    try {
      assert.equal(held.mode, 'watch');
      assert.ok(alive(held.pid), 'the watcher outlived the command');
      assert.ok(existsSync(join(root, '.werk', 'state', 'watch.log')));
      const again = werk('driver', 'start');
      assert.equal(again.code, 2, again.err);
      assert.ok(again.err.includes(`werk run --watch (pid ${held.pid}`), again.err);
      assert.deepEqual(lock(), held);
    } finally {
      await kill(held.pid);
    }
  });

  it('launch gets the same quoted command line in {command} and $WERK_COMMAND', async () => {
    const f1 = join(root, 'env.txt');
    const f2 = join(root, 'arg.txt');
    const launch = `printf %s "$WERK_COMMAND" > '${f1}'; printf %s "{command}" > '${f2}'; nohup sh -c "$WERK_COMMAND" >/dev/null 2>&1 &`;
    setup(config('stub', `[run]\nlaunch = ${JSON.stringify(launch)}`));
    addIssue(7, 'new');
    const r = werk('driver', 'start', '--only', '7');
    assert.equal(r.code, 0, r.err);
    const held = lock();
    try {
      const line = readFileSync(f1, 'utf8');
      assert.equal(readFileSync(f2, 'utf8'), line);
      assert.ok(line.includes('run --watch --only 7'), line);
      assert.ok(line.includes(`-C ${root}`) || line.includes(`-C '${root}'`), line);
      assert.ok(line.includes(process.execPath) && line.includes(CLI), line);
    } finally {
      await kill(held.pid);
    }
  });

  it('exits 1 with the stderr of a launch that fails, and waits for no lock', () => {
    setup(config('stub', `[run]\nlaunch = "echo boom >&2; exit 3"`));
    const began = Date.now();
    const r = werk('driver', 'start');
    assert.equal(r.code, 1);
    assert.equal(r.err.trim(), 'werk: [run] launch exited 3: boom');
    assert.ok(Date.now() - began < 10_000);
    assert.ok(!existsSync(join(root, '.werk', 'state', 'driver.json')));
  });

  it('reports the whole stderr of a launch that writes more than a pipe buffer', () => {
    setup(config('stub', `[run]\nlaunch = "head -c 200000 /dev/zero | tr '\\\\0' x >&2; exit 3"`));
    const r = werk('driver', 'start');
    assert.equal(r.code, 1);
    assert.equal(r.err.trim(), `werk: [run] launch exited 3: ${'x'.repeat(200000)}`);
  });

  it('fails at once when a background child holds the stderr of a failed launch', () => {
    setup(config('stub', `[run]\nlaunch = "echo boom >&2; sleep 5 & exit 3"`));
    const began = Date.now();
    const r = werk('driver', 'start');
    assert.equal(r.code, 1);
    assert.equal(r.err.trim(), 'werk: [run] launch exited 3: boom');
    assert.ok(Date.now() - began < 3_000);
  });

  it('exits 1 after the wait when launch starts nothing', () => {
    setup(config('stub', `[run]\nlaunch = "true"`));
    extraEnv.WERK_TEST_START_WAIT_MS = '500';
    const began = Date.now();
    const s = werk('driver', 'start');
    assert.equal(s.code, 1, s.err);
    assert.ok(Date.now() - began >= 500);
    assert.match(s.err, /the watcher did not take the driver lock within 500 ms; its output is wherever \[run\] launch sends it/);
  });

  it('rejects a bad --only, an extra word and an empty launch with exit 2', () => {
    assert.equal(werk('driver', 'start', '--only', 'x').code, 2);
    assert.equal(werk('driver', 'start', 'now').code, 2);
    writeFileSync(join(root, '.werk', 'config.local.toml'), '[run]\nlaunch = ""\n');
    assert.equal(werk('driver', 'start').code, 2, 'an empty launch is a config error');
  });
});
