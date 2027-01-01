// The token store: path, resolution (env first), safe reads and writes, and `werk login` through the real CLI.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { removeToken, resolveToken, safeStore, TokenStoreError, tokenStorePath, writeToken } from '../src/token.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const SECRET = 'sk-ant-secret-value';

let dir: string;
let store: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'werk-token-'));
  store = tokenStorePath({ XDG_CONFIG_HOME: dir });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const plant = (content: string, mode = 0o600) => {
  mkdirSync(join(dir, 'werk'), { recursive: true, mode: 0o700 });
  writeFileSync(store, content, { mode });
  chmodSync(store, mode);
};

describe('tokenStorePath', () => {
  it('uses an absolute XDG_CONFIG_HOME, else ~/.config', () => {
    assert.equal(tokenStorePath({ XDG_CONFIG_HOME: '/x' }), '/x/werk/claude-token');
    assert.equal(tokenStorePath({}), join(homedir(), '.config', 'werk', 'claude-token'));
    assert.equal(tokenStorePath({ XDG_CONFIG_HOME: 'rel' }), join(homedir(), '.config', 'werk', 'claude-token'));
  });
});

describe('resolveToken', () => {
  it('lets the environment win over the store', () => {
    plant('stored\n');
    assert.deepEqual(resolveToken({ CLAUDE_CODE_OAUTH_TOKEN: 'envtok' }, store), { token: 'envtok', source: 'env' });
  });
  it('uses the store when the environment has none or an empty one', () => {
    plant('stored\n');
    assert.deepEqual(resolveToken({}, store), { token: 'stored', source: 'store', path: store });
    assert.deepEqual(resolveToken({ CLAUDE_CODE_OAUTH_TOKEN: '' }, store), { token: 'stored', source: 'store', path: store });
  });
  it('is undefined with neither, with a missing store and with an empty one', () => {
    assert.equal(resolveToken({}, store), undefined);
    plant('\n');
    assert.equal(resolveToken({}, store), undefined);
    plant('');
    assert.equal(resolveToken({}, store), undefined);
  });
  it('strips one CRLF', () => {
    plant('stored\r\n');
    assert.equal(resolveToken({}, store)?.token, 'stored');
  });
});

describe('safeStore', () => {
  const uid = 501;
  const file = (over: Partial<{ isFile(): boolean; uid: number; mode: number }> = {}) => ({ isFile: () => true, uid, mode: 0o100600, ...over });
  it('passes a regular file of the owner with mode 0600 or 0400', () => {
    assert.equal(safeStore(file(), uid), true);
    assert.equal(safeStore(file({ mode: 0o100400 }), uid), true);
  });
  it('fails another owner', () => {
    assert.equal(safeStore(file({ uid: uid + 1 }), uid), false);
    assert.equal(safeStore(file({ uid: 0 }), uid), false);
  });
  it('fails a group bit, an other bit and owner execute', () => {
    for (const mode of [0o100640, 0o100610, 0o100604, 0o100601, 0o100700]) assert.equal(safeStore(file({ mode }), uid), false, mode.toString(8));
  });
  it('fails what is not a regular file', () => {
    assert.equal(safeStore(file({ isFile: () => false, mode: 0o040600 }), uid), false);
  });
});

describe('the store', () => {
  it('round trips with file 0600 in a folder 0700, replaces, and leaves no temp file', () => {
    writeToken(store, 'one');
    writeToken(store, 'two');
    assert.equal(resolveToken({}, store)?.token, 'two');
    assert.equal(statSync(store).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'werk')).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(join(dir, 'werk')), ['claude-token']);
  });
  it('narrows a wider folder to 0700', () => {
    mkdirSync(join(dir, 'werk'));
    chmodSync(join(dir, 'werk'), 0o755);
    writeToken(store, 'one');
    assert.equal(statSync(join(dir, 'werk')).mode & 0o777, 0o700);
  });
  it('replaces a symlink planted at the target instead of following it', () => {
    const other = join(dir, 'other');
    writeFileSync(other, 'untouched');
    mkdirSync(join(dir, 'werk'), { recursive: true });
    symlinkSync(other, store);
    writeToken(store, 'one');
    assert.equal(readFileSync(other, 'utf8'), 'untouched');
    assert.equal(resolveToken({}, store)?.token, 'one');
  });
  it('refuses a folder that is a symlink', () => {
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'werk'));
    assert.throws(() => writeToken(store, 'one'), (e) => e instanceof TokenStoreError && e.message.includes(join(dir, 'werk')));
  });
});

describe('refusals', () => {
  const refuses = (re: RegExp) =>
    assert.throws(
      () => resolveToken({}, store),
      (e) => e instanceof TokenStoreError && e.message.includes(store) && !e.message.includes(SECRET) && re.test(e.message),
    );
  it('a symlink to a 0600 file', () => {
    mkdirSync(join(dir, 'werk'), { recursive: true });
    writeFileSync(join(dir, 'real'), SECRET, { mode: 0o600 });
    symlinkSync(join(dir, 'real'), store);
    refuses(/chmod 600/);
  });
  it('mode 0644 and mode 0700', () => {
    plant(SECRET, 0o644);
    refuses(/mode 0600/);
    chmodSync(store, 0o700);
    refuses(/mode 0600/);
  });
  it('a directory', () => {
    mkdirSync(store, { recursive: true });
    refuses(/regular file/);
  });
  it('a FIFO, without blocking', () => {
    mkdirSync(join(dir, 'werk'), { recursive: true });
    execFileSync('mkfifo', [store]);
    refuses(/regular file/);
  });
  it('two lines', () => {
    plant(`${SECRET}\nsecond\n`);
    refuses(/single-line token/);
  });
});

describe('removeToken', () => {
  it('deletes the file, and is quiet when there is none', () => {
    plant('x');
    assert.equal(removeToken(store), true);
    assert.equal(existsSync(store), false);
    assert.equal(removeToken(store), false);
  });
});

describe('werk login', () => {
  const login = (input: string, ...args: string[]) =>
    spawnSync('node', [CLI, 'login', ...args], { input, cwd: dir, encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: dir } });

  it('saves a token piped on stdin', () => {
    const r = login(`${SECRET}\n`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(store, 'utf8').trim(), SECRET);
    assert.equal(r.stdout.trim(), `saved the Claude token to ${store}`);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
    const j = JSON.parse(login(`${SECRET}\n`, '--json').stdout) as { path: string };
    assert.equal(j.path, store);
  });
  for (const [label, input] of [['empty', ''], ['whitespace', ' \n'], ['a space inside', `${SECRET} b\n`], ['two lines', `${SECRET}\nline2\n`]] as const) {
    it(`rejects ${label} input with exit 2 and writes nothing`, () => {
      const r = login(input);
      assert.equal(r.status, 2);
      assert.equal(existsSync(store), false);
      assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
    });
  }
  it('rejects an argument without echoing it', () => {
    const r = login('', SECRET);
    assert.equal(r.status, 2);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
    assert.equal(existsSync(store), false);
  });
  it('rejects control characters', () => {
    const r = login(`${SECRET}\x1b[A\n`);
    assert.equal(r.status, 2);
    assert.equal(existsSync(store), false);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
  });
  it('--remove deletes it, then reports there is none', () => {
    login(`${SECRET}\n`);
    const r = login('', '--remove');
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), `removed ${store}`);
    assert.equal(existsSync(store), false);
    const again = login('', '--remove');
    assert.equal(again.status, 0);
    assert.equal(again.stdout.trim(), `no token saved at ${store}`);
  });
});
