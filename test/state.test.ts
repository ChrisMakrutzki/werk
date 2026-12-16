// StateStore.remove clears one issue's state, job dir and live-log folder, and leaves other issues alone.

import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, readdirSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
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
    store.claimLiveMarker(7, 'build');
    store.claimLiveMarker(7, 'review.code');
    writeFileSync(store.liveMarker(7, 'intake'), '2147483646\n');
    assert.deepEqual(store.liveAgents(7).sort(), ['build', 'review.code']);
    assert.equal(existsSync(store.liveMarker(7, 'intake')), false, 'a dead pid is cleared');
    store.removeLiveMarker(7, 'build');
    assert.deepEqual(store.liveAgents(7), ['review.code']);
    assert.deepEqual(store.liveAgents(8), []);
  });

  it('claims a marker exclusively', () => {
    const store = new StateStore(root);
    const file = store.liveMarker(7, 'build');
    assert.equal(store.claimLiveMarker(7, 'build'), undefined);
    assert.equal(readFileSync(file, 'utf8'), `${process.pid}\n`);
    assert.equal(store.claimLiveMarker(7, 'build'), undefined, 'a marker of this process counts as claimed');
    writeFileSync(file, `${process.ppid}\n`);
    assert.equal(store.claimLiveMarker(7, 'build'), process.ppid, 'another live pid refuses');
    assert.equal(readFileSync(file, 'utf8'), `${process.ppid}\n`);
    writeFileSync(file, '2147483646\n');
    assert.equal(store.claimLiveMarker(7, 'build'), undefined);
    assert.equal(readFileSync(file, 'utf8'), `${process.pid}\n`, 'a dead pid is taken over');
    writeFileSync(file, '');
    assert.equal(store.claimLiveMarker(7, 'build'), undefined);
    assert.equal(readFileSync(file, 'utf8'), `${process.pid}\n`, 'an empty marker is taken over');
  });

  describe('losing the race', () => {
    const real = fs.linkSync;
    const fake = (impl: (tmp: string, file: string, calls: number) => void) => {
      let calls = 0;
      const m = mock.method(fs, 'linkSync', (tmp: string, file: string) => impl(tmp, file, ++calls));
      syncBuiltinESMExports();
      return m;
    };
    const eexist = () => Object.assign(new Error('exists'), { code: 'EEXIST' });
    afterEach(() => {
      mock.restoreAll();
      fs.linkSync = real;
      syncBuiltinESMExports();
    });

    it('takes over a marker that is stale on the re-read, then claims it', () => {
      const store = new StateStore(root);
      const file = store.liveMarker(7, 'build');
      fake((tmp, f, n) => {
        if (n > 2) return real(tmp, f);
        writeFileSync(f, '2147483646\n');
        throw eexist();
      });
      assert.equal(store.claimLiveMarker(7, 'build'), undefined);
      assert.equal(readFileSync(file, 'utf8'), `${process.pid}\n`);
      assert.deepEqual(readdirSync(dirname(file)), ['build.pid']);
    });

    it('returns the pid of a live winner and leaves its marker', () => {
      const store = new StateStore(root);
      const file = store.liveMarker(7, 'build');
      fake((_t, f) => {
        writeFileSync(f, `${process.ppid}\n`);
        throw eexist();
      });
      assert.equal(store.claimLiveMarker(7, 'build'), process.ppid);
      assert.equal(readFileSync(file, 'utf8'), `${process.ppid}\n`);
    });

    it('reports contended, without throwing, when the marker is always gone', () => {
      const store = new StateStore(root);
      const m = fake(() => {
        throw eexist();
      });
      assert.doesNotThrow(() => assert.equal(store.claimLiveMarker(7, 'build'), 'contended'));
      assert.equal(m.mock.callCount(), 5);
      assert.deepEqual(readdirSync(dirname(store.liveMarker(7, 'build'))), []);
    });
  });

  it('leaves no temp file behind and ignores files that are not markers', () => {
    const store = new StateStore(root);
    store.claimLiveMarker(7, 'build');
    const dir = dirname(store.liveMarker(7, 'build'));
    assert.deepEqual(readdirSync(dir), ['build.pid']);
    writeFileSync(store.liveMarker(7, 'build') + '.123.tmp', '');
    assert.deepEqual(store.liveAgents(7), ['build']);
    assert.deepEqual(readdirSync(dir).sort(), ['build.pid', 'build.pid.123.tmp']);
  });

  it('skips a marker that vanished between listing and reading', () => {
    const store = new StateStore(root);
    store.claimLiveMarker(7, 'build');
    symlinkSync(join(root, 'missing'), store.liveMarker(7, 'spec'));
    assert.deepEqual(store.liveAgents(7), ['build']);
    assert.deepEqual(store.liveAgents(9), []);
  });

  it('removes only a marker that names this process', () => {
    const store = new StateStore(root);
    store.claimLiveMarker(7, 'build');
    writeFileSync(store.liveMarker(7, 'build'), `${process.ppid}\n`);
    store.removeLiveMarker(7, 'build');
    assert.deepEqual(store.liveAgents(7), ['build']);
    writeFileSync(store.liveMarker(7, 'build'), `${process.pid}\n`);
    store.removeLiveMarker(7, 'build');
    assert.deepEqual(store.liveAgents(7), []);
    assert.doesNotThrow(() => store.removeLiveMarker(7, 'build'));
    assert.doesNotThrow(() => store.removeLiveMarker(9, 'build'));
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
