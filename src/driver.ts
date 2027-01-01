// .werk/state/driver.json: the driver working this project, so two never run at once. `werk run` holds it for its
// lifetime under its pid; a session driver (`/werk loop`) has no process of its own, so it claims it with
// `werk driver claim --session`, keeps it fresh through the werk commands it runs, and releases it at the end.

import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pidAlive, type StateStore } from './state.js';

/** `run` and `watch` are `werk run` (with `--watch`), under their pid; `session` is a session driver. */
export type DriverMode = 'run' | 'watch' | 'session';

export interface DriverLock {
  mode: DriverMode;
  /** The `werk run` process; absent for a session. A watcher that restarts itself keeps its pid. */
  pid?: number;
  /** When the driver claimed the lock (ISO). */
  started: string;
  /** When the driver last asked `next` (ISO). */
  seen: string;
  /** `--only`: the one issue it drives. */
  only?: number;
}

/** A session lock nothing refreshed for this long belongs to a session that ended without releasing it. */
export const SESSION_STALE_MS = 2 * 60 * 60 * 1000;

/** How many times `claimDriver` tries to link its lock before it gives up. */
const CLAIM_ATTEMPTS = 5;

export function driverFile(store: StateStore): string {
  return join(store.dir, 'driver.json');
}

/** The lock as it is on disk, or undefined when there is none or it does not parse. */
export function readDriver(store: StateStore): DriverLock | undefined {
  let text: string;
  try {
    text = readFileSync(driverFile(store), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    const lock = JSON.parse(text) as DriverLock;
    return lock.mode === 'run' || lock.mode === 'watch' || lock.mode === 'session' ? lock : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the lock's driver still runs: a live pid, or a session seen within `SESSION_STALE_MS`. */
export function driverLive(lock: DriverLock, now = Date.now()): boolean {
  if (lock.mode !== 'session') return lock.pid !== undefined && pidAlive(lock.pid);
  return now - Date.parse(lock.seen) < SESSION_STALE_MS;
}

/** The lock this process holds: a `werk run` lock under its own pid (also after a watcher restarted itself in place). */
function mine(lock: DriverLock): boolean {
  return lock.mode !== 'session' && lock.pid === process.pid;
}

export type Claim = { ok: true; replaced?: DriverLock } | { ok: false; holder: DriverLock };

/**
 * Takes the lock for a driver: the lock is written to a temp file and linked into place, so it is created exclusively and no
 * reader sees it half-written. A live holder other than this process refuses it, unless `force`; a stale one (or one that
 * does not parse) is replaced, and returned as `replaced`.
 */
export function claimDriver(store: StateStore, mode: DriverMode, opts: { only?: number; force?: boolean } = {}): Claim {
  const file = driverFile(store);
  const now = new Date().toISOString();
  const lock: DriverLock = { mode, ...(mode !== 'session' ? { pid: process.pid } : {}), started: now, seen: now, ...(opts.only !== undefined ? { only: opts.only } : {}) };
  mkdirSync(store.dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(lock, null, 2) + '\n');
  let replaced: DriverLock | undefined;
  try {
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
      try {
        linkSync(tmp, file);
        return { ok: true, ...(replaced ? { replaced } : {}) };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      const held = readDriver(store);
      if (held && mine(held)) {
        // A watcher restarted in place takes its own lock back, in the mode it now runs in.
        writeFileSync(tmp, JSON.stringify({ ...lock, started: held.started }, null, 2) + '\n');
        renameSync(tmp, file);
        return { ok: true };
      }
      if (held && driverLive(held) && !opts.force) return { ok: false, holder: held };
      replaced = held ?? replaced;
      rmSync(file, { force: true });
    }
    throw new Error(`could not take ${file}: another driver keeps claiming it`);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Marks the driver as seen now: this process's `werk run` lock (`run`), or a session lock (the commands a session driver runs). */
export function touchDriver(store: StateStore, who: 'run' | 'session'): void {
  const lock = readDriver(store);
  if (!lock || (who === 'run' ? !mine(lock) : lock.mode !== 'session')) return;
  const file = driverFile(store);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...lock, seen: new Date().toISOString() }, null, 2) + '\n');
  renameSync(tmp, file);
}

/** Removes the lock when it is this process's `werk run` lock (`run`), or, for `session`, a session lock. Returns whether it did. */
export function releaseDriver(store: StateStore, who: 'run' | 'session'): boolean {
  const lock = readDriver(store);
  if (!lock || (who === 'run' ? !mine(lock) : lock.mode !== 'session')) return false;
  rmSync(driverFile(store), { force: true });
  return true;
}

/** A live driver other than this process, which a second driver must not run beside. */
export function otherDriver(store: StateStore): DriverLock | undefined {
  const lock = readDriver(store);
  return lock && !mine(lock) && driverLive(lock) ? lock : undefined;
}

/** One line naming the driver: `werk run (pid 123, only W-7) since 10:04, seen 10:20`. */
export function describeDriver(lock: DriverLock, ref: (n: number) => string, now = Date.now()): string {
  const who = lock.mode !== 'session' ? `werk run${lock.mode === 'watch' ? ' --watch' : ''} (pid ${lock.pid}${lock.only !== undefined ? `, only ${ref(lock.only)}` : ''})` : `a session driver${lock.only !== undefined ? ` (only ${ref(lock.only)})` : ''}`;
  const live = driverLive(lock, now) ? '' : lock.mode !== 'session' ? ', not running' : ', stale';
  return `${who} since ${clock(lock.started)}, seen ${clock(lock.seen)}${live}`;
}

function clock(iso: string): string {
  const d = new Date(iso);
  const day = new Date().toDateString() === d.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return day ? hm : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}
