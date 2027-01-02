import { execFile, spawn } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export class ExecError extends Error {
  constructor(
    readonly cmd: string,
    readonly code: number | string | null,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(`${cmd} failed (${code}): ${stderr.trim() || stdout.trim()}`);
  }
}

export interface RunOptions {
  cwd?: string;
  input?: string;
  env?: NodeJS.ProcessEnv;
  /** Kills the program after this many ms. */
  timeout?: number;
}

/** Waits before the first and the second retry of a `gh` call. */
export const GH_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];

export interface RetryOptions {
  /** The wait before each retry; its length is the number of retries. */
  delaysMs: readonly number[];
  /** Whether running the call again is harmless. A call that creates something is not: it is retried only on an error that shows nothing was sent. */
  repeatable: boolean;
}

/**
 * Whether a failed `gh` call's stderr shows a transient network problem: `not-sent` when the request never reached GitHub,
 * `maybe-sent` when it may have, null otherwise.
 */
export function transientError(stderr: string): 'not-sent' | 'maybe-sent' | null {
  if (/dial tcp [^\n]*(?:i\/o timeout|connection refused)|no such host|TLS handshake timeout|network is unreachable/i.test(stderr)) return 'not-sent';
  if (
    /connection reset by peer|unexpected EOF|context deadline exceeded|Client\.Timeout exceeded|i\/o timeout|\bHTTP 5\d\d\b|non-200 OK status code: 5\d\d/i.test(stderr)
  ) {
    return 'maybe-sent';
  }
  return null;
}

/** `run`, retried as `opts.retry` says when the failure is a transient network error; the last attempt's ExecError is thrown. */
export async function runRetried(file: string, args: string[], opts: RunOptions & { retry: RetryOptions }): Promise<string> {
  const { retry, ...rest } = opts;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(file, args, rest);
    } catch (e) {
      const kind = e instanceof ExecError ? transientError(e.stderr) : null;
      const delay = retry.delaysMs[attempt];
      if (kind === null || delay === undefined || (kind === 'maybe-sent' && !retry.repeatable)) throw e;
      const first = (e as ExecError).stderr.trim().split('\n')[0];
      console.error(`werk: warning: ${file} ${args.slice(0, 2).join(' ')} failed (${first}), retrying in ${delay / 1000}s`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** Runs a program with an argument array (no shell); resolves stdout, rejects with ExecError. */
export function run(file: string, args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new ExecError(`${file} ${args.join(' ')}`, (err as NodeJS.ErrnoException).code ?? null, stdout, stderr));
      else resolve(stdout);
    });
    if (opts.input !== undefined) child.stdin!.end(opts.input);
  });
}

export async function runJson<T>(file: string, args: string[], opts: RunOptions = {}): Promise<T> {
  return JSON.parse(await run(file, args, opts)) as T;
}

/** The absolute path of a program on PATH, or null. */
export function which(name: string, path = process.env.PATH ?? ''): string | null {
  if (name.includes('/')) return null;
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * Opens a log file for appending without following a symlink at the path, and only if it is a regular file. A container
 * can replace a log in a folder it has mounted with a link to a host file; the host must not write through it.
 */
export function openAppendNoFollow(path: string): number {
  let fd: number;
  try {
    // O_NONBLOCK so that opening a FIFO with no reader fails at once (ENXIO) instead of blocking the host forever; a FIFO
    // with a reader opens and is refused below. It has no effect on a regular file, also as a child's stdio fd.
    fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(`${path} is not a regular file`);
    throw e;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  return fd;
}

/** Appends text to a log file, as `openAppendNoFollow` opens it. */
export function appendNoFollow(path: string, text: string): void {
  const fd = openAppendNoFollow(path);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * Opens a file for a whole-file overwrite without following a symlink: the entry at the path is removed (a link itself, never
 * its target), then the file is created exclusively. A directory at the path is an error. `'wx'` is `O_CREAT|O_EXCL`: it
 * never opens an existing entry, so neither a planted FIFO (EEXIST, no hang) nor a link is followed or opened.
 */
export function openOverwriteNoFollow(path: string): number {
  rmSync(path, { force: true });
  return openSync(path, 'wx');
}

/** Writes a whole file as `openOverwriteNoFollow` opens it, replacing a planted symlink with a regular file. */
export function writeFileNoFollow(path: string, content: string): void {
  const fd = openOverwriteNoFollow(path);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/** Reads a file a container can write, refusing anything that is not a regular file (checked on the open fd, so a swap cannot race it). */
export function readFileNoFollow(path: string): string {
  let fd: number;
  try {
    // O_NONBLOCK so that opening a FIFO does not wait for a writer.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(`${path} is not a regular file`);
    throw e;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** The first word of a shell command line, unquoted. */
export function firstWord(command: string): string {
  const m = /^\s*(?:'([^']*)'|"([^"]*)"|(\S+))/.exec(command);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
}

/** Runs a program with an argument array (no shell), its stdout and stderr both passed through to this process's stderr as they come; resolves the exit code (null when it could not start or was killed). */
export function runStreamed(file: string, args: string[], opts: RunOptions = {}): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 2, 2] });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code));
  });
}
