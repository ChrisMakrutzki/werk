// The Claude token werk keeps for sandboxed agents: the environment's, else a user-only file `werk login` writes.

import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

/** The store file is unsafe to read or its folder unsafe to write. The message names the path, never the token. */
export class TokenStoreError extends Error {}

export interface ResolvedToken {
  token: string;
  source: 'env' | 'store';
  /** The store file, for source `store`. */
  path?: string;
}

/** `$XDG_CONFIG_HOME/werk/claude-token` when absolute, else `~/.config/werk/claude-token`; the same on every platform. */
export function tokenStorePath(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
  return join(base, 'werk', 'claude-token');
}

/** The opened store is safe to read: a regular file owned by `uid` with no bits outside 0600 (0400 passes too). */
export function safeStore(st: { isFile(): boolean; uid: number; mode: number }, uid: number): boolean {
  return st.isFile() && st.uid === uid && (st.mode & 0o177) === 0;
}

/** The store's token, or undefined when there is none. Opens without following a link and checks the descriptor it read. */
function readStore(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new TokenStoreError(unsafe(path));
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!safeStore(st, process.getuid!())) throw new TokenStoreError(unsafe(path));
    const token = readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
    if (!token) return undefined;
    if (/\s/.test(token)) throw new TokenStoreError(`${path} does not hold a single-line token; run werk login again`);
    return token;
  } finally {
    closeSync(fd);
  }
}

const unsafe = (path: string): string => `${path} must be a regular file owned by you with mode 0600; fix it with chmod 600 ${path} or run werk login again`;

/** The environment's token when set (it always wins), else the store's, else undefined. Throws TokenStoreError for an unsafe store. */
export function resolveToken(env: NodeJS.ProcessEnv, storePath: string): ResolvedToken | undefined {
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return { token: env.CLAUDE_CODE_OAUTH_TOKEN, source: 'env' };
  const token = readStore(storePath);
  return token ? { token, source: 'store', path: storePath } : undefined;
}

/** Saves the token: folder 0700 (a real directory of yours), a temp file created exclusively with mode 0600, renamed over the store. */
export function writeToken(path: string, token: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid!()) throw new TokenStoreError(`${dir} must be a real folder owned by you; refusing to save the token there`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  const tmp = join(dir, `.claude-token.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, `${token}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Deletes the store file (a link is removed, not followed); false when there was none. */
export function removeToken(path: string): boolean {
  try {
    lstatSync(path);
  } catch {
    return false;
  }
  rmSync(path, { force: true });
  return true;
}
