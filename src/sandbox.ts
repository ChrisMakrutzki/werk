import { spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Config, repoSlug, type Sandbox, sandboxImage } from './config.js';
import { ExecError, openAppendNoFollow, run, runStreamed, which } from './exec.js';
import { gitEnv, type GitIdentity, hostGitIdentity } from './git.js';
import { type Proxy, startProxy } from './proxy.js';
import { pidAlive, withPidLock } from './state.js';
import { type Subject, subjectLabel, subjectPath, subjectSlug } from './subject.js';
import { resolveToken, TokenStoreError, tokenStorePath } from './token.js';

/** werk's base image: the `sandbox/` folder at the package root (see SHIPPED_PROMPTS in prompts.ts). */
export const SHIPPED_SANDBOX = fileURLToPath(new URL('../../sandbox/', import.meta.url));

export const BASE_IMAGE = 'werk-base';

export interface BuildStep {
  image: string;
  /** The sandbox this builds; absent for the base. */
  sandbox?: string;
  /** Arguments to `container`. */
  argv: string[];
}

/** `usage`: a wrong request (exit 2); `failed`: a project that cannot be built yet (exit 1). */
export type SandboxPlan = { steps: BuildStep[]; stop: string[] } | { error: string; kind: 'usage' | 'failed' };

/** The hint for a sandbox whose Containerfile is missing; shared with `werk doctor`. */
export const containerfileMissing = (path: string) => `Containerfile ${path} is missing; /werk-setup writes a starter (skills/werk-setup/Containerfile.example)`;

/**
 * The `container` calls `werk sandbox build [name]` makes, in order: the base once, each selected sandbox, then the builder stop.
 * The build context of a sandbox is its Containerfile's own folder, not the repo root.
 */
export function planSandboxBuild(config: Config, root: string, shippedDir: string, uid: number, gid: number, name?: string): SandboxPlan {
  // Root is refused first, whatever the config says: the base Containerfile's `userdel` of an existing UID would remove root, and GID 0 would put `agent` in root's group.
  if (uid === 0 || gid === 0) return { error: `werk sandbox build refuses to run as root (${uid === 0 ? 'uid' : 'gid'} 0); run it as your own user`, kind: 'usage' };
  const names = Object.keys(config.sandboxes);
  if (!names.length) return { error: 'no [sandboxes] in the config', kind: 'usage' };
  if (name !== undefined && !names.includes(name)) return { error: `no sandbox named "${name}"; configured: ${names.join(', ')}`, kind: 'usage' };
  const selected = name === undefined ? names : [name];
  const ids = ['--build-arg', `UID=${uid}`, '--build-arg', `GID=${gid}`];
  const steps: BuildStep[] = [{ image: BASE_IMAGE, argv: ['build', ...ids, '-t', BASE_IMAGE, '-f', join(shippedDir, 'Containerfile'), shippedDir] }];
  // The project steps need the base step first, in this invocation: Apple `container build` (checked with 1.7.1) resolves
  // `FROM werk-base` to the image the base step just tagged locally (BuildKit logs `oci-layout://docker.io/library/werk-base@sha256:<the base's digest>`)
  // and does not pull it from a registry.
  for (const n of selected) {
    const sandbox = config.sandboxes[n]!;
    const file = resolve(root, sandbox.containerfile);
    if (!existsSync(file)) return { error: `sandbox ${n}: ${containerfileMissing(file)}`, kind: 'failed' };
    const image = sandboxImage(n, sandbox, root);
    steps.push({ image, sandbox: n, argv: ['build', ...ids, '-t', image, '-f', file, dirname(file)] });
  }
  return { steps, stop: ['builder', 'stop'] };
}

export interface BuildResult {
  built: { sandbox: string; image: string }[];
}

/**
 * Runs the plan with build output passed through; stops at the first failing build and always stops the builder after
 * (a failing stop only warns). Throws when `container` is missing or a build fails.
 */
export async function runSandboxBuild(plan: { steps: BuildStep[]; stop: string[] }, env: NodeJS.ProcessEnv = process.env): Promise<BuildResult> {
  const container = which('container', env.PATH);
  if (!container) throw new Error('container is not on PATH; werk sandbox build needs Apple container 1.7.1 or newer');
  const built: BuildResult['built'] = [];
  let failed: string | undefined;
  try {
    for (const step of plan.steps) {
      const code = await runStreamed(container, step.argv, { env });
      if (code !== 0) {
        failed = `${step.image} (${code === null ? 'could not run container' : `container exited ${code}`})`;
        break;
      }
      if (step.sandbox !== undefined) built.push({ sandbox: step.sandbox, image: step.image });
    }
  } finally {
    const code = await runStreamed(container, plan.stop, { env });
    if (code !== 0) console.error('werk: warning: container builder stop failed; the BuildKit VM may still be running (stop it with: container builder stop)');
  }
  if (failed !== undefined) throw new Error(`building image ${failed} failed`);
  return { built };
}

// ── running jobs in containers ─────────────────────────────────────────────

/** Why a sandboxed action cannot start; `werk run` prints it as `#<n> <stage>: sandbox <name>: <reason>`. */
export class SandboxRefusal extends Error {}

/** The job's network exists but is not werk's: the refusal is kept, the network is left alone. */
export class ForeignNetwork extends SandboxRefusal {}

