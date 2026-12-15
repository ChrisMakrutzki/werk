import { execFile, spawn } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';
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
}

/** Runs a program with an argument array (no shell); resolves stdout, rejects with ExecError. */
export function run(file: string, args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd: opts.cwd, env: opts.env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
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
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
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
