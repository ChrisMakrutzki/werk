// Real git, worktree and pull-request adapters.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { type ExecError, run, runJson } from './exec.js';
import type { Forge, PrState, RemoveOptions, Worktrees } from './ports.js';

const git = (cwd: string, ...args: string[]) => run('git', ['-C', cwd, ...args]);

/** A file's bytes at HEAD: `git show` as a buffer, so binary files survive. */
function showHead(cwd: string, file: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, 'show', `HEAD:${file}`], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git show HEAD:${file} failed: ${stderr.toString().trim() || err.message}`));
      else resolve(stdout);
    });
  });
}

/** Pull requests via gh, branches via git. `root` is the main checkout. */
export class GitHubForge implements Forge {
  private defaultBranchName?: string;

  constructor(private root: string) {}

  async defaultBranch(): Promise<string> {
    this.defaultBranchName ??= (await run('gh', ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'], { cwd: this.root })).trim();
    return this.defaultBranchName;
  }

  private async base(): Promise<string> {
    return `origin/${await this.defaultBranch()}`;
  }

  async push(worktree: string, branch: string): Promise<void> {
    // The branch belongs to the job; a builder may have rewritten its own commits.
    await git(worktree, 'push', '--force-with-lease', '-u', 'origin', `HEAD:refs/heads/${branch}`);
  }

  async createDraftPr(worktree: string, branch: string, title: string, body: string) {
    const out = await run(
      'gh',
      ['pr', 'create', '--draft', '--head', branch, '--base', await this.defaultBranch(), '--title', title, '--body-file', '-'],
      { cwd: worktree, input: body },
    );
    const url = out.trim().split('\n').at(-1)!;
    const m = /\/pull\/(\d+)$/.exec(url);
    if (!m) throw new Error(`could not read the PR number from gh output: ${out}`);
    return { number: Number(m[1]), url };
  }

  async updatePr(pr: number, title: string, body: string): Promise<void> {
    await run('gh', ['pr', 'edit', String(pr), '--title', title, '--body-file', '-'], { cwd: this.root, input: body });
  }

  async markReady(pr: number): Promise<void> {
    // A PR back from a conflict fix is ready already.
    const { isDraft } = await runJson<{ isDraft: boolean }>('gh', ['pr', 'view', String(pr), '--json', 'isDraft'], { cwd: this.root });
    if (isDraft) await run('gh', ['pr', 'ready', String(pr)], { cwd: this.root });
  }

  async commentPr(pr: number, body: string): Promise<void> {
    await run('gh', ['pr', 'comment', String(pr), '--body-file', '-'], { cwd: this.root, input: body });
  }

  async checks(pr: number): Promise<{ state: 'passing' | 'pending' | 'failing'; detail: string }> {
    // gh pr checks exits non-zero while checks run or fail, and when the PR has none; the JSON says which.
    let out: string;
    try {
      out = await run('gh', ['pr', 'checks', String(pr), '--json', 'name,bucket'], { cwd: this.root });
    } catch (e) {
      const err = e as ExecError;
      if (/no checks reported/i.test(err.stderr)) return { state: 'passing', detail: 'no checks configured' };
      out = err.stdout;
      if (!out.trim()) throw e;
    }
    const checks = JSON.parse(out) as { name: string; bucket: string }[];
    const failed = checks.filter((c) => c.bucket === 'fail' || c.bucket === 'cancel').map((c) => c.name);
    if (failed.length) return { state: 'failing', detail: `checks failed: ${failed.join(', ')}` };
    const pending = checks.filter((c) => c.bucket === 'pending').map((c) => c.name);
    if (pending.length) return { state: 'pending', detail: `checks still pending: ${pending.join(', ')}` };
    return { state: 'passing', detail: `${checks.length} checks passed` };
  }

  async merge(pr: number): Promise<void> {
    await run('gh', ['pr', 'merge', String(pr), '--squash', '--delete-branch=false'], { cwd: this.root });
    // The local branch belongs to the worktree, which cleanup removes; the remote branch goes here.
    const { headRefName } = await runJson<{ headRefName: string }>('gh', ['pr', 'view', String(pr), '--json', 'headRefName'], { cwd: this.root });
    await run('git', ['-C', this.root, 'push', 'origin', '--delete', headRefName]).catch(() => undefined);
  }

  async prState(pr: number): Promise<PrState> {
    const r = await runJson<{ state: string; mergeable: string }>('gh', ['pr', 'view', String(pr), '--json', 'state,mergeable'], { cwd: this.root });
    const state = r.state === 'MERGED' ? 'merged' : r.state === 'CLOSED' ? 'closed' : 'open';
    return { state, conflicting: state === 'open' && r.mergeable === 'CONFLICTING' };
  }

  async changedFiles(worktree: string): Promise<string[]> {
    const out = await git(worktree, 'diff', '--name-only', `${await this.base()}...HEAD`);
    return out.split('\n').filter(Boolean);
  }

  async changedLines(worktree: string): Promise<number> {
    const out = await git(worktree, 'diff', '--numstat', `${await this.base()}...HEAD`);
    let total = 0;
    for (const line of out.split('\n').filter(Boolean)) {
      const [added, deleted] = line.split('\t');
      total += (Number(added) || 0) + (Number(deleted) || 0);
    }
    return total;
  }

  async head(worktree: string): Promise<string> {
    return (await git(worktree, 'rev-parse', 'HEAD')).trim();
  }

  async changedRanges(worktree: string, from: string): Promise<{ file: string; start: number; end: number }[]> {
    return this.hunkRanges(await git(worktree, 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', from, 'HEAD'), 'old');
  }

  async addedRanges(worktree: string, from: string): Promise<{ file: string; start: number; end: number }[]> {
    return this.hunkRanges(await git(worktree, 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', from, 'HEAD'), 'new');
  }

  async diffRanges(worktree: string): Promise<{ file: string; start: number; end: number }[]> {
    return this.hunkRanges(await git(worktree, 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', `${await this.base()}...HEAD`), 'hunks');
  }

  /** The hunk ranges of a `git diff -U0 --no-renames` output: `old` side, `new` side without empty hunks, or `hunks`: the new side with a pure deletion as [c, c] and a deleted file as [0, 0]. */
  private hunkRanges(out: string, side: 'old' | 'new' | 'hunks'): { file: string; start: number; end: number }[] {
    const ranges: { file: string; start: number; end: number }[] = [];
    let file: string | null = null;
    let oldFile: string | null = null;
    // Only the `--- ` (old) or `+++ ` (new) line of a file's header names its path; inside a hunk a changed `-- ...` or `++ ...` line prints the same way.
    let inHeader = false;
    const mark = side === 'old' ? '--- ' : '+++ ';
    const minus = /^--- a\//;
    const none = side === 'old' ? '--- /dev/null' : '+++ /dev/null';
    const prefix = side === 'old' ? /^--- a\// : /^\+\+\+ b\//;
    const header = side === 'old' ? /^@@ -(\d+)(?:,(\d+))? / : /^@@ -\S+ \+(\d+)(?:,(\d+))? /;
    for (const line of out.split('\n')) {
      if (line.startsWith('diff --git ')) {
        inHeader = true;
        file = null;
        oldFile = null;
        continue;
      }
      if (side === 'hunks' && inHeader && line.startsWith('--- ')) {
        oldFile = line === '--- /dev/null' ? null : line.replace(minus, '').replace(/\t.*$/, '');
        continue;
      }
      if (inHeader && line.startsWith(mark)) {
        if (side === 'hunks' && line === none && oldFile !== null) ranges.push({ file: oldFile, start: 0, end: 0 });
        file = line === none ? null : line.replace(prefix, '').replace(/\t.*$/, '');
        continue;
      }
      const m = header.exec(line);
      if (!m) continue;
      inHeader = false;
      if (file === null) continue;
      const start = Number(m[1]);
      const len = m[2] === undefined ? 1 : Number(m[2]);
      if (side === 'hunks') {
        ranges.push({ file, start, end: len === 0 ? start : start + len - 1 });
      } else if (side === 'new') {
        if (len > 0) ranges.push({ file, start, end: start + len - 1 });
      } else {
        ranges.push({ file, start, end: len === 0 ? start : start + len - 1 });
      }
    }
    return ranges;
  }

  async log(worktree: string): Promise<string> {
    return (await git(worktree, 'log', '--oneline', `${await this.base()}..HEAD`)).trim();
  }

  async carriedBranches(worktree: string, branches: string[]): Promise<string[]> {
    if (!branches.length) return [];
    const base = await this.base();
    const mine = new Set((await git(worktree, 'rev-list', `${base}..HEAD`)).split('\n').filter(Boolean));
    const carried: string[] = [];
    for (const branch of branches) {
      const ref = `refs/heads/${branch}`;
      try {
        await git(worktree, 'rev-parse', '--verify', '--quiet', ref);
      } catch {
        continue;
      }
      const theirs = (await git(worktree, 'rev-list', `${base}..${ref}`)).split('\n').filter(Boolean);
      if (theirs.some((sha) => mine.has(sha))) carried.push(branch);
    }
    return carried;
  }

  async changedStatus(worktree: string, base: string): Promise<{ status: 'A' | 'M' | 'D'; file: string }[]> {
    const out = await git(worktree, 'diff', '--name-status', '--no-renames', '-z', `${base}...HEAD`);
    const parts = out.split('\0');
    const files: { status: 'A' | 'M' | 'D'; file: string }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i]!.charAt(0);
      // Without renames, a type change or a copy is still a change to an existing file.
      files.push({ status: status === 'A' || status === 'D' ? status : 'M', file: parts[i + 1]! });
    }
    return files;
  }

  async baseCheckout(worktree: string, base: string, overlay: { write: string[]; remove: string[] }): Promise<string> {
    const path = mkdtempSync(join(tmpdir(), 'werk-base-'));
    try {
      await git(worktree, 'worktree', 'add', '--detach', '--quiet', path, base);
      for (const file of overlay.write) {
        const target = join(path, file);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, await showHead(worktree, file));
      }
      for (const file of overlay.remove) rmSync(join(path, file), { force: true });
      return path;
    } catch (e) {
      await this.removeBaseCheckout(worktree, path).catch(() => undefined);
      throw e;
    }
  }

  async removeBaseCheckout(worktree: string, path: string): Promise<void> {
    try {
      await git(worktree, 'worktree', 'remove', '--force', path);
    } finally {
      // A checkout git never registered (the add failed) is only a directory.
      rmSync(path, { recursive: true, force: true });
      await git(worktree, 'worktree', 'prune').catch(() => undefined);
    }
  }

  async fetchBase(): Promise<void> {
    await git(this.root, 'fetch', '--quiet', 'origin', await this.defaultBranch());
  }

  async containsBase(worktree: string): Promise<boolean> {
    const branch = await this.defaultBranch();
    await git(worktree, 'fetch', '--quiet', 'origin', branch);
    try {
      await git(worktree, 'merge-base', '--is-ancestor', `origin/${branch}`, 'HEAD');
      return true;
    } catch (e) {
      if ((e as ExecError).code === 1) return false;
      throw e;
    }
  }

  async reverts(): Promise<{ sha: string; message: string }[]> {
    await this.fetchBase();
    const out = await git(this.root, 'log', await this.base(), '--grep=^Revert', '--format=%H%x00%B%x1e');
    return out
      .split('\x1e')
      .map((r) => r.replace(/^\n/, ''))
      .filter((r) => r.trim())
      .map((r) => {
        const i = r.indexOf('\0');
        return { sha: r.slice(0, i), message: r.slice(i + 1).trim() };
      })
      .filter((c) => c.message.startsWith('Revert'));
  }

  async revs(worktree: string): Promise<{ head: string; base: string }> {
    const branch = await this.defaultBranch();
    const head = (await git(worktree, 'rev-parse', 'HEAD')).trim();
    const base = (await git(worktree, 'merge-base', 'HEAD', `origin/${branch}`)).trim();
    return { head, base };
  }

  async baseTip(worktree: string): Promise<string> {
    const branch = await this.defaultBranch();
    await git(worktree, 'fetch', '--quiet', 'origin', branch);
    return (await git(worktree, 'rev-parse', `origin/${branch}`)).trim();
  }

  async rebaseOntoBase(worktree: string): Promise<{ from: string } | null> {
    const from = (await git(worktree, 'rev-parse', 'HEAD')).trim();
    try {
      await git(worktree, 'rebase', await this.base());
      return { from };
    } catch {
      await git(worktree, 'rebase', '--abort').catch(() => undefined);
      return null;
    }
  }

  async patchUnchanged(worktree: string, from: string): Promise<boolean> {
    try {
      // Compare the branch's own added and removed lines: zero-context patches, so context the base changed does not count.
      const base = await this.base();
      const oldBase = (await git(worktree, 'merge-base', from, base)).trim();
      const patch = async (...range: string[]) =>
        (await git(worktree, 'diff', '-U0', '--no-color', '--no-ext-diff', '--binary', ...range))
          .split('\n')
          .filter((l) => !l.startsWith('@@') && !l.startsWith('index '))
          .join('\n');
      const before = await patch(oldBase, from);
      const after = await patch(base, 'HEAD');
      return before !== '' && before === after;
    } catch {
      return false;
    }
  }

  async diffBase(): Promise<string> {
    return this.base();
  }
}

/** `wt` (worktrunk). */
export class WtWorktrees implements Worktrees {
  constructor(
    private root: string,
    private defaultBranch: () => Promise<string>,
  ) {}

  async create(branch: string) {
    const base = await this.defaultBranch();
    await git(this.root, 'fetch', '--quiet', 'origin', base);
    const r = await runJson<{ path: string }>('wt', ['-C', this.root, 'switch', '--create', branch, '--base', `origin/${base}`, '--no-cd', '--yes', '--format', 'json']);
    return { path: r.path };
  }

  async remove(path: string, branch: string | undefined, opts: RemoveOptions): Promise<string> {
    if (!existsSync(path)) return pruneGone(this.root, path, branch, opts);
    const args = ['-C', this.root, 'remove', path, '--foreground', '--yes', '--force', opts.deleteBranch ? '--force-delete' : '--no-delete-branch'];
    if (!opts.dryRun) await run('wt', args);
    return `wt ${args.join(' ')}${branch ? ` (branch ${branch} ${opts.deleteBranch ? 'deleted' : 'kept'})` : ''}`;
  }
}

interface PalResult<T> {
  ok: boolean;
  result: T;
  error?: string;
}

/** Runs a pal command with --json; pal reports failures in the JSON as well as the exit code. */
async function pal<T>(args: string[]): Promise<T> {
  let out: string;
  try {
    out = await run('pal', [...args, '--json']);
  } catch (e) {
    const stdout = (e as { stdout?: string }).stdout ?? '';
    const msg = stdout ? (JSON.parse(stdout) as PalResult<unknown>).error : undefined;
    throw new Error(`pal ${args.join(' ')}: ${msg ?? (e as Error).message}`);
  }
  return (JSON.parse(out) as PalResult<T>).result;
}

/** pal: each worktree gets its own space in the terminal app, where the build agent runs. */
export class PalWorktrees implements Worktrees {
  constructor(
    private root: string,
    private defaultBranch: () => Promise<string>,
  ) {}

  async create(branch: string) {
    // --base origin/<default>: pal fetches it first, so the branch starts from the remote's tip.
    const base = await this.defaultBranch();
    const r = await pal<{ path: string; space_id: string }>(['-C', this.root, 'space', 'new', branch, '--base', `origin/${base}`, '--no-focus']);
    return { path: r.path, space: r.space_id };
  }

  async remove(path: string, branch: string | undefined, opts: RemoveOptions): Promise<string> {
    if (!existsSync(path)) return pruneGone(this.root, path, branch, opts);
    // After a merge the job's leftovers may be uncommitted (--force) and the branch goes; on drop both stay.
    const args = ['-C', this.root, 'space', 'remove', path, ...(opts.deleteBranch ? ['--force', '--delete-branch'] : ['--keep-branch'])];
    if (!opts.dryRun) await pal(args);
    return `pal ${args.join(' ')} (closes the space${branch ? `; branch ${branch} ${opts.deleteBranch ? 'deleted' : 'kept'}` : ''})`;
  }
}

/** Plain `git worktree`, next to the main checkout. */
export class GitWorktrees implements Worktrees {
  constructor(
    private root: string,
    private defaultBranch: () => Promise<string>,
  ) {}

  async create(branch: string) {
    const base = await this.defaultBranch();
    const path = join(dirname(this.root), `${basename(this.root)}-${branch.replaceAll('/', '-')}`);
    await git(this.root, 'fetch', '--quiet', 'origin', base);
    await git(this.root, 'worktree', 'add', '--no-track', path, '-b', branch, `origin/${base}`);
    return { path };
  }

  async remove(path: string, branch: string | undefined, opts: RemoveOptions): Promise<string> {
    if (!existsSync(path)) return pruneGone(this.root, path, branch, opts);
    const steps = [`git -C ${this.root} worktree remove --force ${path}`];
    if (branch && opts.deleteBranch) steps.push(`git -C ${this.root} branch -D ${branch}`);
    if (!opts.dryRun) {
      await git(this.root, 'worktree', 'remove', '--force', path);
      if (branch && opts.deleteBranch) await git(this.root, 'branch', '-D', branch);
    }
    return steps.join('; ');
  }
}

/** The worktree directory is already gone (removed by hand or by `gh pr merge --delete-branch`). */
async function pruneGone(root: string, path: string, branch: string | undefined, opts: RemoveOptions): Promise<string> {
  const steps = [`${path} is already gone; git worktree prune`];
  const hasBranch = branch !== undefined && (await git(root, 'branch', '--list', branch)).trim() !== '';
  if (hasBranch && opts.deleteBranch) steps.push(`git branch -D ${branch}`);
  if (!opts.dryRun) {
    await git(root, 'worktree', 'prune');
    if (hasBranch && opts.deleteBranch) await git(root, 'branch', '-D', branch!);
  }
  return steps.join('; ');
}