export const containerName = (root: string, subject: Subject): string => `werk-${repoSlug(root)}-${subjectSlug(subject)}`;
export const volumeName = (root: string, subject: Subject): string => `${containerName(root, subject)}-node_modules`;
/** The job's own network: the same name as its container. */
export const networkName = (root: string, subject: Subject): string => containerName(root, subject);
export const oneShotName = (root: string, subject: Subject, stage: string): string => `${containerName(root, subject)}-${stage}`;

/** Hosts every sandbox may reach over HTTPS: Claude Code's API and telemetry, and the npm registry. A sandbox's `allow` adds to them. */
export const DEFAULT_ALLOW = ['api.anthropic.com', 'statsig.anthropic.com', 'sentry.io', 'registry.npmjs.org'];

/** The hosts a sandbox's proxy lets through. */
export const effectiveAllow = (sandbox: Pick<Sandbox, 'allow'>): string[] => [...new Set([...DEFAULT_ALLOW, ...sandbox.allow])];

/** The job's own Claude config dir, on the host; mounted at the same path. */
export const claudeConfigDir = (root: string, subject: Subject): string => join(resolve(root), '.werk', 'state', subjectPath(subject), 'claude');

/** The job's folder the container may write: base checkouts and mutation files for repro and mutation runs; mounted at the same path. */
export const verifyDir = (root: string, subject: Subject): string => join(resolve(root), '.werk', 'state', subjectPath(subject), 'verify');

/** The per-user cache folder: `$XDG_CACHE_HOME` when absolute, else `~/Library/Caches` on darwin, else `~/.cache`. */
function cacheDir(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CACHE_HOME;
  if (xdg && isAbsolute(xdg)) return xdg;
  return process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches') : join(homedir(), '.cache');
}

/** The env file of a one-shot's stage, or of the job container for the werk process `pid` (each process writes its own); outside the main checkout, which every one-shot mounts. */
export const envFilePath = (root: string, subject: Subject, stage?: string, env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): string =>
  join(cacheDir(env), 'werk', repoSlug(root), subjectPath(subject), stage ? `container.${stage}.env` : `container.${pid}.env`);

/** Marks the job container as possibly holding a swapped mount (its removal failed after a mount race); next to the env file, outside the main checkout that one-shots mount. */
export const unsafeMarkerPath = (root: string, subject: Subject, env: NodeJS.ProcessEnv = process.env): string => join(dirname(envFilePath(root, subject, undefined, env)), 'container.unsafe');

const markerExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
};

/** Creates `path` as a plain directory when missing, then refuses unless it is a real directory (no link followed) owned by the user. */
export function ensureOwnDir(path: string): Stats {
  try {
    mkdirSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid!()) throw new SandboxRefusal(`${path} is not a directory owned by you; refusing to mount it`);
  return st;
}

/** Refuses when `path` is no longer the directory `before` described (swapped for a link, a file or another directory). */
function assertUnchanged(path: string, before: Stats): void {
  let now: Stats | undefined;
  try {
    now = lstatSync(path);
  } catch {
    now = undefined;
  }
  if (!now || !now.isDirectory() || now.dev !== before.dev || now.ino !== before.ino) throw new SandboxRefusal(`${path} changed while the container started; refusing it`);
}

/**
 * The env file's content: exactly the keys a sandboxed agent gets, and nothing else from the host. `host` is werk's
 * environment, read only for the token and the names the sandbox lists. `proxyUrl` is the host proxy the container's traffic goes through.
 * `withToken` false leaves the token out (and does not require it): a container that only runs repo commands has no use for it.
 */
