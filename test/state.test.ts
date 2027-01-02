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
      const file = store.liveLogFile({ issue }, 'build');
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

describe('StateStore.all', () => {
  it('names the file of a state file that does not parse', () => {
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    writeFileSync(join(root, '.werk', 'state', '7.json'), '{not json');
    assert.throws(() => new StateStore(root).all(), /7\.json: /);
  });
});

describe('StateStore: subjects', () => {
  const state = () => join(root, '.werk', 'state');

  it('keeps the issue paths and puts a routine under routines/', () => {
    const store = new StateStore(root);
    assert.equal(store.subjectDir({ issue: 12 }), join(state(), '12'));
    assert.equal(store.jobDir(12), join(state(), '12'));
    assert.equal(store.subjectDir({ routine: 'deps' }), join(state(), 'routines', 'deps'));
    assert.equal(store.exchangeDir({ issue: 12 }), join(state(), '12'));
    assert.equal(store.exchangeDir({ routine: 'deps' }), join(state(), 'routines', 'deps'));
    assert.equal(store.promptFile({ routine: 'deps' }, 'routine'), join(state(), 'routines', 'deps', 'routine.prompt.md'));
    assert.equal(store.resultFile({ routine: 'deps' }, 'routine'), join(state(), 'routines', 'deps', 'routine.result.json'));
    assert.equal(store.usageFile({ routine: 'deps' }, 'routine'), join(state(), 'routines', 'deps', 'routine.usage.json'));
    assert.equal(store.promptFile({ issue: 12 }, 'build'), join(state(), '12', 'build.prompt.md'));
    assert.equal(store.liveLogFile({ issue: 12 }, 'build'), join(state(), 'live', '12', 'build.log'));
    assert.equal(store.liveLogFile({ routine: 'deps' }, 'routine'), join(state(), 'live', 'routines', 'deps', 'routine.log'));
    assert.equal(store.liveMarker({ issue: 12 }, 'build'), join(state(), 'live', '12', 'build.pid'));
    assert.equal(store.liveMarker({ routine: 'deps' }, 'routine'), join(state(), 'live', 'routines', 'deps', 'routine.pid'));
  });

  it('locks a routine at routines/<name>.lock and names it in the busy message', async () => {
    const store = new StateStore(root, (n) => `W-${n}`);
    let seen: string | undefined;
    await store.withLock({ routine: 'deps' }, async () => {
      seen = join(state(), 'routines', 'deps.lock');
      assert.ok(existsSync(seen));
    });
    assert.equal(existsSync(join(state(), 'routines', 'deps.lock')), false);
    await store.withLock({ issue: 12 }, async () => assert.ok(existsSync(join(state(), '12.lock'))));
    for (const [subject, text] of [[{ issue: 12 }, 'issue W-12 is locked'], [{ routine: 'deps' }, 'routine deps is locked']] as const) {
      const lock = subject.issue === undefined ? join(state(), 'routines', 'deps.lock') : join(state(), '12.lock');
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'pid'), String(process.ppid));
      const busy = mock.method(Date, 'now', (() => { let t = 0; return () => (t += 40_000); })());
      try {
        await assert.rejects(store.withLock(subject, async () => {}), (e: Error) => e.message.startsWith(text));
      } finally {
        busy.mock.restore();
        rmSync(lock, { recursive: true, force: true });
      }
    }
  });

  it('keeps a job from before: its json and folder load, and a routines/ folder is ignored by all()', () => {
    const store = new StateStore(root);
    mkdirSync(join(state(), '7'), { recursive: true });
    writeFileSync(join(state(), '7.json'), JSON.stringify({ issue: 7, stage: 'build' }));
    writeFileSync(join(state(), '7', 'build.prompt.md'), 'p');
    store.subjectDir({ routine: 'deps' });
    store.claimLiveMarker({ routine: 'deps' }, 'routine');
    assert.equal(store.get(7)?.stage, 'build');
    assert.deepEqual(store.all().map((j) => j.issue), [7]);
    assert.equal(store.promptFile({ issue: 7 }, 'build'), join(state(), '7', 'build.prompt.md'));
    assert.deepEqual(store.liveAgents({ routine: 'deps' }), ['routine']);
    assert.deepEqual(store.liveAgents({ issue: 7 }), []);
    store.remove(7);
    assert.ok(existsSync(join(state(), 'routines', 'deps')));
  });
});

