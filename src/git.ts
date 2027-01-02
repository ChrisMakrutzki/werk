// Real git, worktree and pull-request adapters.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { type ExecError, GH_RETRY_DELAYS_MS, type RetryOptions, type RunOptions, run, runRetried } from './exec.js';
import { BaseDivergedError, BaseMovedError, LandWaitError, MergeRefusedError, type Git, type PrState, type Proposals, type RemoveOptions, type Worktrees } from './ports.js';

// An agent can write the repo's shared .git: its hooks and config must not make werk's own git run a program.

/**
 * Command-level config for every git, gh and wt process werk starts; git, every git those tools run and a repo nested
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

/** Runs a git, gh or wt process for the repo at `dir`: refuses when its config names a program, and never runs its hooks. */
async function guarded(dir: string, file: string, args: string[], opts: RunOptions & { retry?: RetryOptions } = {}): Promise<string> {
  await assertSafe(dir);
  const { retry, ...rest } = opts;
  const o = { ...rest, env: gitEnv(rest.env) };
  return retry ? runRetried(file, args, { ...o, retry }) : run(file, args, o);
}

const git = (cwd: string, ...args: string[]) => guarded(cwd, 'git', ['-C', cwd, ...args]);
/** `repeatable: false` for a call that creates something: it is not retried on an error that leaves it unclear whether GitHub got it. */
const gh = (cwd: string, args: string[], input?: string, repeatable = true) =>
  guarded(cwd, 'gh', args, { cwd, ...(input !== undefined ? { input } : {}), retry: { delaysMs: GH_RETRY_DELAYS_MS, repeatable } });
const ghJson = async <T>(cwd: string, args: string[]) => JSON.parse(await gh(cwd, args)) as T;

/** No branch to use as the base was found. */
export class BaseBranchError extends Error {}

/** How a job reaches the base: `via = "pr"` goes through GitHub; `local` lands on the local base branch, and `push = "main"` also on `origin`. */
export interface MergeMode {
  via: 'pr' | 'local';
  push: 'none' | 'main';
}

/** Plain git for the repo at `root`, the main checkout; never calls gh. */
export class LocalGit implements Git {
  private defaultBranchName?: string;

  constructor(
    private root: string,
    private mode: MergeMode = { via: 'pr', push: 'none' },
  ) {}

  private get local(): boolean {
    return this.mode.via === 'local';
  }

  /** Whether the base lives on a remote: always with PRs, with a local merge only when it is pushed. */
  private get remote(): boolean {
    return !this.local || this.mode.push === 'main';
  }