export function envFileContent(sandbox: Pick<Sandbox, 'env'>, host: NodeJS.ProcessEnv, git: Partial<GitIdentity>, configDir: string, proxyUrl: string, withToken = true): string {
  let token: string | undefined;
  if (withToken) {
    try {
      token = resolveToken(host, tokenStorePath(host))?.token;
    } catch (e) {
      if (e instanceof TokenStoreError) throw new SandboxRefusal(e.message);
      throw e;
    }
    if (!token) throw new SandboxRefusal('no Claude token: set CLAUDE_CODE_OAUTH_TOKEN or run werk login (create one with: claude setup-token)');
  }
  if (!git.name) throw new SandboxRefusal('git user.name is not set; a commit in the container would fail');
  if (!git.email) throw new SandboxRefusal('git user.email is not set; a commit in the container would fail');
  const pairs: [string, string][] = [
    ...(withToken ? [['CLAUDE_CODE_OAUTH_TOKEN', token!] as [string, string]] : []),
    ['GIT_AUTHOR_NAME', git.name],
    ['GIT_AUTHOR_EMAIL', git.email],
    ['GIT_COMMITTER_NAME', git.name],
    ['GIT_COMMITTER_EMAIL', git.email],
    ['CLAUDE_CONFIG_DIR', configDir],
    ...['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].map((k): [string, string] => [k, proxyUrl]),
    ['NO_PROXY', 'localhost,127.0.0.1,::1'],
    ['no_proxy', 'localhost,127.0.0.1,::1'],
  ];
  const have = new Set(pairs.map(([k]) => k));
  for (const k of sandbox.env) {
    const v = host[k];
    if (v === undefined || have.has(k)) continue;
    have.add(k);
    pairs.push([k, v]);
  }
  for (const [k, v] of pairs) if (/[\r\n]/.test(v)) throw new SandboxRefusal(`the value of ${k} contains a newline, which an env file cannot hold`);
  return pairs.map(([k, v]) => `${k}=${v}\n`).join('');
}

/** Writes an env file created with mode 0600 (never widened and narrowed after), replacing any earlier one, in a 0700 folder owned by the user. */
export function writeEnvFile(file: string, content: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid!()) throw new SandboxRefusal(`${dir} is not a directory owned by you; refusing to write the env file there`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  rmSync(file, { force: true });
  writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
}

export interface Mount {
  path: string;
  readonly?: boolean;
}

/** `--mount` for a bind at the same path inside; a comma would split the mount spec. */
function bind(m: Mount): string[] {
  if (m.path.includes(',')) throw new SandboxRefusal(`mount path ${m.path} contains a comma`);
  return ['--mount', `type=bind,source=${m.path},target=${m.path}${m.readonly ? ',readonly' : ''}`];
}

const limits = (sandbox: Pick<Sandbox, 'cpus' | 'memory'>): string[] => [...(sandbox.cpus !== undefined ? ['--cpus', String(sandbox.cpus)] : []), ...(sandbox.memory !== undefined ? ['--memory', sandbox.memory] : [])];
const configMounts = (sandbox: Pick<Sandbox, 'mounts'>): Mount[] => sandbox.mounts.map((m) => ({ path: m.path, readonly: m.readonly }));

export interface JobContainer {
  name: string;
  volume: string;
  image: string;
  sandbox: Pick<Sandbox, 'cpus' | 'memory' | 'mounts'>;
  /** The job's internal network. */
  network: string;
  worktree: string;
  /** The git common dir of the worktree; absent when it is not a git worktree. */
  commonDir?: string;
  configDir: string;
  verifyDir: string;
}

const networkArgs = (network: string): string[] => ['--network', network, '--no-dns'];

/** `container run -d` for a job's long-lived container: everything mounted at its host path. No env file: it only sleeps, and every `exec` brings its own. */
export function jobRunArgs(c: JobContainer): string[] {
  const mounts: Mount[] = [{ path: c.worktree }];
  if (c.commonDir !== undefined) mounts.push({ path: c.commonDir }, { path: join(c.commonDir, 'hooks'), readonly: true }, { path: join(c.commonDir, 'info'), readonly: true });
  mounts.push({ path: c.configDir }, { path: c.verifyDir }, ...configMounts(c.sandbox));
  return ['run', '-d', '--name', c.name, ...networkArgs(c.network), ...limits(c.sandbox), ...mounts.flatMap(bind), '-v', `${c.volume}:${join(c.worktree, 'node_modules')}`, c.image, 'sleep', 'infinity'];
}

/** `container exec` of a shell command in the job container. */
export const execArgs = (name: string, envFile: string, cwd: string, command: string): string[] => ['exec', '--env-file', envFile, '-w', cwd, name, 'sh', '-c', command];

/**
 * `container exec` of a repo command werk itself runs (gate, repro, mutation, check): the job's env file (proxy, git identity,
 * the sandbox's `env` names), then the token blanked and the WERK_* variables; a later `-e` wins over the file. `timeout`
 * stops the command's process group inside the container, which killing the exec client does not.
 */
export const commandExecArgs = (name: string, envFile: string, cwd: string, env: Record<string, string>, timeoutSecs: number, command: string): string[] => [
  'exec',
  '--env-file',
  envFile,
  '-e',
  'CLAUDE_CODE_OAUTH_TOKEN=',
  ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
  '-w',
  cwd,
  name,
  'timeout',
  '-k',
  '10',
  String(timeoutSecs),
  'sh',
  '-c',
  command,
];

export interface OneShot {
  name: string;
  image: string;
  network: string;
  sandbox: Pick<Sandbox, 'cpus' | 'memory' | 'mounts'>;
  root: string;
  /** `<root>/.werk/state/<n>/`. */
  stateDir: string;
}

/** `container run -d --rm` for intake and spec: the main checkout read-only, the job's state folder read-write; the command runs in an `exec`. */
export function oneShotArgs(c: OneShot): string[] {
  const mounts: Mount[] = [{ path: c.root, readonly: true }, { path: c.stateDir }, ...configMounts(c.sandbox)];
  return ['run', '-d', '--rm', '--name', c.name, ...networkArgs(c.network), '-w', c.root, ...limits(c.sandbox), ...mounts.flatMap(bind), c.image, 'sleep', 'infinity'];
}

/** Where `container` is; refuses when it is not installed. */
export function containerBin(env: NodeJS.ProcessEnv = process.env): string {
  const bin = which('container', env.PATH);
  if (!bin) throw new SandboxRefusal('container is not on PATH; install Apple container 1.7.1 or newer');
  return bin;
}

const firstLine = (e: unknown): string => (e instanceof ExecError ? e.stderr.trim() || e.stdout.trim() || e.message : (e as Error).message).split('\n')[0]!;

/** The env file content for a sandbox of the project, written to `file`. */
export async function prepareEnvFile(root: string, subject: Subject, sandbox: Sandbox, file: string, proxyUrl: string, host: NodeJS.ProcessEnv = process.env, withToken = true): Promise<void> {
  const configDir = claudeConfigDir(root, subject);
  const content = envFileContent(sandbox, host, await hostGitIdentity(root), configDir, proxyUrl, withToken);
  ensureOwnDir(configDir);
  writeEnvFile(file, content);
}

/** Refuses, before any network, volume or container exists, what the env file would refuse. */
async function checkEnvFile(root: string, subject: Subject, sandbox: Sandbox, host: NodeJS.ProcessEnv, withToken = true): Promise<void> {
  envFileContent(sandbox, host, await hostGitIdentity(root), claudeConfigDir(root, subject), 'http://0.0.0.0:0', withToken);
}

// ── the network ────────────────────────────────────────────────────────────

export interface JobNetwork {
  gateway: string;
  subnet: string;
}

const IPV4 = /^(\d{1,3})(\.\d{1,3}){3}$/;

/** The job's internal network, created when it is missing, with the gateway and subnet `container network inspect` reports. Throws SandboxRefusal. */
export async function ensureJobNetwork(bin: string, name: string, env: NodeJS.ProcessEnv = process.env): Promise<JobNetwork> {
  const refuse = (why: string): never => {
    throw new SandboxRefusal(`could not create network ${name}: ${why}`);
  };
  const inspect = async (): Promise<string> => run(bin, ['network', 'inspect', name], { env });
  let out: string;
  try {
    out = await inspect();
  } catch {
    try {
      await run(bin, ['network', 'create', '--internal', name], { env });
      out = await inspect();
    } catch (e) {
      return refuse(firstLine(e));
    }
  }
  let entry: { status?: { ipv4Gateway?: unknown; ipv4Subnet?: unknown }; config?: { mode?: unknown }; configuration?: { mode?: unknown }; mode?: unknown } | undefined;
  try {
    const parsed = JSON.parse(out) as unknown;
    entry = (Array.isArray(parsed) ? parsed[0] : parsed) as typeof entry;
  } catch {
    return refuse('network inspect did not print JSON');
  }
  const status = entry?.status;
  const mode = entry?.config?.mode ?? entry?.configuration?.mode ?? entry?.mode;
  if (mode !== undefined && String(mode).toLowerCase() !== 'hostonly') throw new ForeignNetwork(`could not create network ${name}: it exists but is not an internal (hostOnly) network (mode ${String(mode)}); delete it with: container network delete ${name}`);
  const gateway = status?.ipv4Gateway;
  const subnet = status?.ipv4Subnet;
  if (typeof gateway !== 'string' || !IPV4.test(gateway)) return refuse('network inspect has no ipv4Gateway');
  if (typeof subnet !== 'string' || !/^(\d{1,3})(\.\d{1,3}){3}\/\d{1,2}$/.test(subnet)) return refuse('network inspect has no ipv4Subnet');
  return { gateway, subnet };
}

// ── the start probe ────────────────────────────────────────────────────────

/** Run by `node -e` in the container, without proxy variables: a raw TCP connect to each target (the last is the host canary). */
export const PROBE_SCRIPT = `const net = require('net');
const targets = process.argv.slice(1);
const tryConnect = (target) => new Promise((resolve) => {
  const i = target.lastIndexOf(':');
  const s = net.connect({ host: target.slice(0, i).replace(/^\\[|\\]$/g, ''), port: Number(target.slice(i + 1)) });
  const done = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(3000, () => done('blocked'));
  s.on('connect', () => done('open'));
  s.on('error', () => done('blocked'));
});
(async () => {
  const results = await Promise.all(targets.map(tryConnect));
  const host = results.pop();
  const open = results.indexOf('open');
  console.log(JSON.stringify({ internet: open >= 0 ? 'open' : 'blocked', ...(open >= 0 ? { via: targets[open] } : {}), host }));
})();`;

/** The raw internet addresses the probe tries; a connect to either means the network is not isolated. */
export const PROBE_TARGETS = ['1.1.1.1:443', '[2606:4700:4700::1111]:443'];

export type ProbeVerdict = { ok: true; hostOpen: boolean } | { ok: false; reason: string };

/** What the probe's output means: carry on (with whether host ports answered), or abort with the reason. */
export function parseProbe(stdout: string): ProbeVerdict {
  let j: { internet?: unknown; host?: unknown; via?: unknown };
  try {
    j = JSON.parse(stdout.trim().split('\n').pop() ?? '') as typeof j;
  } catch {
    return { ok: false, reason: `network probe failed: unexpected output "${stdout.trim().split('\n')[0]?.slice(0, 80) ?? ''}"` };
  }
  const kind = (v: unknown): boolean => v === 'open' || v === 'blocked';
  if (typeof j !== 'object' || j === null || !kind(j.internet) || !kind(j.host)) return { ok: false, reason: `network probe failed: unexpected output "${stdout.trim().split('\n')[0]?.slice(0, 80) ?? ''}"` };
  if (j.internet === 'open') {
    const via = typeof j.via === 'string' && PROBE_TARGETS.includes(j.via) ? j.via : PROBE_TARGETS[0];
    return { ok: false, reason: `network probe connected to ${via} directly; the network is not isolated (apple/container#2062)` };
  }
  return { ok: true, hostOpen: j.host === 'open' };
}

const PROBE_TIMEOUT_MS = 10_000;

/** Runs the probe in a container and gives its stdout; throws SandboxRefusal when it fails, hangs or cannot start. */
function runProbe(bin: string, name: string, canary: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['exec', name, 'node', '-e', PROBE_SCRIPT, ...PROBE_TARGETS, canary], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d));
    child.stderr.on('data', (d: Buffer) => (err += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new SandboxRefusal('network probe failed: timed out after 10 s'));
    }, PROBE_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new SandboxRefusal(`network probe failed: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new SandboxRefusal(`network probe failed: ${(err.trim() || out.trim() || `exit ${code}`).split('\n')[0]}`));
    });
  });
}

/** A TCP listener on every interface for the length of `fn`, which gets its port: the probe's canary for host ports. */
async function withCanary<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const server = createServer((c) => c.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', resolve);
  });
  try {
    return await fn((server.address() as { port: number }).port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

// ── the host proxy ─────────────────────────────────────────────────────────

/** The proxies this process runs, by the name of the container each serves. */
const proxies = new Map<string, { proxy: Proxy; envFile: string }>();

/** Closes the proxy of a container, if this process runs one, and removes the env file this process wrote for it. */
export async function closeProxy(name: string): Promise<void> {
  const p = proxies.get(name);
  proxies.delete(name);
  await p?.proxy.close();
  if (p) {
    try {
      rmSync(p.envFile, { force: true });
    } catch {
      // the file holds no live proxy any more
    }
  }
}

/** Closes every proxy this process runs. */
export async function closeAllProxies(): Promise<void> {
  await Promise.all([...proxies.keys()].map(closeProxy));
}

export const proxyLogPath = (root: string, subject: Subject): string => join(resolve(root), '.werk', 'state', subjectPath(subject), 'proxy.log');

interface Secured {
  /** Whether a host port answered the probe. */
  hostOpen: boolean;
}

/**
 * The part of a start both kinds of container share, once the container runs: the proxy on the gateway, the probe, then the
 * env file. Throws SandboxRefusal; the caller removes what it made, which closes the proxy.
 */
async function secure(o: { bin: string; name: string; root: string; subject: Subject; sandbox: Sandbox; net: JobNetwork; envFile: string; withToken?: boolean }, env: NodeJS.ProcessEnv): Promise<Secured> {
  mkdirSync(dirname(proxyLogPath(o.root, o.subject)), { recursive: true });
  let proxy: Proxy;
  try {
    proxy = await startProxy({ host: o.net.gateway, subnet: o.net.subnet, allow: effectiveAllow(o.sandbox), log: proxyLogPath(o.root, o.subject) });
  } catch (e) {
    throw new SandboxRefusal(`could not start the network proxy on ${o.net.gateway}: ${(e as Error).message}`);
  }
  await closeProxy(o.name);
  proxies.set(o.name, { proxy, envFile: o.envFile });
  const stdout = await withCanary((port) => runProbe(o.bin, o.name, `${o.net.gateway}:${port}`, env));
  const verdict = parseProbe(stdout);
  if (!verdict.ok) throw new SandboxRefusal(verdict.reason);
  await prepareEnvFile(o.root, o.subject, o.sandbox, o.envFile, `http://${o.net.gateway}:${proxy.port}`, env, o.withToken);
  return { hostOpen: verdict.hostOpen };
}

