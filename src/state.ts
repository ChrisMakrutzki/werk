// Local job state: .werk/state/<issue>.json is the truth for a running job;
// .werk/state/<issue>/ holds its prompts, results, spec and gate logs.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Job } from './types.js';

/** The folder inside a worktree for werk's prompt and result files; kept out of git by info/exclude. */
export const EXCHANGE_DIR = '.werk-job';

export class StateStore {
  readonly dir: string;

  constructor(root: string) {
    this.dir = join(root, '.werk', 'state');
  }

  private file(issue: number) {
    return join(this.dir, `${issue}.json`);
  }

  jobDir(issue: number): string {
    const d = join(this.dir, String(issue));
    mkdirSync(d, { recursive: true });
    return d;
  }

  /** Where an agent's readable live log goes: a host-only folder no container mounts writable. Creates nothing; `logKey` names the key. */
  liveLogFile(issue: number, key: string): string {
    return join(this.dir, 'live', String(issue), `${key}.log`);
  }

  /**
   * Where a stage's prompt and result files live: inside the job's worktree once it has one, so an agent working
   * there reaches them without access to anything outside it; else the job's state folder.
   *
   * A container with the worktree mounted, or a process left running in one, can swap the folder for a link to a host
   * folder. The folder is verified after it is created (`mkdirSync` succeeds through a link to a directory): a real
   * directory whose real path is the worktree's own `.werk-job`. Callers call this again right before each host write,
   * read-then-remove or removal there, with no `await` in between.
   *
   * Accepted residual race: Node has no `openat`/dirfd API, so a swap between this check and the syscall that follows
   * (microseconds, the same synchronous tick) is still possible. The final path component stays protected by the
   * `NoFollow` helpers.
   */
  exchangeDir(issue: number, worktree?: string): string {
    const d = worktree ? join(worktree, EXCHANGE_DIR) : this.jobDir(issue);
    if (!worktree) return d;
    const pre = lstatSync(d, { throwIfNoEntry: false });
    if (pre && !pre.isDirectory()) throw new Error(`${d} is not a directory`);
    if (!pre) mkdirSync(d, { recursive: true });
    if (!lstatSync(d).isDirectory() || realpathSync(d) !== join(realpathSync(worktree), EXCHANGE_DIR)) throw new Error(`${d} is not a directory`);
    return d;
  }

  resultFile(issue: number, stage: string, reviewer?: string, worktree?: string): string {
    return join(this.exchangeDir(issue, worktree), reviewer ? `review.${reviewer}.result.json` : `${stage}.result.json`);
  }

  /** Where a command agent may leave its token usage, read once with its report. */
  usageFile(issue: number, stage: string, reviewer?: string, worktree?: string): string {
    return join(this.exchangeDir(issue, worktree), reviewer ? `review.${reviewer}.usage.json` : `${stage}.usage.json`);
  }

  promptFile(issue: number, stage: string, reviewer?: string, worktree?: string): string {
    return join(this.exchangeDir(issue, worktree), reviewer ? `review.${reviewer}.prompt.md` : `${stage}.prompt.md`);
  }

  get(issue: number): Job | undefined {
    const f = this.file(issue);
    return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as Job) : undefined;
  }

  all(): Job[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => this.get(Number(f.slice(0, -5)))!)
      .sort((a, b) => a.issue - b.issue);
  }

  save(job: Job): void {
    mkdirSync(this.dir, { recursive: true });
    const f = this.file(job.issue);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(job, null, 2) + '\n');
    renameSync(tmp, f);
  }

  remove(issue: number): void {
    rmSync(this.file(issue), { force: true });
    rmSync(join(this.dir, String(issue)), { recursive: true, force: true });
    rmSync(join(this.dir, 'live', String(issue)), { recursive: true, force: true });
  }

  /** Clears the result files of a stage the job is entering, so stale results never count. Files modified after `keepNewerThan` (ms) stay. */
  clearResults(issue: number, stage: string, worktree?: string, keepNewerThan?: number): void {
    const d = this.exchangeDir(issue, worktree);
    const prefix = stage === 'review' ? 'review.' : `${stage}.`;
    for (const f of readdirSync(d)) {
      if (!f.startsWith(prefix) || !f.endsWith('.result.json')) continue;
      if (keepNewerThan !== undefined && statSync(join(d, f)).mtimeMs > keepNewerThan) continue;
      rmSync(join(d, f));
    }
  }

  /** Serialises transitions of one job across processes (parallel reviewer reports). */
  async withLock<T>(issue: number, fn: () => Promise<T>): Promise<T> {
    mkdirSync(this.dir, { recursive: true });
    const lock = join(this.dir, `${issue}.lock`);
    return withPidLock(lock, 30_000, `issue #${issue} is locked (${lock}); remove it if no werk process is running`, fn);
  }

  /** Where a live `werk agent` of an action leaves its pid (`.werk/state/live/<n>/<key>.pid`): in the host-only live folder, so no container can plant or remove one. */
  liveMarker(issue: number, key: string): string {
    return join(this.dir, 'live', String(issue), `${key}.pid`);
  }

  /** Records that this process runs the action `key` of the job. */
  writeLiveMarker(issue: number, key: string): void {
    const file = this.liveMarker(issue, key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${process.pid}\n`);
  }

  removeLiveMarker(issue: number, key: string): void {
    rmSync(this.liveMarker(issue, key), { force: true });
  }

  /** The keys of a job's actions a live `werk agent` runs. A marker whose process is gone is cleared. */
  liveAgents(issue: number): string[] {
    const dir = join(this.dir, 'live', String(issue));
    if (!existsSync(dir)) return [];
    const keys: string[] = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.pid')) continue;
      const file = join(dir, f);
      const pid = Number(readFileSync(file, 'utf8').trim());
      if (pidAlive(pid)) keys.push(f.slice(0, -'.pid'.length));
      else rmSync(file, { force: true });
    }
    return keys;
  }
}

/** Whether a process with this pid exists. */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Lock holders of this process, so two callers in it queue instead of waiting on their own pid. */
const held = new Map<string, Promise<unknown>>();

/**
 * Runs fn holding a lock directory (`mkdir` is atomic; its `pid` file names the holder). A lock of a process that is gone is
 * taken over; waiting longer than `deadlineMs` throws `busy`.
 */
export async function withPidLock<T>(lock: string, deadlineMs: number, busy: string, fn: () => Promise<T>): Promise<T> {
  const before = held.get(lock) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(() => acquire(lock, deadlineMs, busy)).then(async () => {
    try {
      return await fn();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  });
  held.set(lock, mine);
  try {
    return await mine;
  } finally {
    if (held.get(lock) === mine) held.delete(lock);
  }
}

async function acquire(lock: string, deadlineMs: number, busy: string): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'pid'), String(process.pid));
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (lockIsStale(lock)) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(busy);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** A lock whose process is gone, left behind by a crash. A lock without a pid yet is being taken: not stale. */
export function lockIsStale(lock: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(join(lock, 'pid'), 'utf8'));
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
