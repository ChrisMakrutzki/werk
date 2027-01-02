// LocalGit's rebase and patch comparison against a temp repo with a local bare origin; gh is never called.
// Also: werk's git never runs repo hooks, and refuses repo config that names a program.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ExecError } from '../src/exec.js';
import { BaseDivergedError, BaseMovedError, LandWaitError } from '../src/ports.js';
import { GitHubProposals, GitWorktrees, gitEnv, LocalGit, summarizeChecks, UnsafeGitConfigError, unsafeGitConfig, WtWorktrees } from '../src/git.js';

let dir: string;
let work: string;
let local: LocalGit;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();

function commit(cwd: string, file: string, content: string, msg: string) {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
}

/** A fresh clone on a feature branch with one commit changing feature.txt; origin/main then moves via `other`. */
function scenario(name: string, baseMove: (other: string) => void): string {
  const origin = join(dir, `${name}-origin.git`);
  const seed = join(dir, `${name}-seed`);
  const wt = join(dir, `${name}-wt`);
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  commit(seed, 'feature.txt', '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n', 'init');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(seed, 'push', '-q', origin, 'main');
  git(dir, 'clone', '-q', origin, wt);
  git(wt, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(wt, 'feature.txt'), '1\n2\n3\n4\n5\n6\n7\n8\n9\nten\n');
  git(wt, 'commit', '-q', '-am', 'feature change');
  baseMove(seed);
  git(seed, 'push', '-q', origin, 'main');
  git(wt, 'fetch', '-q', 'origin', 'main');
  return wt;
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'werk-git-'));
  local = new LocalGit(dir);
  (local as unknown as { defaultBranchName: string }).defaultBranchName = 'main';
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe('LocalGit rebase', () => {
  it('a clean rebase returns the old head, and the branch contains the base', async () => {
    const wt = scenario('clean', (o) => commit(o, 'other.txt', 'x\n', 'unrelated'));
    const head = git(wt, 'rev-parse', 'HEAD');
    assert.equal(await local.containsBase(wt), false);
    assert.deepEqual(await local.rebaseOntoBase(wt), { from: head });
    assert.equal(await local.containsBase(wt), true);
    assert.notEqual(git(wt, 'rev-parse', 'HEAD'), head);
  });

  it('a conflicting rebase returns null and leaves the worktree as it was', async () => {
    const wt = scenario('conflict', (o) => commit(o, 'feature.txt', '1\n2\n3\n4\n5\n6\n7\n8\n9\nTEN\n', 'conflicting'));
    const head = git(wt, 'rev-parse', 'HEAD');
    assert.equal(await local.rebaseOntoBase(wt), null);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), head);
    assert.ok(!existsSync(join(wt, '.git', 'rebase-merge')) && !existsSync(join(wt, '.git', 'rebase-apply')));
    assert.equal(git(wt, 'status', '--porcelain'), '');
    assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
  });
});

describe('LocalGit revs and baseTip', () => {
  it('revs returns HEAD and the merge-base; with origin moved, base is the old fork point', async () => {
    const wt = scenario('revs', (o) => commit(o, 'other.txt', 'x\n', 'unrelated'));
    const fork = git(wt, 'rev-parse', 'HEAD~1');
    const tip = git(wt, 'rev-parse', 'origin/main');
    const revs = await local.revs(wt);
    assert.equal(revs.head, git(wt, 'rev-parse', 'HEAD'));
    assert.equal(revs.base, fork);
    assert.notEqual(revs.base, tip);
  });

  it('baseTip fetches, then returns the moved tip', async () => {
    const wt = scenario('tip', () => undefined);
    const origin = join(dir, 'tip-origin.git');
    const seed = join(dir, 'tip-seed');
    commit(seed, 'later.txt', 'y\n', 'moves origin');
    git(seed, 'push', '-q', origin, 'main');
    const moved = git(seed, 'rev-parse', 'HEAD');
    assert.notEqual(git(wt, 'rev-parse', 'origin/main'), moved, 'not fetched yet');
    assert.equal(await local.baseTip(wt), moved);
    assert.equal(git(wt, 'rev-parse', 'origin/main'), moved);
  });
});

describe('LocalGit patchUnchanged', () => {
  it('is true after a rebase over unrelated base commits', async () => {
    const wt = scenario('same', (o) => commit(o, 'other.txt', 'x\n', 'unrelated'));
    const r = await local.rebaseOntoBase(wt);
    assert.equal(await local.patchUnchanged(wt, r!.from), true);
  });

  it('is true after a rebase where the base changed a context line next to the branch hunk', async () => {
    const wt = scenario('context', (o) => commit(o, 'feature.txt', '1\n2\n3\n4\n5\n6\n7\neight\n9\n10\n', 'changes the context'));
    const r = await local.rebaseOntoBase(wt);
    assert.ok(r);
    assert.equal(await local.patchUnchanged(wt, r.from), true);
  });

  it('is true after a rebase where the base adds lines above the hunk', async () => {
    const wt = scenario('shift', (o) => commit(o, 'feature.txt', '0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n', 'prepends a line'));
    const r = await local.rebaseOntoBase(wt);
    assert.ok(r);
    assert.equal(await local.patchUnchanged(wt, r.from), true);
  });

  it('is false when the added lines differ after the rebase', async () => {
    const wt = scenario('differs', (o) => commit(o, 'other.txt', 'x\n', 'unrelated'));
    const r = await local.rebaseOntoBase(wt);
    assert.ok(r);
    writeFileSync(join(wt, 'feature.txt'), '1\n2\n3\n4\n5\n6\n7\n8\n9\nTEN!\n');
    git(wt, 'commit', '-q', '--amend', '-a', '--no-edit');
    assert.equal(await local.patchUnchanged(wt, r.from), false);
  });

  it('is false when there are no commits to compare (empty output)', async () => {
    const wt = scenario('empty', (o) => commit(o, 'other.txt', 'x\n', 'unrelated'));
    assert.equal(await local.patchUnchanged(wt, git(wt, 'rev-parse', 'origin/main')), false);
  });

  it('is false when git fails', async () => {
    const wt = scenario('bad', (o) => commit(o, 'other.txt', 'x\n', 'unrelated'));
    assert.equal(await local.patchUnchanged(wt, 'deadbeefdeadbeef'), false);
  });
});

