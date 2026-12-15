// Real git, worktree and pull-request adapters.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { type ExecError, type RunOptions, run } from './exec.js';
import type { Forge, PrState, RemoveOptions, Worktrees } from './ports.js';

// An agent can write the repo's shared .git: its hooks and config must not make werk's own git run a program.

/**
 * Command-level config for every git, gh, wt and pal process werk starts; git, every git those tools run and a repo nested
 * in the worktree honour it over the repo's. No hook runs, and the program keys with a fixed name stay off even when the
 * repo's config changes between werk's check and the run.
 */
const OVERRIDES: [string, string][] = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  // `git status` must not enter a repo nested in the worktree, whose own config werk never reads.
  ['diff.ignoreSubmodules', 'dirty'],
  ['submodule.recurse', 'false'],
  ['protocol.ext.allow', 'never'],
];

export function gitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  const out: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(n + OVERRIDES.length) };
  OVERRIDES.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = key;
    out[`GIT_CONFIG_VALUE_${n + i}`] = value;
  });
  return out;
}

/** The git user a commit in the container needs, read from the host. */
export interface GitIdentity {
  name: string;
  email: string;
}

/** `user.name` and `user.email` as git reads them in the project root. */
export async function hostGitIdentity(root: string): Promise<Partial<GitIdentity>> {
  const get = async (key: string): Promise<string | undefined> => {
    try {
      return (await run('git', ['-C', root, 'config', key], { env: gitEnv() })).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  return { name: await get('user.name'), email: await get('user.email') };
}

/** The `GIT_*` author and committer variables for an identity; a value that is unset is left out. */
export function gitIdentityEnv(id: Partial<GitIdentity>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  if (id.name) Object.assign(out, { GIT_AUTHOR_NAME: id.name, GIT_COMMITTER_NAME: id.name });
  if (id.email) Object.assign(out, { GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_EMAIL: id.email });
  return out;
}

/** Config keys that name a program git runs; git lowercases section and key, a subsection keeps its case. */
const PROGRAM_KEYS = [
  /^core\.(fsmonitor|sshcommand|editor|pager|askpass|gitproxy|alternaterefscommand)$/,
  /^filter\./,
  /^diff\.external$/,
  /^diff\..+\.(textconv|command)$/,
  /^merge\..+\.driver$/,
  /^credential\./,
  /^gpg\.(.+\.)?program$/,
  /^gpg\.ssh\.defaultkeycommand$/,
  /^sequence\.editor$/,
  /^pager\./,
  /^remote\..+\.(uploadpack|receivepack)$/,
  /^trailer\..+\.(command|cmd)$/,
  // Allowing a protocol such as ext:: lets a remote URL run a command.
  /^protocol\.(.+\.)?allow$/,
];

export class UnsafeGitConfigError extends Error {
  constructor(
    readonly dir: string,
    /** `key (file)` per offending entry. */
    readonly keys: string[],
  ) {
    super(`refusing to run git in ${dir}: repo git config names a program: ${keys.join(', ')}`);
  }
}

/** The repo- and worktree-level config entries of `dir` (with the files they include) whose key names a program, as `key (file)`. Global and system config are not checked. */
export async function unsafeGitConfig(dir: string): Promise<string[]> {
  const parts = (await run('git', ['-C', dir, 'config', '--list', '--show-scope', '--show-origin', '--includes', '-z'], { env: gitEnv() })).split('\0');
  const found: string[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [scope, origin, entry] = [parts[i]!, parts[i + 1]!, parts[i + 2]!];
    if (scope !== 'local' && scope !== 'worktree') continue;
    const key = entry.split('\n', 1)[0]!;
    if (PROGRAM_KEYS.some((re) => re.test(key))) found.push(`${key} (${resolve(dir, origin.replace(/^file:/, ''))})`);
  }
  return found;
}

/** Throws when the config of one of `dirs` names a program. */
async function assertSafe(...dirs: string[]): Promise<void> {
  for (const dir of dirs) {
    const keys = await unsafeGitConfig(dir);
    if (keys.length) throw new UnsafeGitConfigError(dir, keys);
  }
}

/** Runs a git, gh, wt or pal process for the repo at `dir`: refuses when its config names a program, and never runs its hooks. */
async function guarded(dir: string, file: string, args: string[], opts: RunOptions = {}): Promise<string> {
  await assertSafe(dir);
  return run(file, args, { ...opts, env: gitEnv(opts.env) });
}

const git = (cwd: string, ...args: string[]) => guarded(cwd, 'git', ['-C', cwd, ...args]);
const gh = (cwd: string, args: string[], input?: string) => guarded(cwd, 'gh', args, { cwd, ...(input !== undefined ? { input } : {}) });
const ghJson = async <T>(cwd: string, args: string[]) => JSON.parse(await gh(cwd, args)) as T;

/** A file's bytes at HEAD: `git show` as a buffer, so binary files survive. */
async function showHead(cwd: string, file: string): Promise<Buffer> {
  await assertSafe(cwd);
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, 'show', `HEAD:${file}`], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, env: gitEnv() }, (err, stdout, stderr) => {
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
    this.defaultBranchName ??= (await gh(this.root, ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'])).trim();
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
    const out = await gh(worktree, ['pr', 'create', '--draft', '--head', branch, '--base', await this.defaultBranch(), '--title', title, '--body-file', '-'], body);
    const url = out.trim().split('\n').at(-1)!;
    const m = /\/pull\/(\d+)$/.exec(url);
    if (!m) throw new Error(`could not read the PR number from gh output: ${out}`);
    return { number: Number(m[1]), url };
  }

  async updatePr(pr: number, title: string, body: string): Promise<void> {
    await gh(this.root, ['pr', 'edit', String(pr), '--title', title, '--body-file', '-'], body);
  }

  async markReady(pr: number): Promise<void> {
    // A PR back from a conflict fix is ready already.
    const { isDraft } = await ghJson<{ isDraft: boolean }>(this.root, ['pr', 'view', String(pr), '--json', 'isDraft']);
    if (isDraft) await gh(this.root, ['pr', 'ready', String(pr)]);
  }

  async commentPr(pr: number, body: string): Promise<void> {
    await gh(this.root, ['pr', 'comment', String(pr), '--body-file', '-'], body);
  }

  async checks(pr: number): Promise<{ state: 'passing' | 'pending' | 'failing'; detail: string }> {
    // gh pr checks exits non-zero while checks run or fail, and when the PR has none; the JSON says which.
    let out: string;
    try {
      out = await gh(this.root, ['pr', 'checks', String(pr), '--json', 'name,bucket']);
    } catch (e) {
      if (e instanceof UnsafeGitConfigError) throw e;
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
    await gh(this.root, ['pr', 'merge', String(pr), '--squash', '--delete-branch=false']);
    // The local branch belongs to the worktree, which cleanup removes; the remote branch goes here.
    const { headRefName } = await ghJson<{ headRefName: string }>(this.root, ['pr', 'view', String(pr), '--json', 'headRefName']);
    await git(this.root, 'push', 'origin', '--delete', headRefName).catch(() => undefined);
  }

  async prState(pr: number): Promise<PrState> {
    const r = await ghJson<{ state: string; mergeable: string }>(this.root, ['pr', 'view', String(pr), '--json', 'state,mergeable']);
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
      } catch (e) {
        if (e instanceof UnsafeGitConfigError) throw e;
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
    } catch (e) {
      // A refusal ran nothing: it is not a conflict for the builder to resolve.
      if (e instanceof UnsafeGitConfigError) throw e;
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
    } catch (e) {
      if (e instanceof UnsafeGitConfigError) throw e;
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
    // No --no-hooks: wt reads project hooks from the worktree it runs in, here the main checkout (the user's own, which no job writes), not the new worktree.
    // Users rely on pre-start/post-start there for setup such as `npm ci`.
    const r = JSON.parse(await guarded(this.root, 'wt', ['-C', this.root, 'switch', '--create', branch, '--base', `origin/${base}`, '--no-cd', '--yes', '--format', 'json'])) as { path: string };
    return { path: r.path };
  }

  async remove(path: string, branch: string | undefined, opts: RemoveOptions): Promise<string> {
    if (!existsSync(path)) return pruneGone(this.root, path, branch, opts);
    const args = ['-C', this.root, 'remove', path, '--foreground', '--yes', '--no-hooks', '--force', opts.deleteBranch ? '--force-delete' : '--no-delete-branch'];
    // Removing runs `git status` in the worktree, whose own config.worktree the main checkout's config does not show.
    if (!opts.dryRun) {
      await assertSafe(path);
      await guarded(this.root, 'wt', args);
    }
    return `wt ${args.join(' ')}${branch ? ` (branch ${branch} ${opts.deleteBranch ? 'deleted' : 'kept'})` : ''}`;
  }
}

interface PalResult<T> {
  ok: boolean;
  result: T;
  error?: string;
}

/** Runs a pal command with --json; pal reports failures in the JSON as well as the exit code. */
async function pal<T>(root: string, args: string[], env?: NodeJS.ProcessEnv): Promise<T> {
  let out: string;
  try {
    out = await guarded(root, 'pal', [...args, '--json'], env ? { env } : {});
  } catch (e) {
    if (e instanceof UnsafeGitConfigError) throw e;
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
    // The host's git identity goes along, so pal's container has it however pal opens it.
    const env = { ...process.env, ...gitIdentityEnv(await hostGitIdentity(this.root)) };
    const r = await pal<{ path: string; space_id: string }>(this.root, ['-C', this.root, 'space', 'new', branch, '--base', `origin/${base}`, '--no-focus'], env);
    return { path: r.path, space: r.space_id };
  }

  async remove(path: string, branch: string | undefined, opts: RemoveOptions): Promise<string> {
    if (!existsSync(path)) return pruneGone(this.root, path, branch, opts);
    // After a merge the job's leftovers may be uncommitted (--force) and the branch goes; on drop both stay.
    // `pal space remove` runs wt's remove hooks from the main checkout and the user's config, and has no flag to skip them.
    const args = ['-C', this.root, 'space', 'remove', path, ...(opts.deleteBranch ? ['--force', '--delete-branch'] : ['--keep-branch'])];
    // Removing runs `git status` in the worktree, whose own config.worktree the main checkout's config does not show.
    if (!opts.dryRun) {
      await assertSafe(path);
      await pal(this.root, args);
    }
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
    // Removing runs `git status` in the worktree, whose own config.worktree the main checkout's config does not show.
    if (!opts.dryRun) {
      await assertSafe(path);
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
