// StateStore.remove clears one issue's state, job dir and live-log folder, and leaves other issues alone.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { StateStore, withPidLock } from '../src/state.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-state-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('StateStore.remove', () => {
  it("clears the issue's live-log folder and keeps another issue's", () => {
    const store = new StateStore(root);
    const write = (issue: number, content: string) => {
      const file = store.liveLogFile(issue, 'build');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    };
    const log7 = write(7, 'seven\n');
    const log8 = write(8, 'eight\n');
    assert.ok(existsSync(log7));

    store.remove(7);

    assert.equal(existsSync(join(root, '.werk', 'state', 'live', '7')), false);
    assert.equal(readFileSync(log8, 'utf8'), 'eight\n');
    assert.doesNotThrow(() => store.remove(9));
  });
});

describe('live agent markers', () => {
  it('lists the actions whose process is alive and clears the markers of a process that is gone', () => {
    const store = new StateStore(root);
    store.writeLiveMarker(7, 'build');
    store.writeLiveMarker(7, 'review.code');
    writeFileSync(store.liveMarker(7, 'intake'), '2147483646\n');
    assert.deepEqual(store.liveAgents(7).sort(), ['build', 'review.code']);
    assert.equal(existsSync(store.liveMarker(7, 'intake')), false, 'a dead pid is cleared');
    store.removeLiveMarker(7, 'build');
    assert.deepEqual(store.liveAgents(7), ['review.code']);
    assert.deepEqual(store.liveAgents(8), []);
  });
});

describe('withPidLock', () => {
  it('runs holders one at a time, takes over a lock of a dead process, and gives up after the deadline', async () => {
    const lock = join(root, 'x.lock');
    const order: string[] = [];
    const hold = (name: string) =>
      withPidLock(lock, 5000, 'busy', async () => {
        order.push(`${name} in`);
        await new Promise((r) => setTimeout(r, 30));
        order.push(`${name} out`);
      });
    await Promise.all([hold('a'), hold('b')]);
    assert.deepEqual(order, ['a in', 'a out', 'b in', 'b out']);
    assert.equal(existsSync(lock), false);

    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), '2147483646');
    assert.equal(await withPidLock(lock, 5000, 'busy', async () => 'ran'), 'ran');

    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), String(process.ppid));
    await assert.rejects(withPidLock(lock, 100, 'busy: held', async () => 'ran'), /busy: held/);
    assert.equal(existsSync(lock), true, 'a live holder keeps it');
  });
});