describe('LocalGit fetchBase', () => {
  it('updates origin/main only; the local branch and working tree stay', async () => {
    const wt = scenario('fetch', () => {});
    git(wt, 'checkout', '-q', 'main');
    const localTip = git(wt, 'rev-parse', 'main');
    const peer = join(dir, 'fetch-peer');
    git(dir, 'clone', '-q', join(dir, 'fetch-origin.git'), peer);
    commit(peer, 'new.txt', 'n\n', 'new on origin');
    git(peer, 'push', '-q', 'origin', 'main');
    const tip = git(peer, 'rev-parse', 'HEAD');
    const f = new LocalGit(wt);
    (f as unknown as { defaultBranchName: string }).defaultBranchName = 'main';
    await f.fetchBase();
    assert.equal(git(wt, 'rev-parse', 'origin/main'), tip);
    assert.equal(git(wt, 'rev-parse', 'main'), localTip);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), localTip);
    assert.equal(existsSync(join(wt, 'new.txt')), false);
    assert.equal(git(wt, 'status', '--porcelain'), '');
  });
});

describe('LocalGit updateCheckout', () => {
  /** A clone of a bare origin on main, with origin/main moved on by `other.txt`. */
  function checkout(name: string, move = true): { clone: string; f: LocalGit } {
    const clone = scenario(name, (o) => {
      if (move) commit(o, 'other.txt', 'x\n', 'moved');
    });
    git(clone, 'checkout', '-q', 'main');
    const f = new LocalGit(clone);
    (f as unknown as { defaultBranchName: string }).defaultBranchName = 'main';
    return { clone, f };
  }

  it('fast-forwards a clean checkout on the default branch', async () => {
    const { clone, f } = checkout('uc-ff');
    assert.deepEqual(await f.updateCheckout(), { branch: 'main', moved: true });
    assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'origin/main'));
    assert.ok(existsSync(join(clone, 'other.txt')));
  });

  it('does nothing when already up to date', async () => {
    const { clone, f } = checkout('uc-equal', false);
    const head = git(clone, 'rev-parse', 'HEAD');
    assert.deepEqual(await f.updateCheckout(), { branch: 'main', moved: false });
    assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
  });

  it('leaves a checkout with a modified tracked file alone', async () => {
    const { clone, f } = checkout('uc-dirty');
    const head = git(clone, 'rev-parse', 'HEAD');
    writeFileSync(join(clone, 'feature.txt'), 'local\n');
    const r = await f.updateCheckout();
    assert.match(r.reason ?? '', /local changes/);
    assert.equal(r.moved, false);
    assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
    assert.equal(readFileSync(join(clone, 'feature.txt'), 'utf8'), 'local\n');
  });

  it('fast-forwards despite an untracked file origin does not add', async () => {
    const { clone, f } = checkout('uc-untracked');
    writeFileSync(join(clone, 'scratch.txt'), 's\n');
    assert.deepEqual(await f.updateCheckout(), { branch: 'main', moved: true });
    assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'origin/main'));
    assert.ok(existsSync(join(clone, 'scratch.txt')));
  });

  it('leaves a checkout on another branch alone', async () => {
    const { clone, f } = checkout('uc-branch');
    git(clone, 'checkout', '-q', 'feature');
    const head = git(clone, 'rev-parse', 'HEAD');
    const r = await f.updateCheckout();
    assert.equal(r.reason, 'on branch feature, not main');
    assert.equal(r.moved, false);
    assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
  });

  it('leaves a detached HEAD alone', async () => {
    const { clone, f } = checkout('uc-detached');
    git(clone, 'checkout', '-q', '--detach');
    const r = await f.updateCheckout();
    assert.equal(r.reason, 'HEAD is detached');
    assert.equal(r.moved, false);
  });

  it("reports git's error when HEAD cannot be read, not a detached HEAD", async () => {
    const { clone, f } = checkout('uc-badhead');
    writeFileSync(join(clone, '.git', 'HEAD'), 'ref: refs/heads/..bad\n');
    const reason = (await f.updateCheckout()).reason ?? '';
    assert.notEqual(reason, 'HEAD is detached');
    assert.match(reason, /No such ref: HEAD/);
  });

  it('leaves a local main with commits origin lacks alone', async () => {
    const { clone, f } = checkout('uc-ahead');
    commit(clone, 'local.txt', 'l\n', 'local commit');
    const head = git(clone, 'rev-parse', 'HEAD');
    const r = await f.updateCheckout();
    assert.equal(r.reason, 'main has commits not on origin/main');
    assert.equal(r.moved, false);
    assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
  });
});

describe('LocalGit changedRanges and head', () => {
  it('returns the old-side hunk ranges, an insertion as [a, a], a deleted file whole, skipping added files', async () => {
    const wt = scenario('ranges', () => {});
    const nums = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1)).join('\n') + '\n';
    commit(wt, 'a.txt', nums(30), 'a');
    commit(wt, 'gone.txt', nums(5), 'gone');
    commit(wt, 'old.txt', nums(4), 'old');
    const before = git(wt, 'rev-parse', 'HEAD');
    assert.equal(await local.head(wt), before);
    writeFileSync(join(wt, 'a.txt'), nums(30).replace('\n5\n', '\nfive\n').replace('\n6\n', '\n6\nnew\n').replace('\n20\n21\n', '\n'));
    git(wt, 'rm', '-q', 'gone.txt');
    git(wt, 'mv', 'old.txt', 'moved.txt');
    commit(wt, 'added.txt', 'x\n', 'added');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'change');
    const ranges = await local.changedRanges(wt, before);
    assert.deepEqual(ranges.filter((r) => r.file === 'a.txt'), [
      { file: 'a.txt', start: 5, end: 5 },
      { file: 'a.txt', start: 6, end: 6 },
      { file: 'a.txt', start: 20, end: 21 },
    ]);
    assert.deepEqual(ranges.filter((r) => r.file === 'gone.txt'), [{ file: 'gone.txt', start: 1, end: 5 }]);
    assert.deepEqual(ranges.filter((r) => r.file === 'old.txt'), [{ file: 'old.txt', start: 1, end: 4 }], 'a rename counts as a delete of the old path');
    assert.ok(!ranges.some((r) => r.file === 'added.txt' || r.file === 'moved.txt'));
  });

  it('reads the path only from the diff header, not from deleted lines that start with "-- "', async () => {
    const wt = scenario('ranges-comment', () => {});
    const lines = ['-- x', ...Array.from({ length: 10 }, (_, i) => `l${i + 2}`), '-- /dev/null', ...Array.from({ length: 10 }, (_, i) => `l${i + 13}`)];
    commit(wt, 'q.sql', lines.join('\n') + '\n', 'q');
    const before = git(wt, 'rev-parse', 'HEAD');
    const next = lines.slice(1).map((l) => (l === 'l5' ? 'five' : l)).filter((l) => l !== '-- /dev/null');
    next[next.length - 2] = 'late';
    commit(wt, 'q.sql', next.join('\n') + '\n', 'change');
    const ranges = await local.changedRanges(wt, before);
    assert.deepEqual(ranges, [
      { file: 'q.sql', start: 1, end: 1 },
      { file: 'q.sql', start: 5, end: 5 },
      { file: 'q.sql', start: 12, end: 12 },
      { file: 'q.sql', start: 21, end: 21 },
    ]);
  });

  it('throws when git fails', async () => {
    const wt = scenario('ranges-bad', () => {});
    await assert.rejects(local.changedRanges(wt, 'deadbeefdeadbeef'));
  });
});