  async defaultBranch(): Promise<string> {
    if (this.defaultBranchName !== undefined) return this.defaultBranchName;
    const read = async () => (await git(this.root, 'symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD')).trim().replace(/^origin\//, '');
    let name: string;
    try {
      try {
        name = await read();
      } catch (e) {
        if ((e as ExecError).code !== 1) throw e;
        // origin/HEAD is unset: a local merge has no need for a remote, so it names the branch itself; else ask the remote once.
        if (this.local) return (this.defaultBranchName = await this.localDefaultBranch());
        await git(this.root, 'remote', 'set-head', 'origin', '--auto');
        name = await read();
      }
    } catch (e) {
      if (e instanceof UnsafeGitConfigError || (this.local && e instanceof BaseBranchError)) throw e;
      const first = ((e as Error).message ?? String(e)).split('\n')[0];
      throw new Error(`could not read the default branch from refs/remotes/origin/HEAD: ${first}`);
    }
    this.defaultBranchName = name;
    return name;
  }

  /** `init.defaultBranch`, else `main`, else `master`: the first that exists as a local branch. */
  private async localDefaultBranch(): Promise<string> {
    const configured = await git(this.root, 'config', 'init.defaultBranch').then((o) => o.trim(), (e) => (e instanceof UnsafeGitConfigError ? Promise.reject(e) : ''));
    for (const name of [configured, 'main', 'master']) {
      if (!name) continue;
      try {
        await git(this.root, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`);
        return name;
      } catch (e) {
        if (e instanceof UnsafeGitConfigError) throw e;
      }
    }
    throw new BaseBranchError('could not find the base branch: set refs/remotes/origin/HEAD or init.defaultBranch');
  }

  async changedFiles(worktree: string): Promise<string[]> {
    const out = await git(worktree, 'diff', '--name-only', `${await this.diffBase()}...HEAD`);
    return out.split('\n').filter(Boolean);
  }

  async changedLines(worktree: string): Promise<number> {
    const out = await git(worktree, 'diff', '--numstat', `${await this.diffBase()}...HEAD`);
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
    return this.hunkRanges(await git(worktree, 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', `${await this.diffBase()}...HEAD`), 'hunks');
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
    return (await git(worktree, 'log', '--oneline', `${await this.diffBase()}..HEAD`)).trim();
  }

  async carriedBranches(worktree: string, branches: string[]): Promise<string[]> {
    if (!branches.length) return [];
    const base = await this.diffBase();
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

  async baseCheckout(worktree: string, base: string, overlay: { write: string[]; remove: string[] }, parent?: string): Promise<string> {
    const path = mkdtempSync(join(parent ?? tmpdir(), 'werk-base-'));
    try {
      await git(worktree, 'worktree', 'add', '--detach', '--quiet', path, base);
      // The overlay goes through git, which refuses a path beyond a symlink: `parent` may be writable from a container,
      // so nothing is written or removed by following a link someone planted there. File names come from the branch, so they
      // are literal paths, never globs: a committed `test/*.test.ts` must not match its siblings.
      if (overlay.write.length) await git(path, '--literal-pathspecs', 'checkout', (await git(worktree, 'rev-parse', 'HEAD')).trim(), '--', ...overlay.write);
      if (overlay.remove.length) await git(path, '--literal-pathspecs', 'rm', '-f', '-q', '--ignore-unmatch', '--', ...overlay.remove);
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

  async userName(): Promise<string | undefined> {
    const name = await git(this.root, 'config', 'user.name').then((o) => o.trim(), (e) => (e instanceof UnsafeGitConfigError ? Promise.reject(e) : ''));
    return name || undefined;
  }

  async fetchBase(): Promise<void> {
    await this.fetchRemote(this.root);
  }

  async landed(gated: { head: string; base: string }): Promise<string | undefined> {
    await this.fetchBase();
    let tree: string;
    try {
      tree = (await git(this.root, 'rev-parse', '--verify', '-q', `${gated.head}^{tree}`)).trim();
      await git(this.root, 'rev-parse', '--verify', '-q', `${gated.base}^{commit}`);
    } catch (e) {
      // rev-parse --verify -q exits 1 for an object that is gone; anything else is git failing.
      if ((e as ExecError).code === 1) return undefined;
      throw e;
    }
    const out = await git(this.root, 'log', '--format=%H %P %T', `${gated.base}..${await this.diffBase()}`);
    for (const line of out.split('\n')) {
      const [commit, parents, commitTree] = line.trim().split(' ');
      if (commit && parents === gated.base && commitTree === tree) return commit;
    }
    return undefined;
  }

  /** Fetches `origin/<default>` from `cwd` unless the base is purely local; with `push = "main"` a local base that is strictly behind it is moved up. */
  private async fetchRemote(cwd: string): Promise<void> {
    if (!this.remote) return;
    const branch = await this.defaultBranch();
    await git(cwd, 'fetch', '--quiet', 'origin', branch);
    if (!this.local) return;
    const [mine, theirs] = await Promise.all([git(this.root, 'rev-parse', `refs/heads/${branch}`), git(this.root, 'rev-parse', `refs/remotes/origin/${branch}`)]);
    if (mine.trim() === theirs.trim()) return;
    try {
      await git(this.root, 'merge-base', '--is-ancestor', mine.trim(), theirs.trim());
    } catch (e) {
      // Diverged: both stay as they are; landing refuses.
      if ((e as ExecError).code === 1) return;
      throw e;
    }
    // Under a dirty tree the checked-out branch stays where it is.
    if ((await this.checkoutState(branch)) !== 'dirty') await this.moveBase(branch, mine.trim(), theirs.trim());
  }

  /** The main checkout relative to `branch`: not on it, or on it with (`dirty`) or without (`clean`) changes to tracked files. */
  private async checkoutState(branch: string): Promise<'elsewhere' | 'clean' | 'dirty'> {
    let current: string;
    try {
      current = (await git(this.root, 'symbolic-ref', '-q', '--short', 'HEAD')).trim();
    } catch (e) {
      if ((e as ExecError).code === 1) return 'elsewhere';
      throw e;
    }
    if (current !== branch) return 'elsewhere';
    return (await git(this.root, 'status', '--porcelain', '--untracked-files=no')).trim() ? 'dirty' : 'clean';
  }

  /** Moves `refs/heads/<branch>` from `from` to `to`, then brings the main checkout along when it is on that branch and clean. The move is a compare-and-swap: when the ref is no longer `from` (something else moved it), the ref and the checkout are both left as they are, and the next fetch tries again. */
  private async moveBase(branch: string, from: string, to: string): Promise<void> {
    // Judged before the ref moves: after it, the checkout's index differs from its HEAD.
    const state = await this.checkoutState(branch);
    try {
      await git(this.root, 'update-ref', `refs/heads/${branch}`, to, from);
    } catch (e) {
      if (e instanceof UnsafeGitConfigError) throw e;
      return;
    }
    if (state === 'clean') await git(this.root, 'read-tree', '-u', '-m', from, to);
  }

  async land(gated: { head: string; base: string }, message: string): Promise<{ commit: string }> {
    const branch = await this.defaultBranch();
    if ((await this.checkoutState(branch)) === 'dirty') throw new LandWaitError(`the main checkout has ${branch} checked out with changes to tracked files`);
    const tree = (await git(this.root, 'rev-parse', `${gated.head}^{tree}`)).trim();
    // `git commit-tree` ignores commit.gpgsign (it signs only with -S), so werk honours the setting itself.
    const sign = (await git(this.root, 'config', '--bool', 'commit.gpgsign').catch(() => '')).trim() === 'true';
    const commit = (await guarded(this.root, 'git', ['-C', this.root, 'commit-tree', tree, '-p', gated.base, ...(sign ? ['-S'] : [])], { input: message.endsWith('\n') ? message : `${message}\n` })).trim();
    if (this.mode.push === 'main') {
      try {
        await git(this.root, 'push', '--quiet', `--force-with-lease=${branch}:${gated.base}`, 'origin', `${commit}:refs/heads/${branch}`);
      } catch (e) {
        if (e instanceof UnsafeGitConfigError) throw e;
        // Only a remote base that is not the gated one makes this a refusal; any other failure is the push's own.
        await git(this.root, 'fetch', '--quiet', 'origin', branch);
        const theirs = (await git(this.root, 'rev-parse', `refs/remotes/origin/${branch}`)).trim();
        const mine = (await git(this.root, 'rev-parse', `refs/heads/${branch}`)).trim();
        try {
          await git(this.root, 'merge-base', '--is-ancestor', mine, theirs);
        } catch (err) {
          if ((err as ExecError).code === 1) throw new BaseDivergedError(branch);
          throw err;
        }
        if (theirs === gated.base) throw e;
        throw new BaseMovedError(`origin/${branch} is ${theirs}, the gate passed on ${gated.base}`);
      }
    }
    const tip = (await git(this.root, 'rev-parse', '-q', '--verify', `refs/heads/${branch}`).catch(() => '')).trim();
    try {
      await git(this.root, 'update-ref', `refs/heads/${branch}`, commit, gated.base);
    } catch (e) {
      if (e instanceof UnsafeGitConfigError) throw e;
      throw new BaseMovedError(`${branch} is ${tip || 'gone'}, the gate passed on ${gated.base}`);
    }
    return { commit };
  }

  async updateCheckout(from?: string): Promise<{ reason?: string; branch: string; moved: boolean }> {
    const branch = await this.defaultBranch();
    const remote = await this.diffBase();
    try {
      if (!this.local) await git(this.root, 'fetch', '--quiet', 'origin', branch);
      let current: string;
      try {
        current = (await git(this.root, 'symbolic-ref', '-q', '--short', 'HEAD')).trim();
      } catch (e) {
        if ((e as ExecError).code === 1) return { branch, reason: 'HEAD is detached', moved: false };
        throw e;
      }
      if (current !== branch) return { branch, reason: `on branch ${current}, not ${branch}`, moved: false };
      if (this.local) {
        // The ref moved already: index and files are expected to equal the old tip, so that is what "no changes" is measured against.
        if (from === undefined || from === (await git(this.root, 'rev-parse', 'HEAD')).trim()) return { branch, moved: false };
        for (const args of [['diff', '--quiet', from], ['diff', '--cached', '--quiet', from]]) {
          try {
            await git(this.root, ...args);
          } catch (e) {
            if ((e as ExecError).code === 1) return { branch, reason: 'working tree has local changes', moved: false };
            throw e;
          }
        }
        await git(this.root, 'read-tree', '-u', '-m', from, 'HEAD');
        return { branch, moved: true };
      }
      if ((await git(this.root, 'status', '--porcelain', '--untracked-files=no')).trim()) return { branch, reason: 'working tree has local changes', moved: false };
      try {
        await git(this.root, 'merge-base', '--is-ancestor', 'HEAD', remote);
      } catch (e) {
        if ((e as ExecError).code === 1) return { branch, reason: `${branch} has commits not on ${remote}`, moved: false };
        throw e;
      }
      const before = (await git(this.root, 'rev-parse', 'HEAD')).trim();
      await git(this.root, 'merge', '--ff-only', '--quiet', remote);
      return { branch, moved: (await git(this.root, 'rev-parse', 'HEAD')).trim() !== before };
    } catch (e) {
      return { branch, reason: ((e as Error).message ?? String(e)).split('\n')[0], moved: false };
    }
  }

  async containsBase(worktree: string): Promise<boolean> {
    await this.fetchRemote(worktree);
    try {
      await git(worktree, 'merge-base', '--is-ancestor', await this.diffBase(), 'HEAD');
      return true;
    } catch (e) {
      if ((e as ExecError).code === 1) return false;
      throw e;
    }
  }

  async reverts(): Promise<{ sha: string; message: string }[]> {
    await this.fetchBase();
    const out = await git(this.root, 'log', await this.diffBase(), '--grep=^Revert', '--format=%H%x00%B%x1e');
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
    const head = (await git(worktree, 'rev-parse', 'HEAD')).trim();
    const base = (await git(worktree, 'merge-base', 'HEAD', await this.diffBase())).trim();
    return { head, base };
  }

  async baseTip(worktree: string): Promise<string> {
    await this.fetchRemote(worktree);
    return (await git(worktree, 'rev-parse', await this.diffBase())).trim();
  }

  async rebaseOntoBase(worktree: string): Promise<{ from: string } | null> {
    const from = (await git(worktree, 'rev-parse', 'HEAD')).trim();
    try {
      await git(worktree, 'rebase', await this.diffBase());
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
      const base = await this.diffBase();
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
    return `${this.local ? 'refs/heads' : 'origin'}/${await this.defaultBranch()}`;
  }
}

/** Pull requests via gh; the branch goes up with git. `root` is the main checkout, `git` supplies the default branch. */
/** Classify `gh pr checks --json name,bucket` entries. `cancelled` is `merge.cancelled_checks`. */
export function summarizeChecks(
  checks: { name: string; bucket: string }[],
  cancelled: 'ignore' | 'fail' = 'ignore',
): { state: 'passing' | 'pending' | 'failing'; detail: string } {
  const names = (pred: (bucket: string) => boolean) => checks.filter((c) => pred(c.bucket)).map((c) => c.name);
  const failed = names((b) => b === 'fail' || (cancelled === 'fail' && b === 'cancel'));
  if (failed.length) return { state: 'failing', detail: `checks failed: ${failed.join(', ')}` };
  const pending = names((b) => b === 'pending');
  if (pending.length) return { state: 'pending', detail: `checks still pending: ${pending.join(', ')}` };
  const cancelledNames = names((b) => b === 'cancel');
  if (!cancelledNames.length) return { state: 'passing', detail: `${checks.length} checks passed` };
  const ran = checks.length - cancelledNames.length;
  if (!ran) return { state: 'failing', detail: `checks cancelled: ${cancelledNames.join(', ')}` };
  return { state: 'passing', detail: `${ran} checks passed; cancelled: ${cancelledNames.join(', ')}` };
}

export class GitHubProposals implements Proposals {
  constructor(
    private root: string,
    private repo: Git,
    opts: { cancelledChecks?: 'ignore' | 'fail' } = {},
  ) {
    this.cancelledChecks = opts.cancelledChecks ?? 'ignore';
  }

  private cancelledChecks: 'ignore' | 'fail';

  async push(worktree: string, branch: string): Promise<void> {
    // The branch belongs to the job; a builder may have rewritten its own commits.
    await git(worktree, 'push', '--force-with-lease', '-u', 'origin', `HEAD:refs/heads/${branch}`);
  }

  async createDraftPr(worktree: string, branch: string, title: string, body: string) {
    const out = await gh(worktree, ['pr', 'create', '--draft', '--head', branch, '--base', await this.repo.defaultBranch(), '--title', title, '--body-file', '-'], body, false);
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
    await gh(this.root, ['pr', 'comment', String(pr), '--body-file', '-'], body, false);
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
    return summarizeChecks(JSON.parse(out) as { name: string; bucket: string }[], this.cancelledChecks);
  }

  async merge(pr: number, expectedHead: string, body: string): Promise<void> {
    try {
      await gh(this.root, ['pr', 'merge', String(pr), '--squash', '--delete-branch=false', '--match-head-commit', expectedHead, '--body', body]);
    } catch (e) {
      // Compare heads rather than gh's message: a refusal is the PR head not being the gated one.
      const head = await ghJson<{ headRefOid: string }>(this.root, ['pr', 'view', String(pr), '--json', 'headRefOid']).then((r) => r.headRefOid, () => expectedHead);
      if (head !== expectedHead) throw new MergeRefusedError(head, expectedHead);
      throw e;
    }
    // The local branch belongs to the worktree, which cleanup removes; the remote branch goes here.
    const { headRefName } = await ghJson<{ headRefName: string }>(this.root, ['pr', 'view', String(pr), '--json', 'headRefName']);
    await git(this.root, 'push', 'origin', '--delete', headRefName).catch(() => undefined);
  }

  async prState(pr: number): Promise<PrState> {
    const r = await ghJson<{ state: string; mergeable: string }>(this.root, ['pr', 'view', String(pr), '--json', 'state,mergeable']);
    const state = r.state === 'MERGED' ? 'merged' : r.state === 'CLOSED' ? 'closed' : 'open';
    return { state, conflicting: state === 'open' && r.mergeable === 'CONFLICTING' };
  }
}

/** `wt` (worktrunk). */
export class WtWorktrees implements Worktrees {
  constructor(
    private root: string,
    private baseRef: () => Promise<string>,
    /** Brings the base up to date before a branch starts from it: `Git.fetchBase`. */
    private fetchBase: () => Promise<void>,
  ) {}

  async create(branch: string) {
    const base = await this.baseRef();
    await this.fetchBase();
    // No --no-hooks: wt reads project hooks from the worktree it runs in, here the main checkout (the user's own, which no job writes), not the new worktree.
    // Users rely on pre-start/post-start there for setup such as `npm ci`.
    const r = JSON.parse(await guarded(this.root, 'wt', ['-C', this.root, 'switch', '--create', branch, '--base', base, '--no-cd', '--yes', '--format', 'json'])) as { path: string };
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

/** Plain `git worktree`, next to the main checkout. */
export class GitWorktrees implements Worktrees {
  constructor(
    private root: string,
    private baseRef: () => Promise<string>,
    /** Brings the base up to date before a branch starts from it: `Git.fetchBase`. */
    private fetchBase: () => Promise<void>,
  ) {}

  async create(branch: string) {
    const base = await this.baseRef();
    const path = join(dirname(this.root), `${basename(this.root)}-${branch.replaceAll('/', '-')}`);
    await this.fetchBase();
    await git(this.root, 'worktree', 'add', '--no-track', path, '-b', branch, base);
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
