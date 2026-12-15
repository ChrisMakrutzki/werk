import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Config, repoSlug, type Sandbox, sandboxImage } from './config.js';
import { ExecError, run, runStreamed, which } from './exec.js';
import { gitEnv } from './git.js';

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
  const names = Object.keys(config.sandboxes);
  if (!names.length) return { error: 'no [sandboxes] in the config', kind: 'usage' };
  if (name !== undefined && !names.includes(name)) return { error: `no sandbox named "${name}"; configured: ${names.join(', ')}`, kind: 'usage' };
  const selected = name === undefined ? names : [name];
  const ids = ['--build-arg', `UID=${uid}`, '--build-arg', `GID=${gid}`];
  const steps: BuildStep[] = [{ image: BASE_IMAGE, argv: ['build', ...ids, '-t', BASE_IMAGE, '-f', join(shippedDir, 'Containerfile'), shippedDir] }];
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

export const containerName = (root: string, issue: number): string => `werk-${repoSlug(root)}-${issue}`;
export const volumeName = (root: string, issue: number): string => `${containerName(root, issue)}-node_modules`;
export const oneShotName = (root: string, issue: number, stage: string): string => `${containerName(root, issue)}-${stage}`;

/** The job's own Claude config dir, on the host; mounted at the same path. */
export const claudeConfigDir = (root: string, issue: number): string => join(resolve(root), '.werk', 'state', String(issue), 'claude');

/** The env file of the job container, or of a one-shot's stage. */
export const envFilePath = (root: string, issue: number, stage?: string): string => join(resolve(root), '.werk', 'state', String(issue), stage ? `container.${stage}.env` : 'container.env');

/** The git user a commit in the container needs, read from the host. */
export interface GitIdentity {
  name: string;
  email: string;
}

/**
 * The env file's content: exactly the keys a sandboxed agent gets, and nothing else from the host. `host` is werk's
 * environment, read only for the token and the names the sandbox lists.
 */
export function envFileContent(sandbox: Pick<Sandbox, 'env'>, host: NodeJS.ProcessEnv, git: Partial<GitIdentity>, configDir: string): string {
  const token = host.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) throw new SandboxRefusal('CLAUDE_CODE_OAUTH_TOKEN is not set (create one with: claude setup-token)');
  if (!git.name) throw new SandboxRefusal('git user.name is not set; a commit in the container would fail');
  if (!git.email) throw new SandboxRefusal('git user.email is not set; a commit in the container would fail');
  const pairs: [string, string][] = [
    ['CLAUDE_CODE_OAUTH_TOKEN', token],
    ['GIT_AUTHOR_NAME', git.name],
    ['GIT_AUTHOR_EMAIL', git.email],
    ['GIT_COMMITTER_NAME', git.name],
    ['GIT_COMMITTER_EMAIL', git.email],
    ['CLAUDE_CONFIG_DIR', configDir],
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

/** Writes an env file created with mode 0600 (never widened and narrowed after), replacing any earlier one. */
export function writeEnvFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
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
  envFile: string;
  image: string;
  sandbox: Pick<Sandbox, 'cpus' | 'memory' | 'mounts'>;
  worktree: string;
  /** The git common dir of the worktree; absent when it is not a git worktree. */
  commonDir?: string;
  configDir: string;
}

/** `container run -d` for a job's long-lived container: everything mounted at its host path. */
export function jobRunArgs(c: JobContainer): string[] {
  const mounts: Mount[] = [{ path: c.worktree }];
  if (c.commonDir !== undefined) mounts.push({ path: c.commonDir }, { path: join(c.commonDir, 'hooks'), readonly: true }, { path: join(c.commonDir, 'info'), readonly: true });
  mounts.push({ path: c.configDir }, ...configMounts(c.sandbox));
  return ['run', '-d', '--name', c.name, '--env-file', c.envFile, ...limits(c.sandbox), ...mounts.flatMap(bind), '-v', `${c.volume}:${join(c.worktree, 'node_modules')}`, c.image, 'sleep', 'infinity'];
}

/** `container exec` of a shell command in the job container. */
export const execArgs = (name: string, envFile: string, cwd: string, command: string): string[] => ['exec', '--env-file', envFile, '-w', cwd, name, 'sh', '-c', command];

export interface OneShot {
  name: string;
  envFile: string;
  image: string;
  sandbox: Pick<Sandbox, 'cpus' | 'memory' | 'mounts'>;
  root: string;
  /** `<root>/.werk/state/<n>/`. */
  stateDir: string;
  command: string;
}

/** `container run --rm` for intake and spec: the main checkout read-only, the job's state folder read-write. */
export function oneShotArgs(c: OneShot): string[] {
  const mounts: Mount[] = [{ path: c.root, readonly: true }, { path: c.stateDir }, ...configMounts(c.sandbox)];
  return ['run', '--rm', '--name', c.name, '--env-file', c.envFile, '-w', c.root, ...limits(c.sandbox), ...mounts.flatMap(bind), c.image, 'sh', '-c', c.command];
}

/** Where `container` is; refuses when it is not installed. */
export function containerBin(env: NodeJS.ProcessEnv = process.env): string {
  const bin = which('container', env.PATH);
  if (!bin) throw new SandboxRefusal('container is not on PATH; install Apple container 1.7.1 or newer');
  return bin;
}

