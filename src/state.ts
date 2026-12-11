// Local job state: .werk/state/<issue>.json is the truth for a running job;
// .werk/state/<issue>/ holds its prompts, results, spec and gate logs.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Job } from './types.js';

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

  resultFile(issue: number, stage: string, reviewer?: string): string {
    return join(this.jobDir(issue), reviewer ? `review.${reviewer}.result.json` : `${stage}.result.json`);
  }

  promptFile(issue: number, stage: string, reviewer?: string): string {
    return join(this.jobDir(issue), reviewer ? `review.${reviewer}.prompt.md` : `${stage}.prompt.md`);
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

  /** Clears the result files of a stage the job is entering, so stale results never count. */
  clearResults(issue: number, stage: string): void {
    const d = this.jobDir(issue);
    const prefix = stage === 'review' ? 'review.' : `${stage}.`;
    for (const f of readdirSync(d)) {
      if (f.startsWith(prefix) && f.endsWith('.result.json')) rmSync(join(d, f));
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
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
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
