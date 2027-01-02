// werk doctor: every precondition, each failure named.

import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { type Config, ConfigError, loadConfig, repoSlug, sandboxImage, sandboxesInUse } from './config.js';
import { CHECK_PLACEHOLDERS, resolveRunner } from './engine.js';
import { ExecError, firstWord, run, which } from './exec.js';
import { finishedJob, ISSUES_DIR, issueFileNumber, logFileNumber, parseIssueFile, TEMP_PREFIX } from './files.js';
import { gitEnv, LocalGit, unsafeGitConfig } from './git.js';
import { resolveBoard, writeBoardCache } from './github.js';
import { findTemplate } from './prompts.js';
import { collectRoutines } from './routines.js';
import { holdGlobs, reviewerFlags } from './routing.js';
import { containerfileMissing, hostListeners } from './sandbox.js';
import { StateStore } from './state.js';
import { resolveToken, TokenStoreError, tokenStorePath } from './token.js';

/** Where sandboxed agents get their Claude token: the environment, else the `werk login` file. Never shows the value. */
function tokenCheck(env: NodeJS.ProcessEnv): Check {
  const name = 'sandbox token';
  try {
    const t = resolveToken(env, tokenStorePath(env));
    if (t?.source === 'env') return { name, ok: true, detail: 'from the environment (CLAUDE_CODE_OAUTH_TOKEN)' };
    if (t) return { name, ok: true, detail: `from werk login (${t.path})` };
    return { name, ok: false, detail: 'no Claude token: set CLAUDE_CODE_OAUTH_TOKEN or run werk login (create one with: claude setup-token); under /werk only werk login works' };
  } catch (e) {
    if (e instanceof TokenStoreError) return { name, ok: false, detail: e.message };
    throw e;
  }
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  /** Passes, but worth a look; printed with `!`. */
  warn?: boolean;
}

