// .werk/state/driver.json: the driver working this project, so two never run at once. `werk run` holds it for its
// lifetime under its pid; a session driver (`/werk loop`) has no process of its own, so it claims it with
// `werk driver claim --session`, keeps it fresh through the werk commands it runs, and releases it at the end.

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pidAlive, type StateStore, withPidLock } from './state.js';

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
  /** `werk driver pause`: claim no ready issue until `werk driver resume`; jobs in flight go on. */
  paused?: true;
  /** `werk driver stop`: start nothing more, wait for what runs, exit. */
  stopping?: true;
}

/** A session lock nothing refreshed for this long belongs to a session that ended without releasing it. */
export const SESSION_STALE_MS = 2 * 60 * 60 * 1000;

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
 * Takes the lock for a driver. Every write of the lock (this claim, `updateDriver`, `releaseDriver`) holds `driver.json.lock`,
 * so two drivers that both find a stale lock cannot both take it. A live holder other than this process refuses it, unless
 * `force`; a stale one (or one that does not parse) is replaced, and returned as `replaced`.
 */
export async function claimDriver(store: StateStore, mode: DriverMode, opts: { only?: number; force?: boolean } = {}): Promise<Claim> {
  const file = driverFile(store);
  mkdirSync(store.dir, { recursive: true });
  return serialised(store, async () => {
    const now = new Date().toISOString();
    const lock: DriverLock = { mode, ...(mode !== 'session' ? { pid: process.pid } : {}), started: now, seen: now, ...(opts.only !== undefined ? { only: opts.only } : {}) };
    const held = existsSync(file) ? readDriver(store) : undefined;
    if (held && mine(held)) {
      // A watcher restarted in place takes its own lock back, in the mode it now runs in, still paused if it was.
      write(file, { ...lock, started: held.started, ...(held.paused ? { paused: true } : {}) });
      return { ok: true };
    }
    if (held && driverLive(held) && !opts.force) return { ok: false, holder: held };
    write(file, lock);
    return { ok: true, ...(held ? { replaced: held } : {}) };
  });
}

/** Runs `fn` holding `driver.json.lock`, the lock every writer of the driver lock takes. */
function serialised<T>(store: StateStore, fn: () => Promise<T>): Promise<T> {
  const file = driverFile(store);
  return withPidLock(`${file}.lock`, 5_000, `the driver lock is busy (${file}.lock); remove it if no werk process is running`, fn);
}

/** Writes the lock whole: a temp file renamed into place, so no reader sees it half-written. */
function write(file: string, lock: DriverLock): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(lock, null, 2) + '\n');
  renameSync(tmp, file);
}

/**
 * Rewrites the lock with `change` applied, serialised with every other update (the driver's own `seen`, a person's pause
 * or stop), so none is lost. `change` returning undefined leaves the lock alone. Returns the lock as written, or undefined.
 */
export async function updateDriver(store: StateStore, change: (lock: DriverLock) => DriverLock | undefined): Promise<DriverLock | undefined> {
  // No lock, nothing to change: most commands of a project without a driver stop here.
  if (!readDriver(store)) return undefined;
  return serialised(store, async () => {
    const lock = readDriver(store);
    const next = lock && change(lock);
    if (!next) return undefined;
    write(driverFile(store), next);
    return next;
  });
}

/** Marks the driver as seen now: this process's `werk run` lock (`run`), or a session lock (the commands a session driver runs). Returns the lock. */
export async function touchDriver(store: StateStore, who: 'run' | 'session'): Promise<DriverLock | undefined> {
  return updateDriver(store, (lock) => ((who === 'run' ? mine(lock) : lock.mode === 'session') ? { ...lock, seen: new Date().toISOString() } : undefined));
}

/** This process's own `werk run` lock as it is on disk: what a person asked of it (pause, stop). */
export function ownDriver(store: StateStore): DriverLock | undefined {
  const lock = readDriver(store);
  return lock && mine(lock) ? lock : undefined;
}

/** Removes the lock when it is this process's `werk run` lock (`run`), or, for `session`, a session lock. Returns whether it did. */
export async function releaseDriver(store: StateStore, who: 'run' | 'session'): Promise<boolean> {
  if (!readDriver(store)) return false;
  return serialised(store, async () => {
    const lock = readDriver(store);
    if (!lock || (who === 'run' ? !mine(lock) : lock.mode !== 'session')) return false;
    rmSync(driverFile(store), { force: true });
    return true;
  });
}

/** A live driver other than this process, which a second driver must not run beside. */
export function otherDriver(store: StateStore): DriverLock | undefined {
  const lock = readDriver(store);
  return lock && !mine(lock) && driverLive(lock) ? lock : undefined;
}

/** One line naming the driver: `werk run (pid 123, only W-7) since 10:04, seen 10:20`. */
export function describeDriver(lock: DriverLock, ref: (n: number) => string, now = Date.now()): string {
  const who = lock.mode !== 'session' ? `werk run${lock.mode === 'watch' ? ' --watch' : ''} (pid ${lock.pid}${lock.only !== undefined ? `, only ${ref(lock.only)}` : ''})` : `a session driver${lock.only !== undefined ? ` (only ${ref(lock.only)})` : ''}`;
  const live = driverLive(lock, now) ? `${lock.paused ? ', paused' : ''}${lock.stopping ? ', stopping' : ''}` : lock.mode !== 'session' ? ', not running' : ', stale';
  return `${who} since ${clock(lock.started)}, seen ${clock(lock.seen)}${live}`;
}

function clock(iso: string): string {
  const d = new Date(iso);
  const day = new Date().toDateString() === d.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return day ? hm : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}

/** A detached child: `exited()` says how it ended (its exit code or signal), or is undefined while it runs. */
export interface Detached {
  pid: number;
  exited(): string | undefined;
}

/**
 * Starts `argv` detached in `cwd`, its stdout and stderr appended to `log`. Resolves once the child has spawned, rejects with the
 * error it emitted instead. An `'error'` listener stays on for its whole life, so a late one is never unhandled; the child is
 * `unref()`ed, so the listeners do not keep the caller's event loop alive.
 */
export function startDetached(argv: string[], opts: { cwd: string; log: string }): Promise<Detached> {
  const fd = openSync(opts.log, 'a');
  return new Promise((resolve, reject) => {
    let ended: string | undefined;
    let spawned = false;
    try {
      const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ['ignore', fd, fd], cwd: opts.cwd });
      child.on('error', (err) => {
        if (!spawned) reject(err);
      });
      child.on('spawn', () => {
        spawned = true;
        resolve({ pid: child.pid!, exited: () => ended });
      });
      child.on('exit', (code, signal) => {
        ended = String(code ?? signal);
      });
      child.unref();
    } catch (err) {
      reject(err);
    } finally {
      closeSync(fd);
    }
  });
}
