// Local job state: .werk/state/<issue>.json is the truth for a running job;
// .werk/state/<issue>/ holds its prompts, results, spec and gate logs.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

  /**
   * Where a stage's prompt and result files live: inside the job's worktree once it has one, so an agent working
   * there reaches them without access to anything outside it; else the job's state folder.
   */
  exchangeDir(issue: number, worktree?: string): string {
    const d = worktree ? join(worktree, EXCHANGE_DIR) : this.jobDir(issue);
    // A container with the worktree mounted can swap this folder for a link to a host folder.
    if (worktree && lstatSync(d, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error(`${d} is not a directory`);
    mkdirSync(d, { recursive: true });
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
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        mkdirSync(lock);
        writeFileSync(join(lock, 'pid'), String(process.pid));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        if (lockIsStale(lock)) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
        if (Date.now() > deadline) throw new Error(`issue #${issue} is locked (${lock}); remove it if no werk process is running`);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    try {
      return await fn();
    } finally {
      rmSync(lock, { recursive: true, force: true });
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