describe('LocalGit addedRanges', () => {
  it('returns the new-side ranges of added lines: a change, an insertion, a new file; none for deletions and deleted files', async () => {
    const wt = scenario('added-ranges', () => {});
    const nums = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1)).join('\n') + '\n';
    commit(wt, 'a.txt', nums(30), 'a');
    commit(wt, 'gone.txt', nums(5), 'gone');
    const before = git(wt, 'rev-parse', 'HEAD');
    writeFileSync(join(wt, 'a.txt'), nums(30).replace('\n5\n', '\nfive\n').replace('\n6\n', '\n6\nnew\nnew2\n').replace('\n20\n21\n', '\n'));
    git(wt, 'rm', '-q', 'gone.txt');
    commit(wt, 'added.txt', 'x\ny\nz\n', 'added');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'change');
    const ranges = await local.addedRanges(wt, before);
    assert.deepEqual(ranges, [
      { file: 'a.txt', start: 5, end: 5 },
      { file: 'a.txt', start: 7, end: 8 },
      { file: 'added.txt', start: 1, end: 3 },
    ]);
  });

  it('reads the path only from the diff header, not from added lines that start with "++ "', async () => {
    const wt = scenario('added-ranges-comment', () => {});
    commit(wt, 'q.txt', 'a\nb\nc\n', 'q');
    const before = git(wt, 'rev-parse', 'HEAD');
    commit(wt, 'q.txt', 'a\n++ b/evil\nc\n', 'change');
    assert.deepEqual(await local.addedRanges(wt, before), [{ file: 'q.txt', start: 2, end: 2 }]);
  });

  it('throws when git fails', async () => {
    const wt = scenario('added-ranges-bad', () => {});
    await assert.rejects(local.addedRanges(wt, 'deadbeefdeadbeef'));
  });
});