/** A host process with TCP listeners on all interfaces. */
export type Listener = { command: string; pid: number; ports: number[] };

// lsof prints the IPv6 wildcard as `*`, never as a bare `::`
const ALL_INTERFACES = new Set(['*', '0.0.0.0', '[::]']);

/** Parses `lsof -F pcn` output into the processes listening on all interfaces, by pid, leaving out `selfPid`. */
export function parseListeners(out: string, selfPid: number): Listener[] {
  const procs = new Map<number, { command: string; ports: Set<number> }>();
  let cur: { command: string; ports: Set<number> } | null = null;
  let pid = 0;
  for (const line of out.split('\n')) {
    const rest = line.slice(1);
    if (line.startsWith('p')) {
      pid = Number(rest);
      cur = null;
      if (!Number.isInteger(pid) || pid === selfPid) pid = -1;
      else {
        cur = procs.get(pid) ?? { command: '', ports: new Set() };
        procs.set(pid, cur);
      }
    } else if (line.startsWith('c') && cur) {
      cur.command = rest;
    } else if (line.startsWith('n') && cur) {
      const i = rest.lastIndexOf(':');
      if (i < 0 || !ALL_INTERFACES.has(rest.slice(0, i))) continue;
      const port = Number(rest.slice(i + 1));
      if (Number.isInteger(port)) cur.ports.add(port);
    }
  }
  return [...procs]
    .filter(([, p]) => p.ports.size)
    .sort(([a], [b]) => a - b)
    .map(([id, p]) => ({ command: p.command, pid: id, ports: [...p.ports].sort((a, b) => a - b) }));
}