function executable(word: string, root: string): boolean {
  if (!word.includes('/')) return which(word) !== null;
  try {
    accessSync(isAbsolute(word) ? word : join(root, word), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export const MIN_NODE = 26;

export function nodeCheck(version: string = process.versions.node): Check {
  const major = Number(version.split('.')[0]);
  return major >= MIN_NODE
    ? { name: 'node', ok: true, detail: `Node ${version}` }
    : { name: 'node', ok: false, detail: `Node ${version} is too old; werk needs Node ${MIN_NODE} or later` };
}

async function attempt(name: string, fn: () => Promise<string>): Promise<Check> {
  try {
    return { name, ok: true, detail: await fn() };
  } catch (e) {
    return { name, ok: false, detail: (e as Error).message.trim() };
  }
}

/** One warning per sandboxed model profile that cannot run sandboxed. */
export function modelSandboxChecks(config: Config): Check[] {
  const checks: Check[] = [];
  for (const [name, p] of Object.entries(config.agents)) {
    if (p.model === undefined || p.sandbox === undefined) continue;
    if (config.run.model_command === undefined) checks.push({ name: `profile ${name} sandbox`, ok: true, warn: true, detail: 'no [run] model_command: neither `werk run` nor `werk agent` (what `/werk` runs it with) can run it, and `/werk` leaves the action alone' });
  }
  return checks;
}

function profileChecks(config: Config, root: string): Check[] {
  return Object.entries(config.agents).map(([name, p]) => {
    const check = `profile ${name}`;
    if (p.model !== undefined) {
      return p.model.trim() ? { name: check, ok: true, detail: `model ${p.model}${p.sandbox !== undefined ? `, sandbox ${p.sandbox}` : ''}` } : { name: check, ok: false, detail: 'model is empty; set it in .werk/config.toml or .werk/config.local.toml' };
    }
    const words = [firstWord(p.command!), ...(p.resume ? [firstWord(p.resume)] : [])];
    const missing = [...new Set(words)].filter((w) => !executable(w, root));
    return missing.length ? { name: check, ok: false, detail: `not on PATH: ${missing.join(', ')}` } : { name: check, ok: true, detail: `command ${words[0]}${p.sandbox !== undefined ? `, sandbox ${p.sandbox}` : ''}` };
  });
}

function runCheck(config: Config, root: string): Check[] {
  const { model_command, model_resume, notify, launch } = config.run;
  const notifyChecks: Check[] = notify === undefined ? [] : [executable(firstWord(notify), root) ? { name: 'run notify', ok: true, detail: `command ${firstWord(notify)}` } : { name: 'run notify', ok: false, detail: `not on PATH: ${firstWord(notify)}` }];
  const launchChecks: Check[] = launch === undefined ? [] : [launchCheck(launch, root)];
  if (model_command === undefined) {
    const models = Object.entries(config.agents).filter(([, p]) => p.model !== undefined).map(([name]) => name);
    const missing: Check[] = models.length ? [{ name: 'run model_command', ok: true, warn: true, detail: `not set: werk run, and /werk (which starts werk run --watch), cannot run the model profiles (${models.join(', ')}); only /werk loop can` }] : [];
    return [...missing, ...notifyChecks, ...launchChecks];
  }
  const words = [firstWord(model_command), ...(model_resume ? [firstWord(model_resume)] : [])];
  const missing = [...new Set(words)].filter((w) => !executable(w, root));
  const checks: Check[] = [missing.length ? { name: 'run model_command', ok: false, detail: `not on PATH: ${missing.join(', ')}` } : { name: 'run model_command', ok: true, detail: `command ${words[0]}` }];
  if (!model_command.includes('stream-json')) {
    checks.push({ name: 'run model_command stream', ok: true, warn: true, detail: 'no live log, stall or loop detection under werk run; use --output-format stream-json --verbose' });
  }
  if (!model_command.includes('{session}')) {
    checks.push({ name: 'run model_command session', ok: true, warn: true, detail: "werk cannot continue an agent's session; returns start fresh" });
  }
  return [...checks, ...notifyChecks, ...launchChecks];
}

/** `[run] launch`: its program is on PATH, and it carries the watcher command in. */
function launchCheck(launch: string, root: string): Check {
  const word = firstWord(launch);
  if (!executable(word, root)) return { name: 'run launch', ok: false, detail: `not on PATH: ${word}` };
  if (!/\{command\}|\$\{?WERK_COMMAND\b/.test(launch)) return { name: 'run launch', ok: false, detail: "names neither {command} nor $WERK_COMMAND, so it cannot start werk's watcher" };
  return { name: 'run launch', ok: true, detail: `command ${word}` };
}

/** The routines: every load problem (invalid files, unknown profiles, a missing `source.backlog`), each on command routine's program, and the `routine` template when an agent routine is on. */
export function routinesCheck(config: Config, root: string, shippedDir?: string): Check {
  const { routines, problems } = collectRoutines(root, config, shippedDir);
  const on = routines.filter((r) => !r.off);
  for (const r of on) {
    const word = r.command !== undefined ? firstWord(r.command) : undefined;
    if (word !== undefined && !executable(word, root)) problems.push(`${r.shown}: command: ${word} is not on PATH or not an executable file in ${root}`);
  }
  if (on.some((r) => r.agent !== undefined)) {
    try {
      findTemplate(root, ['routine']);
    } catch {
      problems.push('no prompt template routine.md for the agent routines');
    }
  }
  if (problems.length) return { name: 'routines', ok: false, detail: problems.join('; ') };
  return { name: 'routines', ok: true, detail: on.length ? `on: ${on.map((r) => r.name).join(', ')}` : 'no routines' };
}

function promptCheck(config: Config, root: string): Check {
  const missing: string[] = [];
  const names: string[][] = [['intake'], ['spec'], ['build'], ['review'], ...config.reviewers.filter((r) => r.check === undefined).map((r) => [`review-${r.name}`])];
  for (const n of names) {
    try {
      findTemplate(root, n);
    } catch {
      missing.push(n[0]!);
    }
  }
  return missing.length ? { name: 'prompts', ok: false, detail: `no template for: ${missing.join(', ')}` } : { name: 'prompts', ok: true, detail: 'a template for every stage and reviewer' };
}

/** Each check reviewer's command: its program is executable and its {placeholders} are ones werk fills. */
export function reviewerCheckCheck(config: Config, root: string): Check {
  const checks = config.reviewers.filter((r) => r.check !== undefined);
  if (!checks.length) return { name: 'reviewer checks', ok: true, detail: 'no check reviewers' };
  const problems: string[] = [];
  for (const r of checks) {
    const word = firstWord(r.check!);
    if (!executable(word, root)) problems.push(`reviewer ${r.name}: ${word} is not on PATH or not an executable file in ${root}`);
    const unknown = [...new Set([...r.check!.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))].filter((p) => !(CHECK_PLACEHOLDERS as readonly string[]).includes(p));
    if (unknown.length) problems.push(`reviewer ${r.name}: unknown placeholder ${unknown.map((p) => `{${p}}`).join(', ')} (use ${CHECK_PLACEHOLDERS.map((p) => `{${p}}`).join(', ')})`);
  }
  return problems.length ? { name: 'reviewer checks', ok: false, detail: problems.join('; ') } : { name: 'reviewer checks', ok: true, detail: checks.map((r) => `${r.name}: ${r.check}`).join('; ') };
}

/** `verify.repro`: its program is executable and its only placeholder is {files}. */
export function reproCheck(config: Config, root: string): Check[] {
  const { repro } = config.verify;
  if (repro === undefined) return [];
  const problems: string[] = [];
  const word = firstWord(repro);
  if (!executable(word, root)) problems.push(`${word} is not on PATH or not an executable file in ${root}`);
  const unknown = [...new Set([...repro.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))].filter((p) => p !== 'files');
  if (unknown.length) problems.push(`unknown placeholder ${unknown.map((p) => `{${p}}`).join(', ')} (use {files})`);
  return [problems.length ? { name: 'verify repro', ok: false, detail: problems.join('; ') } : { name: 'verify repro', ok: true, detail: repro }];
}

/** `verify.mutation`: its program is executable, it uses only known placeholders, and it reads the result from {out}. */
export function mutationCheck(config: Config, root: string): Check[] {
  const { mutation } = config.verify;
  if (mutation === undefined) return [];
  const problems: string[] = [];
  const word = firstWord(mutation);
  if (!executable(word, root)) problems.push(`${word} is not on PATH or not an executable file in ${root}`);
  const used = [...new Set([...mutation.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))];
  for (const p of used.filter((p) => !['files', 'ranges', 'out'].includes(p))) problems.push(`unknown placeholder {${p}} (use {files}, {ranges}, {out})`);
  if (!used.includes('out')) problems.push('does not use {out}: werk reads the result from it');
  return [problems.length ? { name: 'verify mutation', ok: false, detail: problems.join('; ') } : { name: 'verify mutation', ok: true, detail: mutation }];
}

export function flagCheck(config: Config): Check {
  const flags = reviewerFlags(config);
  if (!flags.length) return { name: 'flags', ok: true, detail: 'no reviewer uses flags' };
  const unexplained = flags.filter((f) => f.when === undefined);
  if (!unexplained.length) return { name: 'flags', ok: true, detail: 'every reviewer flag has a meaning' };
  const detail = unexplained.map((f) => `no meaning for flag "${f.name}" (reviewer ${f.reviewers.join(', ')}); write it as { name = "${f.name}", when = "..." }`).join('; ');
  return { name: 'flags', ok: true, warn: true, detail };
}

/** Warns when werk may merge PRs that change files steering later agents without a person. */
export function holdCheck(config: Config): Check {
  if (config.merge.auto === 'never') return { name: 'merge hold', ok: true, detail: 'merge.auto = "never": people merge every PR' };
  const globs = holdGlobs(config);
  if (!globs.length) return { name: 'merge hold', ok: true, warn: true, detail: 'merge.hold_paths = []: werk may merge PRs that change CLAUDE.md, .werk/ or .claude/ without a person' };
  return { name: 'merge hold', ok: true, detail: `a PR that changes ${globs.join(', ')} waits for a person` };
}

/** Warns about conventions files missing from the main checkout; they may arrive later, so it never fails. */
export function conventionsCheck(config: Config, root: string): Check {
  if (!config.conventions.length) return { name: 'conventions', ok: true, detail: 'no conventions files' };
  const missing = config.conventions.filter((p) => !existsSync(join(root, p)));
  if (!missing.length) return { name: 'conventions', ok: true, detail: config.conventions.join(', ') };
  return { name: 'conventions', ok: true, warn: true, detail: `not found in ${root}: ${missing.join(', ')}` };
}

/** `.werk/state/` and the local config must be gitignored; with the files source, `.werk/issues/` too. */
export async function ignoredCheck(root: string, files = false): Promise<Check> {
  const notIgnored: string[] = [];
  const paths = ['.werk/state/', ...(files ? ['.werk/issues/'] : []), '.werk/config.local.toml'];
  for (const p of paths) {
    try {
      await run('git', ['-C', root, 'check-ignore', '-q', p], { env: gitEnv() });
    } catch {
      notIgnored.push(p);
    }
  }
  return notIgnored.length ? { name: 'gitignore', ok: false, detail: `not gitignored: ${notIgnored.join(', ')}` } : { name: 'gitignore', ok: true, detail: files ? '.werk/state/, .werk/issues/ and .werk/config.local.toml are ignored' : '.werk/state/ and .werk/config.local.toml are ignored' };
}

/**
 * The files source's directory: every file is `<n>-<slug>.md` with valid frontmatter, `<n>.log.md` or a `.tmp-` leftover of an
 * interrupted write, and no number is used twice. Problems fail the check; a log without its issue only warns, and so does a `ready` issue whose number has a finished job in `.werk/state/`.
 */
export function issuesCheck(root: string): Check {
  const name = 'issues';
  const dir = join(root, ISSUES_DIR);
  if (!existsSync(dir)) return { name, ok: true, detail: 'no issues yet' };
  const problems: string[] = [];
  const warnings: string[] = [];
  const files = new Map<number, string[]>();
  const logs: { n: number; file: string }[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (file.startsWith(TEMP_PREFIX)) continue;
    const log = logFileNumber(file);
    if (log !== null) {
      logs.push({ n: log, file });
      continue;
    }
    const n = issueFileNumber(file);
    if (n === null) {
      problems.push(`${file}: not named <n>-<slug>.md or <n>.log.md`);
      continue;
    }
    files.set(n, [...(files.get(n) ?? []), file]);
    if (n === 0 || file.startsWith('0')) problems.push(`${file}: the number must be a positive integer without leading zeros`);
    try {
      const { fm } = parseIssueFile(file, readFileSync(join(dir, file), 'utf8'));
      if (fm.closed_as !== undefined && fm.status !== 'done' && fm.status !== 'rejected') problems.push(`${file}: closed_as is "${fm.closed_as}" but the status is "${fm.status}"; closed_as belongs to done and rejected`);
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  for (const [n, names] of files) if (names.length > 1) problems.push(`issue number ${n} is used by ${names.join(' and ')}`);
  const finished = new Map(new StateStore(root).allReadable().filter((j) => j.stage === 'done' || j.stage === 'rejected').map((j) => [j.issue, j]));
  for (const [n, names] of files) {
    const job = finished.get(n);
    if (!job) continue;
    for (const file of names) {
      try {
        if (parseIssueFile(file, readFileSync(join(dir, file), 'utf8')).fm.status !== 'ready') continue;
      } catch {
        continue;
      }
      warnings.push(`${file}: ready, but .werk/state/ has finished job W-${n} (${finishedJob(job)}); werk treats it as that job again — if it is a new issue, rename it (and its log) to an unused number`);
    }
  }
  for (const l of logs) if (!files.has(l.n)) warnings.push(`${l.file}: no issue file ${l.n}-<slug>.md`);
  if (problems.length) return { name, ok: false, detail: [...problems, ...warnings].join('; ') };
  if (warnings.length) return { name, ok: true, warn: true, detail: warnings.join('; ') };
  return { name, ok: true, detail: `${files.size} issues in .werk/issues/` };
}

/** `merge.via` and `merge.push`: how a job reaches the base, and what a local merge needs. */
export async function mergeChecks(config: Config, root: string): Promise<Check[]> {
  const { via, push } = config.merge;
  if (via === 'pr') return [{ name: 'merge via', ok: true, detail: 'pull requests on GitHub' }];
  const checks: Check[] = [await attempt('merge via', async () => `lands on ${await new LocalGit(root, { via, push }).defaultBranch()} locally, push = ${push}`)];
  if (push === 'main') checks.push(await pushCheck(root));
  else if (config.source.kind === 'github-project') {
    checks.push({ name: 'merge push', ok: true, warn: true, detail: 'merge.push = "none": issues are not closed on GitHub (the card moves to Done); close them yourself or use merge.push = "main"' });
  }
  const sign = await signCheck(root);
  if (sign) checks.push(sign);
  return checks;
}

const firstLine = (s: string): string => s.trim().split('\n')[0] ?? '';

/** `merge.push = "main"`: origin exists and takes a push of the base (a dry run). Behind origin only warns: a land fetches first. */
async function pushCheck(root: string): Promise<Check> {
  const name = 'merge push';
  let url: string;
  try {
    url = (await run('git', ['-C', root, 'remote', 'get-url', 'origin'], { env: gitEnv() })).trim();
  } catch {
    return { name, ok: false, detail: 'merge.push = "main" needs a remote named origin' };
  }
  try {
    const base = await new LocalGit(root, { via: 'local', push: 'main' }).defaultBranch();
    await run('git', ['-C', root, 'push', '--dry-run', '--porcelain', 'origin', `refs/heads/${base}:refs/heads/${base}`], { env: gitEnv() });
    return { name, ok: true, detail: `${url}; dry-run push accepted` };
  } catch (e) {
    const err = e as ExecError;
    const out = err.stdout ?? '';
    if (/^!\t.*\[rejected\].*(non-fast-forward|fetch first)/m.test(out)) {
      return { name, ok: true, warn: true, detail: `${url}; the local base is behind origin: a land fetches first` };
    }
    return { name, ok: false, detail: firstLine(err.stderr ?? '') || firstLine(err.message) };
  }
}

/** With `commit.gpgsign` on, `LocalGit.land` signs with -S: probe a signature without a terminal. No row when it is off or there is no HEAD. */
async function signCheck(root: string): Promise<Check | null> {
  const name = 'merge sign';
  let on: string;
  try {
    on = (await run('git', ['-C', root, 'config', '--bool', 'commit.gpgsign'], { env: gitEnv() })).trim();
  } catch {
    return null;
  }
  if (on !== 'true') return null;
  let tree: string;
  try {
    tree = (await run('git', ['-C', root, 'rev-parse', 'HEAD^{tree}'], { env: gitEnv() })).trim();
  } catch {
    return null;
  }
  try {
    await run('git', ['-C', root, 'commit-tree', tree, '-p', 'HEAD', '-S'], { env: gitEnv(), input: 'werk doctor signing probe\n', timeout: 10_000 });
    return { name, ok: true, detail: 'commits are signed' };
  } catch (e) {
    const err = e as ExecError;
    const why = firstLine(err.stderr ?? '') || firstLine(err.message);
    return { name, ok: true, warn: true, detail: `commit.gpgsign is set but signing failed without a terminal: ${why}; werk's local land would fail; use an agent that signs without a prompt (e.g. ssh signing or a cached gpg-agent) or unset commit.gpgsign` };
  }
}

/**
 * Checks that need no config: git, and gh with its auth and the repo when `needsGh`. `noRemoteOk`: a local merge that pushes
 * nothing needs no remote. `projectScope`: the token needs the `project` scope (a GitHub Project board).
 */
async function environmentChecks(root: string, opts: { files?: boolean; noRemoteOk?: boolean; needsGh?: boolean; projectScope?: boolean } = {}): Promise<{ checks: Check[]; ghReady: boolean }> {
  const { files = false, noRemoteOk = false, needsGh = true, projectScope = true } = opts;
  const checks: Check[] = [await ignoredCheck(root, files)];
  const remote = await attempt('git remote', async () => (await run('git', ['-C', root, 'remote', 'get-url', 'origin'], { env: gitEnv() })).trim());
  checks.push(noRemoteOk && !remote.ok ? { name: 'git remote', ok: true, detail: 'no remote origin; not needed with merge.via = "local", push = "none"' } : remote);
  checks.push(
    await attempt('git config', async () => {
      const keys = await unsafeGitConfig(root);
      if (keys.length) throw new Error(`repo git config names a program, so werk refuses to run git: ${keys.join(', ')}; move these to your global config or remove them`);
      return 'repo git config names no program';
    }),
  );
  if (!needsGh) return { checks, ghReady: false };
  if (!which('gh')) {
    checks.push({ name: 'gh', ok: false, detail: 'gh is not on PATH' });
    return { checks, ghReady: false };
  }
  const auth = await attempt('gh auth', async () => {
    const head = await run('gh', ['api', '-i', 'user'], { env: gitEnv() });
    const scopes = /^x-oauth-scopes:\s*(.*)$/im.exec(head)?.[1]?.split(',').map((s) => s.trim()) ?? [];
    if (projectScope && !scopes.includes('project')) throw new Error(`token lacks the project scope (has: ${scopes.join(', ') || 'none'}); run: gh auth refresh -s project`);
    return `scopes: ${scopes.join(', ')}`;
  });
  checks.push(auth);
  checks.push(await attempt('repo', async () => (await run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { cwd: root, env: gitEnv() })).trim()));
  return { checks, ghReady: auth.ok };
}

/** Above this many tracked files a sandboxed container's host fd use is worth a warning. */
export const SANDBOX_FILE_WARN = 50_000;

export function fileCountCheck(n: number): Check {
  return n > SANDBOX_FILE_WARN
    ? { name: 'sandbox files', ok: true, warn: true, detail: `${n} tracked files; a sandboxed container holds a host file descriptor per file it reads until it is removed (apple/container#1097), so run few sandboxed jobs at once` }
    : { name: 'sandbox files', ok: true, detail: `${n} tracked files` };
}

/**
 * The containers of this project's werk jobs that nothing needs any more: one-shots left behind, and job containers
 * whose job has no state or is done or rejected. Other projects' `werk-*` containers are not judged.
 */
export function orphanedContainers(names: string[], root: string, jobs: { issue: number; stage: string }[]): string[] {
  const prefix = `werk-${repoSlug(root)}-`;
  const stage = new Map(jobs.map((j) => [j.issue, j.stage]));
  return names.filter((name) => {
    const m = name.startsWith(prefix) ? /^(\d+)(-(?:intake|spec))?$/.exec(name.slice(prefix.length)) : null;
    if (!m) return false;
    const s = stage.get(Number(m[1]));
    return m[2] !== undefined || s === undefined || s === 'done' || s === 'rejected';
  });
}

/** The job networks (`werk-<repo>-<n>`) whose job has no state or is done or rejected. */
export function orphanedNetworks(names: string[], root: string, jobs: { issue: number; stage: string }[]): string[] {
  return orphanedContainers(names.filter((n) => !/-(intake|spec)$/.test(n)), root, jobs);
}

type Listed = { id?: string; name?: string; configuration?: { id?: string } }[];
const listedNames = (list: Listed): string[] => list.map((c) => c.configuration?.id ?? c.id ?? c.name).filter((n): n is string => typeof n === 'string');

/** A warning naming the orphaned containers and networks and the fix; null when there are none or `container list` does not answer. */
async function orphanCheck(container: string, root: string, env: NodeJS.ProcessEnv): Promise<Check | null> {
  let names: string[];
  try {
    names = listedNames(JSON.parse(await run(container, ['list', '--all', '--format', 'json'], { env })) as Listed);
  } catch {
    return null;
  }
  const jobs = new StateStore(root).all();
  const orphans = orphanedContainers(names, root, jobs);
  let networks: string[] = [];
  try {
    networks = orphanedNetworks(listedNames(JSON.parse(await run(container, ['network', 'list', '--format', 'json'], { env })) as Listed), root, jobs);
  } catch {
    // an older container without `network list` has no job networks to judge
  }
  if (!orphans.length && !networks.length) return null;
  const fixes = [...(orphans.length ? [`container delete --force ${orphans.join(' ')}`] : []), ...(networks.length ? [`container network delete ${networks.join(' ')}`] : [])];
  return { name: 'sandbox containers', ok: true, warn: true, detail: `orphaned: ${[...orphans, ...networks.map((n) => `network ${n}`)].join(', ')}; remove with: ${fixes.join('; ')}` };
}

const HOST_CREDENTIALS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'SSH_AUTH_SOCK'];

/** Checks for the sandboxes some profile uses; [] when none is. `env` is the environment `container` runs in and the variables are read from. */
export async function sandboxChecks(config: Config, root: string, env: NodeJS.ProcessEnv = process.env): Promise<Check[]> {
  const inUse = sandboxesInUse(config);
  if (!inUse.size) return [];
  const checks: Check[] = [];

  const container = which('container', env.PATH);
  let containerOk = false;
  if (!container) {
    checks.push({ name: 'container', ok: false, detail: 'container is not on PATH; install Apple container' });
  } else {
    try {
      await run(container, ['system', 'status'], { env });
      containerOk = true;
      checks.push({ name: 'container', ok: true, detail: 'container system running' });
    } catch {
      checks.push({ name: 'container', ok: false, detail: 'container system is not running; run: container system start' });
    }
  }

  for (const [name, profiles] of inUse) {
    const sandbox = config.sandboxes[name]!;
    const image = sandboxImage(name, sandbox, root);
    const problems: string[] = [];
    const warnings: string[] = [];
    if (!containerOk) problems.push('container unavailable');
    else {
      try {
        await run(container!, ['image', 'inspect', image], { env });
      } catch {
        problems.push(`image "${image}" not found; build it with: werk sandbox build ${name}`);
      }
    }
    const containerfile = resolve(root, sandbox.containerfile);
    if (!existsSync(containerfile)) problems.push(containerfileMissing(containerfile));
    for (const m of sandbox.mounts) if (!existsSync(m.path)) problems.push(`mount ${m.path} does not exist`);
    for (const v of sandbox.env) {
      if (!env[v]) warnings.push(`env ${v} is not set on the host`);
      if (HOST_CREDENTIALS.includes(v)) warnings.push(`env ${v} gives the sandboxed agent GitHub credentials; werk pushes from the host`);
    }
    const all = [...problems, ...warnings];
    if (problems.length) checks.push({ name: `sandbox ${name}`, ok: false, detail: all.join('; ') });
    else checks.push({ name: `sandbox ${name}`, ok: true, ...(warnings.length ? { warn: true } : {}), detail: [`image ${image} (profiles: ${profiles.join(', ')})`, ...warnings].join('; ') });
  }

  if (containerOk) {
    const orphans = await orphanCheck(container!, root, env);
    if (orphans) checks.push(orphans);
  }

  checks.push(tokenCheck(env));

  try {
    const out = await run('git', ['-C', root, 'ls-files', '-z'], { env: gitEnv() });
    checks.push(fileCountCheck(out.split('\0').filter(Boolean).length));
  } catch (e) {
    checks.push({ name: 'sandbox files', ok: false, detail: (e as Error).message.trim() });
  }

  const host = await hostListeners(env);
  if (!host.ok) checks.push({ name: 'host ports', ok: true, warn: true, detail: `could not list host services listening on all interfaces: ${host.reason}` });
  else {
    for (const l of host.listeners) {
      checks.push({ name: 'host port', ok: true, warn: true, detail: `${l.command} (pid ${l.pid}) listens on all interfaces on port ${l.ports.join(', ')}; a sandbox can reach it, bind it to 127.0.0.1` });
    }
  }
  return checks;
}

export async function doctor(root: string): Promise<Check[]> {
  let config: Config;
  try {
    config = loadConfig(root);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    // The rest of the environment can still be checked, so one doctor run names every failure.
    return [nodeCheck(), { name: 'config', ok: false, detail: e.message }, ...(await environmentChecks(root)).checks];
  }
  const checks: Check[] = [nodeCheck(), { name: 'config', ok: true, detail: '.werk/config.toml is valid' }];
  checks.push(...profileChecks(config, root), ...runCheck(config, root));

  const gateWord = firstWord(config.gate.command);
  checks.push(
    executable(gateWord, root)
      ? { name: 'gate', ok: true, detail: config.gate.command }
      : { name: 'gate', ok: false, detail: `${gateWord} is not on PATH or not an executable file in ${root}` },
  );
  checks.push(...reproCheck(config, root), ...mutationCheck(config, root), promptCheck(config, root), reviewerCheckCheck(config, root), flagCheck(config), conventionsCheck(config, root), holdCheck(config), routinesCheck(config, root));

  checks.push(...(await sandboxChecks(config, root)));

  if (config.source.kind === 'fixture') {
    checks.push(...modelSandboxChecks(config));
    return checks;
  }
  const source = config.source;
  const files = source.kind === 'files';

  checks.push(await attempt('runner', async () => resolveRunner(config).why));
  checks.push(...modelSandboxChecks(config));
  checks.push(...(await mergeChecks(config, root)));
  const needsGh = source.kind === 'github-project' || config.merge.via === 'pr';
  const env = await environmentChecks(root, { files, noRemoteOk: config.merge.via === 'local' && config.merge.push === 'none', needsGh, projectScope: source.kind === 'github-project' });
  checks.push(...env.checks);
  if (files) checks.push(issuesCheck(root));
  if (!env.ghReady || source.kind === 'files') return checks;

  const board = await resolveBoard(source, config.review.should === 'file');
  if (board.ids) {
    writeBoardCache(root, board.ids);
    checks.push({ name: 'board', ok: true, detail: `project ${source.owner}/${source.number}, field "${source.status_field}", every status maps to an option${config.review.should === 'file' ? ' and backlog too' : ''}` });
  } else {
    checks.push(...board.problems.map((p) => ({ name: 'board', ok: false, detail: p })));
  }
  return checks;
}