describe('live agent markers', () => {
  it('lists the actions whose process is alive and clears the markers of a process that is gone', () => {
    const store = new StateStore(root);
    store.claimLiveMarker({ issue: 7 }, 'build');
    store.claimLiveMarker({ issue: 7 }, 'review.code');
    writeFileSync(store.liveMarker({ issue: 7 }, 'intake'), '2147483646\n');
    assert.deepEqual(store.liveAgents({ issue: 7 }).sort(), ['build', 'review.code']);
    assert.equal(existsSync(store.liveMarker({ issue: 7 }, 'intake')), false, 'a dead pid is cleared');
    store.removeLiveMarker({ issue: 7 }, 'build');
    assert.deepEqual(store.liveAgents({ issue: 7 }), ['review.code']);
    assert.deepEqual(store.liveAgents({ issue: 8 }), []);
  });

  it('claims a marker exclusively', () => {
    const store = new StateStore(root);
    const file = store.liveMarker({ issue: 7 }, 'build');
    assert.equal(store.claimLiveMarker({ issue: 7 }, 'build'), undefined);
    assert.equal(readFileSync(file, 'utf8'), `${process.pid}\n`);
    assert.equal(store.claimLiveMarker({ issue: 7 }, 'build'), undefined, 'a marker of this process counts as claimed');
    writeFileSync(file, `${process.ppid}\n`);
    assert.equal(store.claimLiveMarker({ issue: 7 }, 'build'), process.ppid, 'another live pid refuses');
    assert.equal(readFileSync(file, 'utf8'), `${process.ppid}\n`);
    writeFileSync(file, '2147483646\n');
    assert.equal(store.claimLiveMarker({ issue: 7 }, 'build'), undefined);
    assert.equal(readFileSync(file, 'utf8'), `${process.pid}\n`, 'a dead pid is taken over');
    writeFileSync(file, '');
    assert.equal(store.claimLiveMarker({ issue: 7 }, 'build'), undefined);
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
      const file = store.liveMarker({ issue: 7 }, 'build');
      fake((tmp, f, n) => {
        if (n > 2) return real(tmp, f);
        writeFileSync(f, '2147483646\n');
        throw eexist();
      });
      assert.equal(store.claimLiveMarker({ issue: 7 }, 'build'), undefined);
      assert.equal(readFileSync(file, 'utf8'), `${process.pid}\n`);
      assert.deepEqual(readdirSync(dirname(file)), ['build.pid']);
    });

    it('returns the pid of a live winner and leaves its marker', () => {
      const store = new StateStore(root);
      const file = store.liveMarker({ issue: 7 }, 'build');
      fake((_t, f) => {
        writeFileSync(f, `${process.ppid}\n`);
        throw eexist();
      });
      assert.equal(store.claimLiveMarker({ issue: 7 }, 'build'), process.ppid);
      assert.equal(readFileSync(file, 'utf8'), `${process.ppid}\n`);
    });

    it('reports contended, without throwing, when the marker is always gone', () => {
      const store = new StateStore(root);
      const m = fake(() => {
        throw eexist();
      });
      assert.doesNotThrow(() => assert.equal(store.claimLiveMarker({ issue: 7 }, 'build'), 'contended'));
      assert.equal(m.mock.callCount(), 5);
      assert.deepEqual(readdirSync(dirname(store.liveMarker({ issue: 7 }, 'build'))), []);
    });
  });

  it('leaves no temp file behind and ignores files that are not markers', () => {
    const store = new StateStore(root);
    store.claimLiveMarker({ issue: 7 }, 'build');
    const dir = dirname(store.liveMarker({ issue: 7 }, 'build'));
    assert.deepEqual(readdirSync(dir), ['build.pid']);
    writeFileSync(store.liveMarker({ issue: 7 }, 'build') + '.123.tmp', '');
    assert.deepEqual(store.liveAgents({ issue: 7 }), ['build']);
    assert.deepEqual(readdirSync(dir).sort(), ['build.pid', 'build.pid.123.tmp']);
  });

  it('skips a marker that vanished between listing and reading', () => {
    const store = new StateStore(root);
    store.claimLiveMarker({ issue: 7 }, 'build');
    symlinkSync(join(root, 'missing'), store.liveMarker({ issue: 7 }, 'spec'));
    assert.deepEqual(store.liveAgents({ issue: 7 }), ['build']);
    assert.deepEqual(store.liveAgents({ issue: 9 }), []);
  });

  it('removes only a marker that names this process', () => {
    const store = new StateStore(root);
    store.claimLiveMarker({ issue: 7 }, 'build');
    writeFileSync(store.liveMarker({ issue: 7 }, 'build'), `${process.ppid}\n`);
    store.removeLiveMarker({ issue: 7 }, 'build');
    assert.deepEqual(store.liveAgents({ issue: 7 }), ['build']);
    writeFileSync(store.liveMarker({ issue: 7 }, 'build'), `${process.pid}\n`);
    store.removeLiveMarker({ issue: 7 }, 'build');
    assert.deepEqual(store.liveAgents({ issue: 7 }), []);
    assert.doesNotThrow(() => store.removeLiveMarker({ issue: 7 }, 'build'));
    assert.doesNotThrow(() => store.removeLiveMarker({ issue: 9 }, 'build'));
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