/** The host processes listening on all interfaces, which a sandbox can reach, or why they could not be listed. */
export async function hostListeners(env: NodeJS.ProcessEnv): Promise<{ ok: true; listeners: Listener[] } | { ok: false; reason: string }> {
  const lsof = which('lsof', env.PATH);
  if (!lsof) return { ok: false, reason: 'lsof is not on PATH' };
  try {
    return { ok: true, listeners: parseListeners(await run(lsof, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], { env }), process.pid) };
  } catch (e) {
    if (e instanceof ExecError) {
      if (e.code === 1 && !e.stdout && !e.stderr) return { ok: true, listeners: [] };
      return { ok: false, reason: e.stderr.split('\n')[0]!.trim() || `exit ${e.code}` };
    }
    return { ok: false, reason: (e as Error).message };
  }
}

/** The host-ports message without a prefix; it names the listeners when there are any. `hostPortsWarning` and the stderr line in `werk run` both build on it. */
export const hostPortsText = (listeners: Listener[] = []): string =>
  listeners.length
    ? `host ports are reachable from the sandbox; listening on all interfaces: ${listeners.flatMap((l) => l.ports.map((p) => `${l.command}:${p}`)).join(', ')}; bind them to 127.0.0.1, see docs/reference.md "Network"`
    : 'host ports are reachable from the sandbox (services listening on 0.0.0.0); see docs/reference.md "Network"';

