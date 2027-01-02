// Local job state: .werk/state/<issue>.json is the truth for a running job;
// .werk/state/<issue>/ holds its prompts, results, spec and gate logs. A routine's folder is .werk/state/routines/<name>/.

import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Subject, isIssue, subjectPath } from './subject.js';
import type { Job } from './types.js';

/** The folder inside a worktree for werk's prompt and result files; kept out of git by info/exclude. */
export const EXCHANGE_DIR = '.werk-job';

/** How many times `claimLiveMarker` tries to link its marker before it gives up. */
const CLAIM_ATTEMPTS = 5;

export class StateStore {
  readonly dir: string;

  /** `ref` names an issue in messages (`W-12` or `#12`). */
  constructor(
    root: string,
    private readonly ref: (n: number) => string = (n) => `#${n}`,
  ) {
    this.dir = join(root, '.werk', 'state');
  }

  private file(issue: number) {
    return join(this.dir, `${issue}.json`);
  }

  /** The subject's state folder, created: `<issue>/`, or `routines/<name>/`. */
  subjectDir(subject: Subject): string {
    const d = join(this.dir, subjectPath(subject));
    mkdirSync(d, { recursive: true });
    return d;
  }

  jobDir(issue: number): string {
    return this.subjectDir({ issue });
  }

  /** Where an agent's readable live log goes: a host-only folder no container mounts writable. Creates nothing; `logKey` names the key. */
  liveLogFile(subject: Subject, key: string): string {
    return join(this.dir, 'live', subjectPath(subject), `${key}.log`);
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
  exchangeDir(subject: Subject, worktree?: string): string {
    const d = worktree ? join(worktree, EXCHANGE_DIR) : this.subjectDir(subject);
    if (!worktree) return d;
    const pre = lstatSync(d, { throwIfNoEntry: false });
    if (pre && !pre.isDirectory()) throw new Error(`${d} is not a directory`);
    if (!pre) mkdirSync(d, { recursive: true });
    if (!lstatSync(d).isDirectory() || realpathSync(d) !== join(realpathSync(worktree), EXCHANGE_DIR)) throw new Error(`${d} is not a directory`);
    return d;
  }

  resultFile(subject: Subject, stage: string, reviewer?: string, worktree?: string): string {
    return join(this.exchangeDir(subject, worktree), reviewer ? `review.${reviewer}.result.json` : `${stage}.result.json`);
  }

  /** Where a command agent may leave its token usage, read once with its report. */
  usageFile(subject: Subject, stage: string, reviewer?: string, worktree?: string): string {
    return join(this.exchangeDir(subject, worktree), reviewer ? `review.${reviewer}.usage.json` : `${stage}.usage.json`);
  }

  promptFile(subject: Subject, stage: string, reviewer?: string, worktree?: string): string {
    return join(this.exchangeDir(subject, worktree), reviewer ? `review.${reviewer}.prompt.md` : `${stage}.prompt.md`);
  }

  get(issue: number): Job | undefined {
    const f = this.file(issue);
    if (!existsSync(f)) return undefined;
    try {
      return JSON.parse(readFileSync(f, 'utf8')) as Job;
    } catch (e) {
      throw new Error(`${f}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  all(): Job[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => this.get(Number(f.slice(0, -5)))!)
      .sort((a, b) => a.issue - b.issue);
  }

  /** Like `all`, but skips a state file that does not parse. */
  allReadable(): Job[] {
    if (!existsSync(this.dir)) return [];
    const jobs: Job[] = [];
    for (const f of readdirSync(this.dir).filter((f) => /^\d+\.json$/.test(f))) {
      try {
        const job = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as Job;
        if (job && typeof job.issue === 'number') jobs.push(job);
      } catch {
        // not this caller's concern
      }
    }
    return jobs.sort((a, b) => a.issue - b.issue);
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
    const d = this.exchangeDir({ issue }, worktree);
    const prefix = stage === 'review' ? 'review.' : `${stage}.`;
    for (const f of readdirSync(d)) {
      if (!f.startsWith(prefix) || !f.endsWith('.result.json')) continue;
      if (keepNewerThan !== undefined && statSync(join(d, f)).mtimeMs > keepNewerThan) continue;
      rmSync(join(d, f));
    }
  }

  /** Serialises transitions of one job across processes (parallel reviewer reports). */
  async withLock<T>(subject: Subject, fn: () => Promise<T>): Promise<T> {
    const lock = join(this.dir, `${subjectPath(subject)}.lock`);
    mkdirSync(dirname(lock), { recursive: true });
    const who = isIssue(subject) ? `issue ${this.ref(subject.issue)}` : `routine ${subject.routine}`;
    return withPidLock(lock, 30_000, `${who} is locked (${lock}); remove it if no werk process is running`, fn);
  }

  /** Where a live `werk agent` of an action leaves its pid (`.werk/state/live/<n>/<key>.pid`): in the host-only live folder, so no container can plant or remove one. */
  liveMarker(subject: Subject, key: string): string {
    return join(this.dir, 'live', subjectPath(subject), `${key}.pid`);
  }

  /**
   * Claims the action `key` for this process: the marker is written to a temp file and linked into place, so it is created
   * exclusively and no reader sees it empty. Returns undefined once this process holds it, the pid of another live `werk agent`
   * that holds it, or 'contended' when it could not be claimed within a few attempts and no live holder was seen.
   */
  claimLiveMarker(subject: Subject, key: string): number | 'contended' | undefined {
    const file = this.liveMarker(subject, key);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${process.pid}\n`);
    try {
      for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
        try {
          linkSync(tmp, file);
          return undefined;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        const pid = readMarkerPid(file);
        if (pid === process.pid) return undefined;
        if (pid === 'gone') continue;
        if (pidAlive(pid)) return pid;
        rmSync(file, { force: true });
      }
      return 'contended';
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  /** Removes the marker of the action `key` only when it names this process. */
  removeLiveMarker(subject: Subject, key: string): void {
    const file = this.liveMarker(subject, key);
    if (readMarkerPid(file) === process.pid) rmSync(file, { force: true });
  }

  /** The keys of a job's actions a live `werk agent` runs. A marker whose process is gone is cleared. */
  liveAgents(subject: Subject): string[] {
    const dir = join(this.dir, 'live', subjectPath(subject));
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const keys: string[] = [];
    for (const f of files) {
      if (!f.endsWith('.pid')) continue;
      const file = join(dir, f);
      const pid = readMarkerPid(file);
      if (pid === 'gone') continue;
      if (pidAlive(pid)) keys.push(f.slice(0, -'.pid'.length));
      else rmSync(file, { force: true });
    }
    return keys;
  }
}

/** The pid a marker holds (NaN when unparseable), or 'gone' when the marker does not exist. */
function readMarkerPid(file: string): number | 'gone' {
  try {
    return Number(readFileSync(file, 'utf8').trim());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'gone';
    throw e;
  }
}

/** Whether a process with this pid exists. */
export function pidAlive(pid: number): boolean {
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
  return !pidAlive(pid);
}