describe('LocalGit diffRanges', () => {
  const nums = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1)).join('\n') + '\n';

  it('returns the new-side hunk ranges against the merge-base: a modified hunk, a pure deletion as [c, c], an added file whole, a deleted file as [0, 0]', async () => {
    const wt = scenario('diff-ranges', (o) => commit(o, 'late.txt', 'x\n', 'base moved'));
    commit(wt, 'a.txt', nums(30), 'a');
    commit(wt, 'gone.txt', nums(5), 'gone');
    writeFileSync(join(wt, 'a.txt'), nums(30).replace('\n5\n', '\nfive\nfive b\n').replace('\n20\n21\n', '\n'));
    git(wt, 'rm', '-q', 'gone.txt');
    commit(wt, 'added.txt', nums(3), 'added');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'change');
    const ranges = await local.diffRanges(wt);
    assert.deepEqual(ranges.filter((r) => r.file === 'a.txt'), [
      { file: 'a.txt', start: 1, end: 29 },
    ], 'a.txt is new on the branch, so whole');
    assert.deepEqual(ranges.filter((r) => r.file === 'added.txt'), [{ file: 'added.txt', start: 1, end: 3 }]);
    assert.ok(!ranges.some((r) => r.file === 'late.txt'), 'a commit on the base after branching does not appear');
    assert.deepEqual(ranges.filter((r) => r.file === 'feature.txt'), [{ file: 'feature.txt', start: 10, end: 10 }]);
  });

  it('gives a modified hunk its + range and a pure deletion [c, c]', async () => {
    const wt = scenario('diff-ranges-mod', () => {});
    git(wt, 'checkout', '-q', 'main');
    git(wt, 'checkout', '-q', '-b', 'two');
    commit(wt, 'm.txt', nums(30), 'm');
    git(wt, 'push', '-q', 'origin', 'two');
    git(wt, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(join(wt, 'm.txt'), nums(30).replace('\n5\n', '\nfive\nfive b\n').replace('\n20\n21\n', '\n'));
    git(wt, 'commit', '-q', '-am', 'edit');
    assert.deepEqual(await local.diffRanges(wt), [
      { file: 'm.txt', start: 5, end: 6 },
      { file: 'm.txt', start: 20, end: 20 },
    ]);
  });

  it('reads a path only from the file header, not from an added line that starts with "++ "', async () => {
    const wt = scenario('diff-ranges-plus', () => {});
    git(wt, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const lines = Array.from({ length: 10 }, (_, i) => `l${i + 1}`);
    commit(wt, 'q.txt', lines.join('\n') + '\n', 'q');
    git(wt, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    lines[3] = '++ b/other.txt';
    commit(wt, 'q.txt', lines.join('\n') + '\n', 'change');
    assert.deepEqual(await local.diffRanges(wt), [{ file: 'q.txt', start: 4, end: 4 }]);
  });

  it('throws when git fails', async () => {
    await assert.rejects(local.diffRanges(join(dir, 'no-such-worktree')));
  });
});

describe('LocalGit base checkout', () => {
  it('lists the changes with status, without renames', async () => {
    const wt = scenario('status', () => {});
    mkdirSync(join(wt, 'test'));
    commit(wt, 'test/new.test.ts', 'n\n', 'add');
    git(wt, 'rm', '-q', 'feature.txt');
    git(wt, 'commit', '-q', '-m', 'rm');
    const got = await local.changedStatus(wt, 'origin/main');
    assert.deepEqual(
      got.sort((a, b) => a.file.localeCompare(b.file)),
      [
        { status: 'D', file: 'feature.txt' },
        { status: 'A', file: 'test/new.test.ts' },
      ],
    );
  });

  it('checks out the base with the branch\'s tests over it, and removes it', async () => {
    const wt = scenario('checkout', () => {});
    const base = git(wt, 'rev-parse', 'origin/main');
    // On the base: a.test.ts (v1) and b.test.ts; the branch changes a, deletes b, adds c and changes feature code.
    git(wt, 'checkout', '-q', 'main');
    mkdirSync(join(wt, 'test'));
    commit(wt, 'test/a.test.ts', 'v1\n', 'a');
    commit(wt, 'test/b.test.ts', 'b\n', 'b');
    git(wt, 'push', '-q', 'origin', 'main');
    git(wt, 'fetch', '-q', 'origin', 'main');
    const tip = git(wt, 'rev-parse', 'origin/main');
    assert.notEqual(tip, base);
    git(wt, 'checkout', '-q', '-b', 'branch2');
    commit(wt, 'test/a.test.ts', 'v2\n', 'a2');
    git(wt, 'rm', '-q', 'test/b.test.ts');
    mkdirSync(join(wt, 'test', 'deep'));
    commit(wt, 'test/deep/c.test.ts', 'c\n', 'c');
    commit(wt, 'src.ts', 'code\n', 'code');

    const path = await local.baseCheckout(wt, tip, { write: ['test/a.test.ts', 'test/deep/c.test.ts'], remove: ['test/b.test.ts'] });
    try {
      assert.ok(!path.startsWith(wt), 'outside the job worktree');
      assert.equal(git(path, 'rev-parse', 'HEAD'), tip);
      assert.equal(readFileSync(join(path, 'test/a.test.ts'), 'utf8'), 'v2\n');
      assert.equal(readFileSync(join(path, 'test/deep/c.test.ts'), 'utf8'), 'c\n');
      assert.equal(existsSync(join(path, 'test/b.test.ts')), false);
      assert.equal(existsSync(join(path, 'src.ts')), false, 'nothing else from the branch');
    } finally {
      await local.removeBaseCheckout(wt, path);
    }
    assert.equal(existsSync(path), false);
    assert.equal(git(wt, 'worktree', 'list').includes(path), false);
  });

  it('treats the overlay\'s file names as literal paths, not globs', async () => {
    const wt = scenario('checkout-literal', () => {});
    git(wt, 'checkout', '-q', 'main');
    mkdirSync(join(wt, 'test'));
    commit(wt, 'test/a.test.ts', 'v1\n', 'a');
    commit(wt, 'test/b.test.ts', 'b\n', 'b');
    git(wt, 'push', '-q', 'origin', 'main');
    git(wt, 'fetch', '-q', 'origin', 'main');
    const tip = git(wt, 'rev-parse', 'origin/main');
    git(wt, 'checkout', '-q', '-b', 'branch-glob');
    commit(wt, 'test/a.test.ts', 'v2\n', 'a2');
    commit(wt, 'test/b.test.ts', 'b2\n', 'b2');
    // Files whose names are glob patterns matching their siblings.
    commit(wt, 'test/[ab].test.ts', 'class\n', 'class');
    commit(wt, 'test/*.test.ts', 'star\n', 'star');

    const path = await local.baseCheckout(wt, tip, { write: ['test/[ab].test.ts', 'test/*.test.ts'], remove: [] });
    try {
      assert.equal(readFileSync(join(path, 'test/[ab].test.ts'), 'utf8'), 'class\n');
      assert.equal(readFileSync(join(path, 'test/*.test.ts'), 'utf8'), 'star\n');
      assert.equal(readFileSync(join(path, 'test/a.test.ts'), 'utf8'), 'v1\n', 'a sibling the pattern would match stays at the base');
      assert.equal(readFileSync(join(path, 'test/b.test.ts'), 'utf8'), 'b\n');
    } finally {
      await local.removeBaseCheckout(wt, path);
    }
    // And a removal of a pattern-named file leaves its siblings.
    git(wt, 'checkout', '-q', 'main');
    commit(wt, 'test/*.test.ts', 'star\n', 'star on base');
    git(wt, 'push', '-q', 'origin', 'main');
    git(wt, 'fetch', '-q', 'origin', 'main');
    const tip2 = git(wt, 'rev-parse', 'origin/main');
    const path2 = await local.baseCheckout(wt, tip2, { write: [], remove: ['test/*.test.ts'] });
    try {
      assert.equal(existsSync(join(path2, 'test/*.test.ts')), false);
      assert.equal(readFileSync(join(path2, 'test/a.test.ts'), 'utf8'), 'v1\n');
      assert.equal(readFileSync(join(path2, 'test/b.test.ts'), 'utf8'), 'b\n');
    } finally {
      await local.removeBaseCheckout(wt, path2);
    }
  });

  it('makes the checkout under a given parent directory and removes it from there', async () => {
    const wt = scenario('checkout-parent', () => {});
    const parent = join(dir, 'verify');
    mkdirSync(parent);
    const path = await local.baseCheckout(wt, 'origin/main', { write: [], remove: [] }, parent);
    assert.equal(join(path, '..'), parent);
    assert.ok(existsSync(join(path, '.git')));
    await local.removeBaseCheckout(wt, path);
    assert.equal(existsSync(path), false);
    assert.equal(git(wt, 'worktree', 'list').includes(path), false);
  });

  it('applies the overlay through git: a symlinked directory in the checkout is never written or removed through', async () => {
    const wt = scenario('checkout-link', () => {});
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'gone.test.ts'), 'keep\n');
    // The base has `linked` as a symlink to a directory outside; the branch replaces it with a real directory of test files.
    git(wt, 'checkout', '-q', 'main');
    symlinkSync(outside, join(wt, 'linked'));
    git(wt, 'add', 'linked');
    git(wt, 'commit', '-q', '-m', 'link');
    git(wt, 'push', '-q', 'origin', 'main');
    git(wt, 'fetch', '-q', 'origin', 'main');
    const tip = git(wt, 'rev-parse', 'origin/main');
    git(wt, 'checkout', '-q', '-b', 'branch3');
    git(wt, 'rm', '-q', 'linked');
    mkdirSync(join(wt, 'linked'));
    commit(wt, 'linked/new.test.ts', 'new\n', 'dir');

    const path = await local.baseCheckout(wt, tip, { write: ['linked/new.test.ts'], remove: ['linked/gone.test.ts'] }, dir);
    try {
      assert.deepEqual(readdirSync(outside), ['gone.test.ts'], 'nothing written through the link');
      assert.equal(readFileSync(join(outside, 'gone.test.ts'), 'utf8'), 'keep\n');
    } finally {
      await local.removeBaseCheckout(wt, path);
    }
  });

  it('removes what it made and throws when the base is unknown', async () => {
    const wt = scenario('checkout-bad', () => {});
    const before = git(wt, 'worktree', 'list');
    await assert.rejects(local.baseCheckout(wt, 'deadbeefdeadbeef', { write: [], remove: [] }));
    assert.equal(git(wt, 'worktree', 'list'), before);
  });
});