/** The line appended to the action's log when host ports answered the probe: `hostPortsText` behind `werk: warning: <label>: `. */
export const hostPortsWarning = (subject: Subject, listeners: Listener[] = []): string =>
  `werk: warning: ${subjectLabel(subject, { kind: 'github-project' })}: ${hostPortsText(listeners)}`;

export type State = 'running' | 'stopped' | 'none';

/** Whether a container exists and runs, by `container inspect`. */
export async function containerState(bin: string, name: string, env: NodeJS.ProcessEnv): Promise<State> {
  let out: string;
  try {
    out = await run(bin, ['inspect', name], { env });
  } catch {
    return 'none';
  }
  try {
    const list = JSON.parse(out) as { status?: string }[] | { status?: string };
    const first = Array.isArray(list) ? list[0] : list;
    if (!first) return 'none';
    return first.status === 'running' ? 'running' : 'stopped';
  } catch {
    return 'stopped';
  }
}

const missing = (e: unknown): boolean => e instanceof ExecError && /not ?found|no such|does not exist|doesn't exist/i.test(`${e.stderr}${e.stdout}`);

/** Removes a container (a missing one is fine); the warning on failure, else null. */
export async function deleteContainer(bin: string, name: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  try {
    await run(bin, ['delete', '--force', name], { env });
    return null;
  } catch (e) {
    return missing(e) ? null : `could not remove container ${name}: ${firstLine(e)}`;
  }
}

async function deleteNetwork(bin: string, name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    await run(bin, ['network', 'delete', name], { env });
    return null;
  } catch (e) {
    return missing(e) ? null : `could not remove network ${name}: ${firstLine(e)}`;
  }
}

async function deleteVolume(bin: string, name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    await run(bin, ['volume', 'delete', name], { env });
    return null;
  } catch (e) {
    return missing(e) ? null : `could not remove volume ${name}: ${firstLine(e)}`;
  }
}

/** A job's per-process env files (`container.<pid>.env`) in `folder`, with their pids; none when the folder is missing or unreadable. */
function jobEnvFiles(folder: string): { file: string; pid: number }[] {
  let files: string[];
  try {
    files = readdirSync(folder);
  } catch {
    return [];
  }
  const out: { file: string; pid: number }[] = [];
  for (const f of files) {
    const m = /^container\.(\d+)\.env$/.exec(f);
    if (m) out.push({ file: join(folder, f), pid: Number(m[1]) });
  }
  return out;
}

/** Removes a job's container, its volume, its network and its env files (every werk process's `container.<pid>.env`, and the legacy `container.env`), and closes its proxy; warnings for what failed, never a throw. */
export async function removeJobSandbox(root: string, subject: Subject, env: NodeJS.ProcessEnv = process.env, keepNetwork = false): Promise<string[]> {
  const name = containerName(root, subject);
  const warnings: string[] = [];
  await closeProxy(name);
  const bin = which('container', env.PATH);
  if (!bin) warnings.push(`container is not on PATH; could not remove container ${name}`);
  else {
    const gone = await deleteContainer(bin, name, env);
    if (gone === null) {
      try {
        rmSync(unsafeMarkerPath(root, subject, env), { force: true });
      } catch (e) {
        warnings.push(`could not remove ${unsafeMarkerPath(root, subject, env)}: ${(e as Error).message}`);
      }
    }
    for (const w of [gone, await deleteVolume(bin, volumeName(root, subject), env), ...(keepNetwork ? [] : [await deleteNetwork(bin, networkName(root, subject), env)])]) if (w) warnings.push(w);
  }
  const file = envFilePath(root, subject, undefined, env);
  const folder = dirname(file);
  for (const f of [...jobEnvFiles(folder).map((e) => e.file), join(folder, 'container.env'), join(resolve(root), '.werk', 'state', subjectPath(subject), 'container.env')]) {
    try {
      rmSync(f, { force: true });
    } catch (e) {
      warnings.push(`could not remove ${f}: ${(e as Error).message}`);
    }
  }
  try {
    rmdirSync(dirname(file));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') warnings.push(`could not remove ${dirname(file)}: ${(e as Error).message}`);
  }
  return warnings;
}

