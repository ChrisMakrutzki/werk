// The helpers that keep the host from writing or reading through a symlink a container planted.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { appendNoFollow, openOverwriteNoFollow, readFileNoFollow, writeFileNoFollow } from '../src/exec.js';
import { StateStore } from '../src/state.js';

let dir: string;
let outside: string;
let target: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'werk-safefs-'));
  outside = mkdtempSync(join(tmpdir(), 'werk-safefs-outside-'));
  target = join(outside, 'victim');
  writeFileSync(target, 'precious\n');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const overwrite = (path: string, content: string) => {
  const fd = openOverwriteNoFollow(path);
  writeSync(fd, content);
  closeSync(fd);
};

for (const [name, write] of [
  ['writeFileNoFollow', writeFileNoFollow],
  ['openOverwriteNoFollow', overwrite],
] as const) {
  describe(name, () => {
    it('replaces a symlink with a regular file and leaves the target alone', () => {
      const path = join(dir, 'f');
      symlinkSync(target, path);
      write(path, 'new\n');
      assert.ok(lstatSync(path).isFile());
      assert.equal(readFileSync(path, 'utf8'), 'new\n');
      assert.equal(readFileSync(target, 'utf8'), 'precious\n');
    });

    it('replaces a dangling symlink without creating its target', () => {
      const path = join(dir, 'f');
      const missing = join(outside, 'missing');
      symlinkSync(missing, path);
      write(path, 'new\n');
      assert.ok(lstatSync(path).isFile());
      assert.equal(readFileSync(path, 'utf8'), 'new\n');
      assert.throws(() => lstatSync(missing), { code: 'ENOENT' });
    });

    it('overwrites a regular file', () => {
      const path = join(dir, 'f');
      writeFileSync(path, 'old, and longer than the new content\n');
      write(path, 'new\n');
      assert.equal(readFileSync(path, 'utf8'), 'new\n');
    });

    it('throws on a directory and leaves it intact', () => {
      const path = join(dir, 'd');
      mkdirSync(path);
      writeFileSync(join(path, 'inner'), 'x');
      assert.throws(() => write(path, 'new\n'), (e: Error) => e.message.includes(path));
      assert.ok(lstatSync(path).isDirectory());
      assert.equal(readFileSync(join(path, 'inner'), 'utf8'), 'x');
    });
  });
}

describe('readFileNoFollow', () => {
  it('reads a regular file', () => {
    const path = join(dir, 'f');
    writeFileSync(path, 'hello\n');
    assert.equal(readFileNoFollow(path), 'hello\n');
  });

  it('refuses a symlink to a readable file, without returning its content', () => {
    const path = join(dir, 'f');
    symlinkSync(target, path);
    assert.throws(() => readFileNoFollow(path), new Error(`${path} is not a regular file`));
  });

  it('refuses a directory', () => {
    const path = join(dir, 'd');
    mkdirSync(path);
    assert.throws(() => readFileNoFollow(path), new Error(`${path} is not a regular file`));
  });

  it('refuses a FIFO without waiting for a writer', () => {
    const path = join(dir, 'fifo');
    assert.equal(spawnSync('mkfifo', [path]).status, 0);
    assert.throws(() => readFileNoFollow(path), new Error(`${path} is not a regular file`));
  });

  it('reports a missing file as it is', () => {
    assert.throws(() => readFileNoFollow(join(dir, 'nope')), { code: 'ENOENT' });
  });
});

describe('appendNoFollow', () => {
  it('appends to a regular file and refuses a symlink', () => {
    const path = join(dir, 'f');
    appendNoFollow(path, 'a\n');
    appendNoFollow(path, 'b\n');
    assert.equal(readFileSync(path, 'utf8'), 'a\nb\n');
    const link = join(dir, 'link');
    symlinkSync(target, link);
    assert.throws(() => appendNoFollow(link, 'x\n'));
    assert.equal(readFileSync(target, 'utf8'), 'precious\n');
  });

  it('refuses a FIFO with no reader at once instead of blocking', () => {
    const fifo = join(dir, 'fifo');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
    // In a child with a timeout, so a regression fails the test rather than hanging the suite.
    const script = `const { appendNoFollow, openAppendNoFollow } = require(${JSON.stringify(join(process.cwd(), 'dist/src/exec.js'))});
      for (const f of [() => openAppendNoFollow(process.argv[1]), () => appendNoFollow(process.argv[1], 'x\\n')]) {
        try { f(); console.log('opened'); } catch (e) { console.log(e.code ?? e.message); }
      }`;
    const r = spawnSync(process.execPath, ['-e', script, fifo], { encoding: 'utf8', timeout: 5000 });
    assert.equal(r.error, undefined, 'the open must not block');
    assert.equal(r.stdout, 'ENXIO\nENXIO\n');
    assert.ok(lstatSync(fifo).isFIFO());
  });
});

describe('StateStore.exchangeDir', () => {
  it('refuses a .werk-job that is a symlink, and creates nothing in its target', () => {
    const worktree = join(dir, 'wt');
    mkdirSync(worktree);
    const hostDir = join(outside, 'host');
    mkdirSync(hostDir);
    symlinkSync(hostDir, join(worktree, '.werk-job'));
    const store = new StateStore(dir);
    assert.throws(() => store.exchangeDir({ issue: 7 }, worktree), new Error(`${join(worktree, '.werk-job')} is not a directory`));
    assert.throws(() => store.promptFile({ issue: 7 }, 'build', undefined, worktree), /is not a directory/);
    assert.deepEqual(readdirSync(hostDir), []);
  });

  it('refuses a .werk-job swapped for a link after a successful call, and clearResults touches nothing', () => {
    const worktree = join(dir, 'wt');
    mkdirSync(worktree);
    const store = new StateStore(dir);
    store.exchangeDir({ issue: 7 }, worktree);
    const hostDir = join(outside, 'host');
    mkdirSync(hostDir);
    writeFileSync(join(hostDir, 'build.result.json'), '{}');
    rmSync(join(worktree, '.werk-job'), { recursive: true });
    symlinkSync(hostDir, join(worktree, '.werk-job'));
    assert.throws(() => store.exchangeDir({ issue: 7 }, worktree), /is not a directory/);
    assert.throws(() => store.promptFile({ issue: 7 }, 'build', undefined, worktree), /is not a directory/);
    assert.throws(() => store.resultFile({ issue: 7 }, 'build', undefined, worktree), /is not a directory/);
    assert.throws(() => store.clearResults(7, 'build', worktree), /is not a directory/);
    assert.deepEqual(readdirSync(hostDir), ['build.result.json']);
  });

  it('creates and reuses a real .werk-job', () => {
    const worktree = join(dir, 'wt');
    mkdirSync(worktree);
    const store = new StateStore(dir);
    const d = store.exchangeDir({ issue: 7 }, worktree);
    assert.ok(lstatSync(d).isDirectory());
    assert.equal(store.exchangeDir({ issue: 7 }, worktree), d);
  });
});