const firstLine = (e: unknown): string => (e instanceof ExecError ? e.stderr.trim() || e.stdout.trim() || e.message : (e as Error).message).split('\n')[0]!;

/** `user.name` and `user.email` as git reads them in the project root. */
export async function hostGitIdentity(root: string): Promise<Partial<GitIdentity>> {
  const get = async (key: string): Promise<string | undefined> => {
    try {
      return (await run('git', ['-C', root, 'config', key], { env: gitEnv() })).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  return { name: await get('user.name'), email: await get('user.email') };
}

/** The env file content for a sandbox of the project, written to `file`. */
export async function prepareEnvFile(root: string, issue: number, sandbox: Sandbox, file: string, host: NodeJS.ProcessEnv = process.env): Promise<void> {
  const configDir = claudeConfigDir(root, issue);
  const content = envFileContent(sandbox, host, await hostGitIdentity(root), configDir);
  mkdirSync(configDir, { recursive: true });
  writeEnvFile(file, content);
}

type State = 'running' | 'stopped' | 'none';

/** Whether a container exists and runs, by `container inspect`. */
async function containerState(bin: string, name: string, env: NodeJS.ProcessEnv): Promise<State> {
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

async function deleteVolume(bin: string, name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    await run(bin, ['volume', 'delete', name], { env });
    return null;
  } catch (e) {
    return missing(e) ? null : `could not remove volume ${name}: ${firstLine(e)}`;
  }
}

/** Removes a job's container, its volume and its env file; warnings for what failed, never a throw. */
export async function removeJobSandbox(root: string, issue: number, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const name = containerName(root, issue);
  const warnings: string[] = [];
  const bin = which('container', env.PATH);
  if (!bin) warnings.push(`container is not on PATH; could not remove container ${name}`);
  else {
    for (const w of [await deleteContainer(bin, name, env), await deleteVolume(bin, volumeName(root, issue), env)]) if (w) warnings.push(w);
  }
  try {
    rmSync(envFilePath(root, issue), { force: true });
  } catch (e) {
    warnings.push(`could not remove ${envFilePath(root, issue)}: ${(e as Error).message}`);
  }
  return warnings;
}

/** Runs a program with its output appended to a log file; resolves its exit code (null when it could not start). */
function runLogged(file: string, args: string[], log: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve) => {
    const fd = openSync(log, 'a');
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
  issue: number;
  worktree: string;
  /** The action's `.run.log`, where `setup` writes its output. */
  log: string;
}

/**
 * Makes the job container ready: reuses a running one, else (re)creates it and runs `setup` once. Rewrites the env
 * file either way. Throws SandboxRefusal; a failed start leaves no container, volume or env file behind.
 */
export async function startJobContainer(o: JobStart, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const sandbox = o.config.sandboxes[o.sandboxName]!;
  const bin = containerBin(env);
  const envFile = envFilePath(o.root, o.issue);
  const name = containerName(o.root, o.issue);
  const volume = volumeName(o.root, o.issue);
  const fail = async (reason: string): Promise<never> => {
    await removeJobSandbox(o.root, o.issue, env);
    throw new SandboxRefusal(reason);
  };

  await prepareEnvFile(o.root, o.issue, sandbox, envFile, env);
  const state = await containerState(bin, name, env);
  if (state === 'running') return;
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
  if (commonDir !== undefined) for (const d of ['hooks', 'info']) mkdirSync(join(commonDir, d), { recursive: true });

  try {
    const argv = jobRunArgs({ name, volume, envFile, image: sandboxImage(o.sandboxName, sandbox, o.root), sandbox, worktree: o.worktree, commonDir, configDir: claudeConfigDir(o.root, o.issue) });
    await run(bin, argv, { env });
  } catch (e) {
    return fail(e instanceof SandboxRefusal ? e.message : `container run failed: ${firstLine(e)}`);
  }
  if (sandbox.setup !== undefined) {
    const code = await runLogged(bin, execArgs(name, envFile, o.worktree, sandbox.setup), o.log, env);
    if (code !== 0) return fail(`setup failed (${code === null ? 'could not run container' : `exit ${code}`}), see ${o.log}`);
  }
}

/** A one-shot's container name and the argv that runs it, after writing its env file. */
export async function prepareOneShot(o: { root: string; config: Config; sandboxName: string; issue: number; stage: string; command: string }, env: NodeJS.ProcessEnv = process.env): Promise<{ bin: string; name: string; envFile: string; argv: string[] }> {
  const sandbox = o.config.sandboxes[o.sandboxName]!;
  const bin = containerBin(env);
  const envFile = envFilePath(o.root, o.issue, o.stage);
  const name = oneShotName(o.root, o.issue, o.stage);
  const stateDir = dirname(claudeConfigDir(o.root, o.issue));
  const argv = oneShotArgs({ name, envFile, image: sandboxImage(o.sandboxName, sandbox, o.root), sandbox, root: resolve(o.root), stateDir, command: o.command });
  await prepareEnvFile(o.root, o.issue, sandbox, envFile, env);
  return { bin, name, envFile, argv };
}