/** Runs a program with its output appended to a log file; resolves its exit code (null when it could not start). */
function runLogged(file: string, args: string[], log: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve) => {
    let fd: number;
    try {
      fd = openAppendNoFollow(log);
    } catch {
      resolve(null);
      return;
    }
    const child = spawn(file, args, { env, stdio: ['ignore', fd, fd] });
    closeSync(fd);
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code));
  });
}

export interface JobStart {
  root: string;
  config: Config;
  sandboxName: string;
  subject: Subject;
  worktree: string;
  /** The action's `.run.log`, where `setup` writes its output. */
  log: string;
  /** False for a container that only runs repo commands (no agent runs in it): it gets no `CLAUDE_CODE_OAUTH_TOKEN`. Default true. */
  token?: boolean;
  /** Awaited right after the start lock is taken: non-null means the job moved on, and nothing is started (`MovedOn`). */
  proceed?: () => Promise<{ issue: number; stage: string } | null>;
}

/** A start withdrawn because the job moved on while it waited for the start lock: not a sandbox refusal. */
export class MovedOn extends Error {
  constructor(readonly at: { issue: number; stage: string }) {
    super(`#${at.issue} moved on (${at.stage})`);
  }
}

/**
 * Makes the job container ready: reuses a running one, else (re)creates it and runs `setup` once. Either way the container
 * gets a proxy of this run, a probe and this process's own env file (`container.<pid>.env`) before anything runs in it. Throws SandboxRefusal; a failed
 * start leaves no container, volume, network or env file behind. Resolves whether host ports answered the probe. Starts of one
 * job by several werk processes take turns (a lock under `.werk/state`).
 */
export async function startJobContainer(o: JobStart, env: NodeJS.ProcessEnv = process.env): Promise<{ hostOpen: boolean }> {
  // Werk processes of one job (`werk agent` for each reviewer, `werk check`) may start it at once: one at a time, so the
  // first makes the container and the rest find it running, and none removes what another just started.
  const lock = startLockPath(o.root, o.subject);
  mkdirSync(dirname(lock), { recursive: true });
  return withPidLock(lock, START_LOCK_MS, `the container of ${subjectLabel(o.subject, { kind: 'github-project' })} is being started by another werk process (${lock}); remove it if no werk process is running`, async () => {
    const at = o.proceed ? await o.proceed() : null;
    if (at) throw new MovedOn(at);
    return startJobContainerLocked(o, env);
  });
}

/** The lock a start of a job's container holds; apart from the job's own lock, so a report never waits for a `setup`. */
export const startLockPath = (root: string, subject: Subject): string => join(resolve(root), '.werk', 'state', `${subjectPath(subject)}.start.lock`);

/** How long a start waits for another werk process's: long enough for a `setup` like an install. */
const START_LOCK_MS = 30 * 60_000;