describe('LocalGit defaultBranch', () => {
  /** A clone of a bare origin whose only branch is `trunk`. */
  function trunkClone(name: string): string {
    const origin = join(dir, `${name}-origin.git`);
    const seed = join(dir, `${name}-seed`);
    const clone = join(dir, `${name}-clone`);
    mkdirSync(seed);
    git(seed, 'init', '-q', '-b', 'trunk');
    commit(seed, 'a.txt', 'a\n', 'init');
    git(dir, 'init', '-q', '--bare', '-b', 'trunk', origin);
    git(seed, 'push', '-q', origin, 'trunk');
    git(dir, 'clone', '-q', origin, clone);
    return clone;
  }

  it('reads origin/HEAD set by the clone, without gh', async () => {
    const clone = trunkClone('dbclone');
    const bin = join(dir, 'dbclone-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'gh'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const g = new LocalGit(clone);
      assert.equal(await g.defaultBranch(), 'trunk');
      assert.equal(await g.diffBase(), 'origin/trunk');
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('sets origin/HEAD with set-head --auto when it is unset', async () => {
    const clone = trunkClone('dbunset');
    git(clone, 'remote', 'set-head', 'origin', '-d');
    assert.throws(() => git(clone, 'symbolic-ref', 'refs/remotes/origin/HEAD'));
    assert.equal(await new LocalGit(clone).defaultBranch(), 'trunk');
    assert.equal(git(clone, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/trunk');
  });

  it('rejects, naming origin/HEAD, when there is no origin remote', async () => {
    const repo = join(dir, 'db-noorigin');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'trunk');
    await assert.rejects(new LocalGit(repo).defaultBranch(), /default branch.*refs\/remotes\/origin\/HEAD/);
  });
});

describe('repo hooks and repo config', () => {
  /** An executable script that creates `marker` when something runs it. */
  function script(path: string, marker: string): string {
    writeFileSync(path, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it('never runs a hook planted in the shared .git', async () => {
    const wt = scenario('hooks', (o) => commit(o, 'other.txt', 'x\n', 'unrelated'));
    const marker = join(dir, 'hook-ran');
    for (const h of ['post-checkout', 'pre-rebase', 'post-rewrite', 'reference-transaction']) script(join(wt, '.git', 'hooks', h), marker);
    git(wt, 'checkout', '-q', '-b', 'probe');
    assert.ok(existsSync(marker), 'plain git runs the planted hook');
    git(wt, 'checkout', '-q', 'feature');
    rmSync(marker);

    const path = await local.baseCheckout(wt, 'origin/main', { write: ['feature.txt'], remove: [] });
    await local.removeBaseCheckout(wt, path);
    assert.equal(await local.containsBase(wt), false);
    assert.ok(await local.rebaseOntoBase(wt));
    assert.equal(existsSync(marker), false, 'no hook ran');
  });

  it('refuses to run git, and runs nothing, while repo config sets core.fsmonitor', async () => {
    const wt = scenario('fsmonitor', () => {});
    const marker = join(dir, 'fsmonitor-ran');
    git(wt, 'config', 'core.fsmonitor', script(join(dir, 'fsmonitor.sh'), marker));
    git(wt, 'status', '--porcelain');
    assert.ok(existsSync(marker), 'plain git runs the fsmonitor program');
    rmSync(marker);

    const refused = (e: unknown) => e instanceof UnsafeGitConfigError && e.dir === wt && /^core\.fsmonitor \(.*\/\.git\/config\)$/.test(e.keys[0]!);
    await assert.rejects(local.head(wt), refused);
    await assert.rejects(local.rebaseOntoBase(wt), refused);
    await assert.rejects(local.containsBase(wt), refused);
    assert.equal(existsSync(marker), false, 'the program never ran');
  });

  it('finds program keys in included files and config.worktree, not in global config', async () => {
    const wt = scenario('scopes', () => {});
    assert.deepEqual(await unsafeGitConfig(wt), []);
    const include = join(dir, 'scopes-include.cfg');
    writeFileSync(include, '[diff "MyDriver"]\n\ttextconv = cat\n');
    git(wt, 'config', 'include.path', include);
    git(wt, 'config', 'extensions.worktreeConfig', 'true');
    git(wt, 'config', '--worktree', 'filter.f.clean', 'cat');
    const global = join(dir, 'scopes-global.cfg');
    writeFileSync(global, '[core]\n\teditor = vi\n');
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      const keys = await unsafeGitConfig(wt);
      assert.equal(keys.length, 2, keys.join(', '));
      assert.match(keys[0]!, /^diff\.MyDriver\.textconv \(.*scopes-include\.cfg\)$/);
      assert.match(keys[1]!, /^filter\.f\.clean \(.*config\.worktree\)$/);
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
  });

  it('matches keys whatever their case, and gpg.ssh.defaultKeyCommand', async () => {
    const wt = scenario('case', () => {});
    writeFileSync(join(wt, '.git', 'config'), `${readFileSync(join(wt, '.git', 'config'), 'utf8')}[Core]\n\tFSMonitor = x\n[gpg "ssh"]\n\tdefaultKeyCommand = x\n`);
    const keys = await unsafeGitConfig(wt);
    assert.deepEqual(keys.map((k) => k.split(' ')[0]), ['core.fsmonitor', 'gpg.ssh.defaultkeycommand']);
  });

  it("checks a worktree's own config.worktree before removing it", async () => {
    const root = scenario('remove', () => {});
    const path = join(dir, 'remove-linked');
    git(root, 'worktree', 'add', '-q', '-b', 'linked', path);
    git(root, 'config', 'extensions.worktreeConfig', 'true');
    git(path, 'config', '--worktree', 'core.fsmonitor', 'x');
    assert.deepEqual(await unsafeGitConfig(root), [], 'the main checkout does not show it');
    const worktrees = new GitWorktrees(root, async () => 'origin/main', () => new LocalGit(root).fetchBase());
    await assert.rejects(worktrees.remove(path, 'linked', { dryRun: false, deleteBranch: true }), (e) => e instanceof UnsafeGitConfigError && e.dir === path);
    assert.ok(existsSync(path), 'nothing removed');
  });

  it("removes a wt worktree without hooks, and creates one with the main checkout's", async () => {
    const root = scenario('wt', () => {});
    const bin = join(dir, 'wt-bin');
    const log = join(dir, 'wt-argv.log');
    const created = join(dir, 'wt-created');
    mkdirSync(bin);
    writeFileSync(join(bin, 'wt'), `#!/bin/sh\nnode -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> '${log}'\nif [ "$3" = switch ]; then mkdir -p '${created}'; echo '{"path": "${created}"}'; fi\n`);
    chmodSync(join(bin, 'wt'), 0o755);
    const logged = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const worktrees = new WtWorktrees(root, async () => 'origin/main', () => new LocalGit(root).fetchBase());
      assert.deepEqual(await worktrees.create('job-branch'), { path: created });
      assert.deepEqual(logged(), [['-C', root, 'switch', '--create', 'job-branch', '--base', 'origin/main', '--no-cd', '--yes', '--format', 'json']]);

      const path = join(dir, 'wt-linked');
      git(root, 'worktree', 'add', '-q', '-b', 'linked', path);
      rmSync(log);
      await worktrees.remove(path, 'linked', { dryRun: false, deleteBranch: true });
      assert.deepEqual(logged(), [['-C', root, 'remove', path, '--foreground', '--yes', '--no-hooks', '--force', '--force-delete']]);
      rmSync(log);
      await worktrees.remove(path, 'linked', { dryRun: false, deleteBranch: false });
      assert.deepEqual(logged(), [['-C', root, 'remove', path, '--foreground', '--yes', '--no-hooks', '--force', '--no-delete-branch']]);
      rmSync(log);
      const described = await worktrees.remove(path, 'linked', { dryRun: true, deleteBranch: true });
      assert.deepEqual(logged(), []);
      assert.ok(described.includes('--no-hooks'));
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('retries a gh call that fails with a network error', async () => {
    const bin = join(dir, 'gh-bin');
    const log = join(dir, 'gh-argv.log');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$1 $2" = "pr ready" ] && [ "$(grep -c '^pr ready' '${log}')" -eq 1 ]; then echo 'Post "https://api.github.com/graphql": dial tcp 140.82.121.6:443: i/o timeout' >&2; exit 1; fi\nif [ "$1 $2" = "pr view" ]; then echo '{"isDraft": true}'; fi\n`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      await new GitHubProposals(dir, local).markReady(5);
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['pr view 5 --json isDraft', 'pr ready 5', 'pr ready 5']);
    } finally {
      process.env.PATH = savedPath;
    }
  });

  describe('GitHubProposals.checks', () => {
    const pass = (name: string) => ({ name, bucket: 'pass' });
    const fail = (name: string) => ({ name, bucket: 'fail' });
    const cancel = (name: string) => ({ name, bucket: 'cancel' });
    const viaGh = async (checks: { name: string; bucket: string }[], exit: number, opts?: { cancelledChecks: 'ignore' | 'fail' }) => {
      const bin = join(dir, `gh-checks-${Math.random().toString(36).slice(2)}`);
      mkdirSync(bin);
      const json = join(bin, 'checks.json');
      writeFileSync(json, JSON.stringify(checks));
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncat '${json}'\nexit ${exit}\n`);
      chmodSync(join(bin, 'gh'), 0o755);
      const savedPath = process.env.PATH;
      process.env.PATH = `${bin}:${savedPath}`;
      try {
        return await new GitHubProposals(dir, local, opts).checks(5);
      } finally {
        process.env.PATH = savedPath;
      }
    };

    it('passes with the cancelled checks named when the others passed', async () => {
      assert.deepEqual(await viaGh([pass('test (ubuntu-latest)'), pass('lint'), cancel('test (macos-latest)')], 1), {
        state: 'passing',
        detail: '2 checks passed; cancelled: test (macos-latest)',
      });
    });

    it('fails on a failed check and does not list the cancelled one', async () => {
      assert.deepEqual(await viaGh([fail('test (ubuntu-latest)'), cancel('test (macos-latest)')], 1), {
        state: 'failing',
        detail: 'checks failed: test (ubuntu-latest)',
      });
    });

    it('counts a cancelled check as failed with cancelled_checks = "fail"', async () => {
      assert.deepEqual(await viaGh([pass('lint'), cancel('test (macos-latest)')], 1, { cancelledChecks: 'fail' }), {
        state: 'failing',
        detail: 'checks failed: test (macos-latest)',
      });
    });

    it('fails when every check was cancelled', async () => {
      assert.deepEqual(await viaGh([cancel('test (macos-latest)')], 1), { state: 'failing', detail: 'checks cancelled: test (macos-latest)' });
    });

    it('keeps its text when all checks passed, and waits on pending ones', async () => {
      assert.deepEqual(await viaGh([pass('a'), pass('b')], 0), { state: 'passing', detail: '2 checks passed' });
      assert.deepEqual(await viaGh([pass('a'), { name: 'b', bucket: 'pending' }, cancel('c')], 8), { state: 'pending', detail: 'checks still pending: b' });
    });

    it('summarizeChecks: cancelled_checks = "fail" lists fail and cancel names', () => {
      assert.deepEqual(summarizeChecks([fail('a'), cancel('b'), pass('c')], 'fail'), { state: 'failing', detail: 'checks failed: a, b' });
    });
  });

  it('keeps git status out of a repo nested in the worktree, and adds to config already in the environment', () => {
    const wt = scenario('nested', () => {});
    const marker = join(dir, 'nested-ran');
    const nested = join(wt, 'sub');
    mkdirSync(nested);
    git(nested, 'init', '-q');
    git(nested, 'commit', '-q', '--allow-empty', '-m', 'nested');
    git(nested, 'config', 'core.fsmonitor', script(join(dir, 'nested.sh'), marker));
    git(wt, 'add', 'sub');
    git(wt, 'commit', '-q', '-m', 'adds a nested repo');
    git(wt, 'status', '--porcelain');
    assert.ok(existsSync(marker), "plain git runs the nested repo's fsmonitor");
    rmSync(marker);

    const env = gitEnv({ ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'kept' });
    execFileSync('git', ['-C', wt, 'status', '--porcelain'], { env });
    assert.equal(existsSync(marker), false, 'the nested program never ran');
    assert.equal(execFileSync('git', ['-C', wt, 'config', 'user.name'], { env, encoding: 'utf8' }).trim(), 'kept');
    assert.equal(execFileSync('git', ['-C', wt, 'config', 'core.hooksPath'], { env, encoding: 'utf8' }).trim(), '/dev/null');
  });
});

describe('LocalGit with merge.via = "local"', () => {
  /** A clone `root` of a bare origin, on main, with a worktree on `feature` holding one commit that adds landed.txt. */
  function landing(name: string, push: 'none' | 'main') {
    const origin = join(dir, `${name}-origin.git`);
    const seed = join(dir, `${name}-seed`);
    const root = join(dir, `${name}-root`);
    const wt = join(dir, `${name}-feature`);
    mkdirSync(seed);
    git(seed, 'init', '-q', '-b', 'main');
    commit(seed, 'base.txt', 'base\n', 'init');
    git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
    git(seed, 'push', '-q', origin, 'main');
    git(dir, 'clone', '-q', origin, root);
    git(root, 'config', 'user.name', 'werk test');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'worktree', 'add', '-q', '-b', 'feature', wt);
    commit(wt, 'landed.txt', 'landed\n', 'feature work');
    const gated = { head: git(wt, 'rev-parse', 'HEAD'), base: git(root, 'rev-parse', 'main') };
    return { origin, root, wt, gated, local: new LocalGit(root, { via: 'local', push }) };
  }

  /** Another clone of the origin pushes a commit to its main. */
  function pushFromElsewhere(name: string, origin: string): string {
    const other = join(dir, `${name}-other`);
    git(dir, 'clone', '-q', origin, other);
    commit(other, 'other.txt', 'other\n', 'someone else');
    git(other, 'push', '-q', 'origin', 'main');
    return git(other, 'rev-parse', 'HEAD');
  }

  it('names refs/heads/<default> as the base', async () => {
    const { local } = landing('base', 'none');
    assert.equal(await local.diffBase(), 'refs/heads/main');
  });

  it('push none: lands one commit with the gated tree on top of the gated base, message title, blank line, body', async () => {
    const { root, wt, gated, local } = landing('none', 'none');
    const { commit: landed } = await local.land(gated, 'the title\n\nthe body\n\nCloses #5');
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), landed);
    assert.equal(git(root, 'rev-parse', `${landed}^`), gated.base);
    assert.equal(git(root, 'rev-parse', `${landed}^{tree}`), git(wt, 'rev-parse', `${gated.head}^{tree}`));
    assert.equal(git(root, 'log', '-1', '--format=%B', landed).trim(), 'the title\n\nthe body\n\nCloses #5');
    assert.equal(git(root, 'rev-list', '--count', `${gated.base}..${landed}`), '1');
  });

  it('lands a message that ends in a trailer block, which git reads back', async () => {
    const { root, gated, local } = landing('trailers', 'none');
    const block = 'Werk-Issue: #5\nWerk-Gate: pass abc123\nWerk-Agent-Reviewed-by: code (m-fast)\nApproved-by: Ada';
    const { commit } = await local.land(gated, `the title\n\nthe body\n\nCloses #5\n\n${block}`);
    assert.equal(git(root, 'log', '-1', '--format=%(trailers:only,unfold)', commit).trim(), block);
  });

  it('signs the landed commit when commit.gpgsign is true, and only then', async () => {
    const saved = { ...process.env };
    try {
      const unsigned = landing('nosign', 'none');
      const { commit: plain } = await unsigned.local.land(unsigned.gated, 'title\n\nbody');
      assert.doesNotMatch(git(unsigned.root, 'cat-file', 'commit', plain), /gpgsig/);
      const signing = landing('sign', 'none');
      // A signing program that always fails: a land that passes -S fails with it, one that does not ignores it.
      Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true', GIT_CONFIG_KEY_1: 'gpg.program', GIT_CONFIG_VALUE_1: 'false' });
      await assert.rejects(signing.local.land(signing.gated, 'title\n\nbody'), (e) => e instanceof ExecError && /commit-tree/.test(e.cmd));
      assert.equal(git(signing.root, 'rev-parse', 'refs/heads/main'), signing.gated.base, 'no ref moved');
    } finally {
      for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it('refuses when the base moved after the gate, and leaves the base as it was', async () => {
    const { root, wt, gated, local } = landing('moved', 'none');
    commit(wt, 'unrelated.txt', 'x\n', 'not on main');
    commit(root, 'moved.txt', 'moved\n', 'main moved');
    const tip = git(root, 'rev-parse', 'refs/heads/main');
    await assert.rejects(local.land(gated, 'title\n\nbody'), (e) => e instanceof BaseMovedError);
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), tip);
  });

  it('landed: undefined before the land, the landed commit after it, also with commits on top', async () => {
    const { root, gated, local } = landing('landed', 'none');
    assert.equal(await local.landed(gated), undefined);
    const { commit: landed } = await local.land(gated, 'title\n\nbody');
    assert.equal(await local.landed(gated), landed);
    commit(root, 'on-top.txt', 'x\n', 'on top');
    assert.equal(await local.landed(gated), landed);
  });

  it('landed: undefined for the same tree on another parent, and for another tree', async () => {
    const { root, wt, gated, local } = landing('landed-no', 'none');
    commit(root, 'moved.txt', 'moved\n', 'main moved');
    const moved = git(root, 'rev-parse', 'main');
    // A commit with the gated tree whose parent is not the gated base.
    const tree = git(wt, 'rev-parse', `${gated.head}^{tree}`);
    const other = git(root, 'commit-tree', tree, '-p', moved, '-m', 'same tree');
    git(root, 'update-ref', 'refs/heads/main', other);
    assert.equal(await local.landed(gated), undefined);
    assert.equal(await local.landed({ head: gated.base, base: gated.base }), undefined, 'a head with another tree');
    assert.equal(await local.landed({ head: 'f'.repeat(40), base: gated.base }), undefined, 'a head that no longer resolves');
  });

  it('landed with push main: finds a commit that reached origin but not the local base', async () => {
    const { root, gated, local } = landing('landed-push', 'main');
    const { commit: landed } = await local.land(gated, 'title\n\nbody');
    git(root, 'reset', '-q', '--hard', gated.base);
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), gated.base);
    assert.equal(await local.landed(gated), landed);
  });

  it('push main: the remote base and the local base both get the new commit', async () => {
    const { origin, root, gated, local } = landing('push', 'main');
    const { commit: landed } = await local.land(gated, 'title\n\nbody');
    assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), landed);
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), landed);
  });

  it('push main: a remote base that moved is refused, and the local base stays', async () => {
    const { origin, root, gated, local } = landing('lease', 'main');
    const theirs = pushFromElsewhere('lease', origin);
    await assert.rejects(local.land(gated, 'title\n\nbody'), (e) => e instanceof BaseMovedError);
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), gated.base);
    assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), theirs);
  });

  it('push main: local commits that are not on the remote are a divergence', async () => {
    const { origin, root, wt, local } = landing('diverged', 'main');
    commit(root, 'local-only.txt', 'x\n', 'only here');
    const tip = git(root, 'rev-parse', 'refs/heads/main');
    const gated = { head: git(wt, 'rev-parse', 'HEAD'), base: tip };
    const remote = git(origin, 'rev-parse', 'refs/heads/main');
    await assert.rejects(local.land(gated, 'title\n\nbody'), (e) => e instanceof BaseDivergedError && e.branch === 'main');
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), tip);
    assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), remote);
  });

  it('push main: fetching the base moves a local base that is strictly behind, and leaves a diverged one', async () => {
    const { origin, root, local } = landing('ff', 'main');
    const theirs = pushFromElsewhere('ff', origin);
    await local.fetchBase();
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), theirs);
    assert.ok(existsSync(join(root, 'other.txt')), 'the clean main checkout followed');
    assert.equal(git(root, 'status', '--porcelain'), '');

    commit(root, 'local-only.txt', 'x\n', 'only here');
    const mine = git(root, 'rev-parse', 'refs/heads/main');
    const second = join(dir, 'ff-second');
    git(dir, 'clone', '-q', origin, second);
    commit(second, 'again.txt', 'x\n', 'again');
    git(second, 'push', '-q', 'origin', 'main');
    await local.fetchBase();
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), mine);
  });

  it('a clean main checkout on the base shows the landed file after updateCheckout, with nothing left to commit', async () => {
    const { root, gated, local } = landing('co-clean', 'none');
    await local.land(gated, 'title\n\nbody');
    assert.deepEqual(await local.updateCheckout(gated.base), { branch: 'main', moved: true });
    assert.equal(readFileSync(join(root, 'landed.txt'), 'utf8'), 'landed\n');
    assert.equal(git(root, 'status', '--porcelain'), '');
  });

  it('a main checkout with changes to tracked files makes land wait, and the base stays', async () => {
    const { root, gated, local } = landing('dirty', 'none');
    writeFileSync(join(root, 'base.txt'), 'edited\n');
    await assert.rejects(local.land(gated, 'title\n\nbody'), (e) => e instanceof LandWaitError && /tracked files/.test(e.reason));
    assert.equal(git(root, 'rev-parse', 'refs/heads/main'), gated.base);
  });

  it('updateCheckout names why it leaves a checkout that is on another branch', async () => {
    const { root, gated, local } = landing('elsewhere', 'none');
    git(root, 'checkout', '-q', '-b', 'side');
    await local.land(gated, 'title\n\nbody');
    assert.deepEqual(await local.updateCheckout(gated.base), { branch: 'main', reason: 'on branch side, not main', moved: false });
  });

  it('push none contacts no remote: an unreachable origin changes nothing', async () => {
    const { root, wt, local } = landing('offline', 'none');
    git(root, 'remote', 'set-url', 'origin', join(dir, 'does-not-exist.git'));
    assert.equal(await local.containsBase(wt), true);
    assert.equal(await local.baseTip(wt), git(root, 'rev-parse', 'refs/heads/main'));
    await local.fetchBase();
    assert.equal((await local.updateCheckout()).moved, false);
    assert.deepEqual(await local.reverts(), []);
  });

  it('without origin/HEAD the base is init.defaultBranch, else main, else master, and fetches set no head', async () => {
    const repo = (name: string, branch: string, configured?: string) => {
      const r = join(dir, name);
      mkdirSync(r);
      git(r, 'init', '-q', '-b', branch);
      commit(r, 'a.txt', 'a\n', 'init');
      if (configured) git(r, 'config', 'init.defaultBranch', configured);
      return new LocalGit(r, { via: 'local', push: 'none' });
    };
    assert.equal(await repo('db-config', 'trunk', 'trunk').defaultBranch(), 'trunk');
    assert.equal(await repo('db-main', 'main').defaultBranch(), 'main');
    assert.equal(await repo('db-master', 'master').defaultBranch(), 'master');
    await assert.rejects(repo('db-none', 'dev').defaultBranch(), /could not find the base branch: set refs\/remotes\/origin\/HEAD or init\.defaultBranch/);
  });
});