async function startJobContainerLocked(o: JobStart, env: NodeJS.ProcessEnv): Promise<{ hostOpen: boolean }> {
  const sandbox = o.config.sandboxes[o.sandboxName]!;
  const bin = containerBin(env);
  const envFile = envFilePath(o.root, o.subject, undefined, env);
  pruneStaleEnvFiles(dirname(envFile));
  const name = containerName(o.root, o.subject);
  const volume = volumeName(o.root, o.subject);
  const marker = unsafeMarkerPath(o.root, o.subject, env);
  const fail = async (reason: string, foreign = false, mountRace = false): Promise<never> => {
    const warnings = await removeJobSandbox(o.root, o.subject, env, foreign);
    if (mountRace && warnings.some((w) => w.includes(`could not remove container ${name}`))) {
      try {
        writeEnvFile(marker, reason);
        warnings.push(`${name} will not be reused until it is deleted`);
      } catch (e) {
        warnings.push(`could not mark ${name} as unsafe (${marker}): ${(e as Error).message}`);
      }
    }
    const message = [reason, ...warnings].join('; ');
    throw foreign ? new ForeignNetwork(message) : new SandboxRefusal(message);
  };

  await checkEnvFile(o.root, o.subject, sandbox, env, o.token);
  if (markerExists(marker)) {
    const w = await deleteContainer(bin, name, env);
    if (w) throw new SandboxRefusal(`container ${name} may hold a swapped mount and could not be removed: ${w}; remove it with container delete --force ${name}`);
    try {
      rmSync(marker, { force: true });
    } catch (e) {
      throw new SandboxRefusal(`could not remove ${marker}: ${(e as Error).message}`);
    }
  }
  mkdirSync(dirname(verifyDir(o.root, o.subject)), { recursive: true });
  const state = await containerState(bin, name, env);
  let net: JobNetwork;
  try {
    net = await ensureJobNetwork(bin, networkName(o.root, o.subject), env);
  } catch (e) {
    return fail((e as Error).message, e instanceof ForeignNetwork);
  }
  const fresh = state !== 'running';
  if (fresh) {
    if (state === 'stopped') {
      const w = await deleteContainer(bin, name, env);
      if (w) return fail(w);
    }
    try {
      await run(bin, ['volume', 'create', volume], { env });
    } catch (e) {
      try {
        await run(bin, ['volume', 'inspect', volume], { env });
      } catch {
        return fail(`could not create volume ${volume}: ${firstLine(e)}`);
      }
    }

    let commonDir: string | undefined;
    try {
      commonDir = (await run('git', ['-C', o.worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { env: gitEnv() })).trim() || undefined;
    } catch {
      // not a git worktree (fixture)
    }
    let ran = false;
    try {
      const checked: [string, Stats][] = [];
      const own = (path: string) => checked.push([path, ensureOwnDir(path)]);
      if (commonDir !== undefined) for (const d of ['hooks', 'info']) own(join(commonDir, d));
      own(claudeConfigDir(o.root, o.subject));
      own(verifyDir(o.root, o.subject));
      const argv = jobRunArgs({ name, volume, image: sandboxImage(o.sandboxName, sandbox, o.root), sandbox, network: networkName(o.root, o.subject), worktree: o.worktree, commonDir, configDir: claudeConfigDir(o.root, o.subject), verifyDir: verifyDir(o.root, o.subject) });
      await run(bin, argv, { env });
      ran = true;
      // Another container may have swapped a mount source between the check and the mount.
      for (const [path, before] of checked) assertUnchanged(path, before);
    } catch (e) {
      return fail(e instanceof SandboxRefusal ? e.message : `container run failed: ${firstLine(e)}`, false, ran && e instanceof SandboxRefusal);
    }
  }
  let hostOpen: boolean;
  try {
    ({ hostOpen } = await secure({ bin, name, root: o.root, subject: o.subject, sandbox, net, envFile, withToken: o.token }, env));
  } catch (e) {
    return fail(e instanceof SandboxRefusal ? e.message : (e as Error).message);
  }
  if (fresh && sandbox.setup !== undefined) {
    const code = await runLogged(bin, execArgs(name, envFile, o.worktree, sandbox.setup), o.log, env);
    if (code !== 0) return fail(`setup failed (${code === null ? 'could not run container' : `exit ${code}`}), see ${o.log}`);
  }
  return { hostOpen };
}

/** Removes the job's `container.<pid>.env` files of processes that no longer run (killed before they closed their proxy). */
function pruneStaleEnvFiles(folder: string): void {
  for (const e of jobEnvFiles(folder)) {
    if (pidAlive(e.pid)) continue;
    try {
      rmSync(e.file, { force: true });
    } catch {
      // left for the job's removal
    }
  }
}

/**
 * What a command of a sandboxed job needs: the job container running behind a proxy of this process, which the caller
 * closes with `closeAllProxies` once its commands are done. A running container is reused, else it is started like
 * `startJobContainer` does. Throws SandboxRefusal.
 */
export async function readyJobContainer(o: JobStart, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await startJobContainer(o, env);
}

export interface PreparedOneShot {
  bin: string;
  name: string;
  envFile: string;
  /** The `container exec` that runs the command. */
  argv: string[];
  hostOpen: boolean;
}

/**
 * A one-shot's container, running and secured (proxy, probe, env file), with the argv that runs its command. Throws
 * SandboxRefusal; a refused one-shot leaves nothing behind but the job's network, which only goes when nothing else needs it.
 */
export async function prepareOneShot(o: { root: string; config: Config; sandboxName: string; subject: Subject; stage: string; command: string }, env: NodeJS.ProcessEnv = process.env): Promise<PreparedOneShot> {
  const sandbox = o.config.sandboxes[o.sandboxName]!;
  const bin = containerBin(env);
  const envFile = envFilePath(o.root, o.subject, o.stage, env);
  const name = oneShotName(o.root, o.subject, o.stage);
  const network = networkName(o.root, o.subject);
  await checkEnvFile(o.root, o.subject, sandbox, env);
  const undo = async (reason: string, foreign = false): Promise<never> => {
    await closeProxy(name);
    await deleteContainer(bin, name, env);
    rmSync(envFile, { force: true });
    if (!foreign) await deleteNetwork(bin, network, env);
    throw new SandboxRefusal(reason);
  };
  let net: JobNetwork;
  try {
    net = await ensureJobNetwork(bin, network, env);
  } catch (e) {
    return undo((e as Error).message, e instanceof ForeignNetwork);
  }
  try {
    await run(bin, oneShotArgs({ name, image: sandboxImage(o.sandboxName, sandbox, o.root), sandbox, network, root: resolve(o.root), stateDir: dirname(claudeConfigDir(o.root, o.subject)) }), { env });
  } catch (e) {
    return undo(e instanceof SandboxRefusal ? e.message : `container run failed: ${firstLine(e)}`);
  }
  try {
    const { hostOpen } = await secure({ bin, name, root: o.root, subject: o.subject, sandbox, net, envFile }, env);
    return { bin, name, envFile, argv: execArgs(name, envFile, resolve(o.root), o.command), hostOpen };
  } catch (e) {
    return undo((e as Error).message);
  }
}

/** Removes a one-shot's container and env file and closes its proxy; the warning on failure, else null. */
export async function removeOneShot(name: string, envFile: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  await closeProxy(name);
  rmSync(envFile, { force: true });
  const bin = which('container', env.PATH);
  if (!bin) return `container is not on PATH; could not remove container ${name}`;
  return deleteContainer(bin, name, env);
}
