// Commands on top of the state machine: performs effects, renders prompts,
// builds actions. Every board, git and PR call goes through the ports.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, type WriteStream } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { agentInJobContainer, buildSandbox, type Config, ConfigError, type Profile, profileFor, usesSandbox } from './config.js';
import { firstWord, openOverwriteNoFollow, readFileNoFollow, run, which, writeFileNoFollow } from './exec.js';
import { FixtureGit, FixtureProposals, FixtureSource, FixtureWorktrees } from './fixture.js';
import { BaseBranchError, GitHubProposals, GitWorktrees, gitEnv, LocalGit, UnsafeGitConfigError, WtWorktrees } from './git.js';
import { FilesSource } from './files.js';
import { GitHubSource } from './github.js';
import { actionKey, clock, Journal, type JournalEntry, type JournalEvent, runningActions, startedSinceClaim } from './journal.js';
import { type Effect, type Event, FINDING_WINDOW, isAdvisory, normaliseFiles, prClosedReason, TransitionError, transition, unposted } from './machine.js';
import { BaseDivergedError, BaseMovedError, LandWaitError, MergeRefusedError, type Git, type Proposals, type Source, type Worktrees } from './ports.js';
import { data, findTemplate, renderTemplate } from './prompts.js';
import { MutationResult, parseResult, parseRoutineResult, type ReviewFinding, type ReviewResult, resultJsonSchema } from './results.js';
import { type AttemptRecord, attemptRunning, ContextFailure, dueOrder, earlierIssues, fileProposals, filedBy, type FilingDeps, isDue, lastAttempt, lastOutcome, loadRoutines, planFiling, readAttempt, type Routine, routinePrompt, routineProfile, runningAttempt, runContext, runRoutineCommand, type Skipped, writeAttempt } from './routines.js';
import { holdGlobs, intakeFlagsLine, mergePolicy, reviewerProfile, routeReviewers, werkMerges } from './routing.js';
import { claudeConfigDir, commandExecArgs, closeAllProxies, containerBin, containerName, ensureOwnDir, envFilePath, readyJobContainer, removeJobSandbox, SandboxRefusal, verifyDir } from './sandbox.js';
import { EXCHANGE_DIR, StateStore, withPidLock } from './state.js';
import { clean } from './stream.js';
import { findTranscripts, parseUsageFile, transcriptUsage, type Usage } from './usage.js';
import type { RoutineStat } from './stats.js';
import { type ActionStage, isIssue, isRoutine, type Subject, subjectKey } from './subject.js';
import { type Feedback, isActive, type Issue, issueRef, type Job, newJob, returnKind, STAGE_KIND, type Stage, type Status, statusFor } from './types.js';

/** Kept here for callers: the decision lives in routing.ts, where the views can reach it. */
export { werkMerges };

/** A problem with the request or the agent's result: exit 2, state unchanged. */
export class UsageError extends Error {}

export interface Ctx {
  root: string;
  config: Config;
  store: StateStore;
  journal: Journal;
  source: Source;
  worktrees: Worktrees;
  git: Git;
  proposals: Proposals;
  runner: string;
  /** Every routine, project and built-in, on or off, sorted by name. */
  routines: Routine[];
}

/** `routines`: for a test; else the project's and the built-ins are loaded, and a bad one is a ConfigError. */
export function makeCtx(root: string, config: Config, routines: Routine[] = loadRoutines(root, config)): Ctx {
  const store = new StateStore(root, (n) => issueRef(config.source, n));
  const journal = new Journal(root);
  if (config.source.kind === 'fixture') {
    const dir = resolve(root, config.source.dir);
    return { root, config, store, journal, source: new FixtureSource(dir), worktrees: new FixtureWorktrees(dir), git: new FixtureGit(dir), proposals: new FixtureProposals(dir, { cancelledChecks: config.merge.cancelled_checks }), runner: 'fixture', routines };
  }
  const git = new LocalGit(root, { via: config.merge.via, push: config.merge.push });
  const proposals = new GitHubProposals(root, git, { cancelledChecks: config.merge.cancelled_checks });
  const runner = resolveRunner(config);
  const baseRef = () => git.diffBase();
  const fetchBase = () => git.fetchBase();
  const worktrees = runner.worktrees === 'wt' ? new WtWorktrees(root, baseRef, fetchBase) : new GitWorktrees(root, baseRef, fetchBase);
  return { root, config, store, journal, source: config.source.kind === 'files' ? new FilesSource(root) : new GitHubSource(root, config.source), worktrees, git, proposals, runner: runner.name, routines };
}

export interface RunnerChoice {
  name: 'plain';
  worktrees: 'wt' | 'git';
  why: string;
}

/** Worktrees through `wt` when it is on PATH, else `git worktree add`; "auto" and "plain" mean the same. */
export function resolveRunner(config: Pick<Config, 'runner'>, path = process.env.PATH): RunnerChoice {
  const wt = which('wt', path) !== null;
  return {
    name: 'plain',
    worktrees: wt ? 'wt' : 'git',
    why: `${config.runner === 'auto' ? 'auto → ' : ''}plain, ${wt ? 'wt on PATH' : 'wt not on PATH, git worktree'}`,
  };
}

// ── transitions ────────────────────────────────────────────────────────────

/** Keeps the worktree's .werk-job/ out of every commit, through the repo's shared info/exclude. */
export async function excludeExchangeDir(worktree: string): Promise<void> {
  let common: string;
  try {
    common = (await run('git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { env: gitEnv() })).trim();
  } catch {
    return; // not a git worktree (fixture)
  }
  const exclude = join(common, 'info', 'exclude');
  const line = `/${EXCHANGE_DIR}/`;
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (current.split('\n').includes(line)) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
}

/** The ref a person or GitHub sees for an issue of this project's source: `W-12` or `#12`. */
function ref(ctx: Pick<Ctx, 'config'>, n: number): string {
  return issueRef(ctx.config.source, n);
}

/** The PR body: the agent's text and, last, `Closes #n` (GitHub closes the issue on merge) or, for the files source, `werk: W-n <title>`, which closes nothing. */
async function prBody(ctx: Ctx, job: Job): Promise<string> {
  const text = job.prText!.pr_body.trimEnd();
  if (ctx.config.source.kind !== 'files') return `${text}\n\nCloses #${job.issue}`;
  return `${text}\n\nwerk: ${ref(ctx, job.issue)} ${(await ctx.source.get(job.issue)).title}`;
}

/** One line: runs of whitespace and control characters become one space. */
function oneLine(s: string): string {
  return s.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
}

/** The trailer block of a landed commit (`git interpret-trailers` format): the issue, the gated head, the agent reviewers that approved and, when `werk approve` released this gated commit, the approver. Agents never get `Reviewed-by:`, which names a person. */
export function landTrailers(config: Config, job: Job): string {
  const lines = [`Werk-Issue: ${issueRef(config.source, job.issue)}`, `Werk-Gate: pass ${job.gated!.head}`];
  for (const r of config.reviewers) {
    if (!r.agent || job.review.verdicts[r.name] !== 'approve') continue;
    const profile = reviewerProfile(r, job.intake);
    lines.push(`Werk-Agent-Reviewed-by: ${r.name} (${oneLine(profileFor(config, profile).model ?? profile)})`);
  }
  if (job.approval && job.approval.head === job.gated!.head) lines.push(`Approved-by: ${oneLine(job.approval.by)}`);
  return lines.join('\n');
}

/** Whether the base is fetched from a remote: not with a local merge that pushes nothing. */
function fetchesBase(ctx: Pick<Ctx, 'config'>): boolean {
  return ctx.config.merge.via !== 'local' || ctx.config.merge.push === 'main';
}

/** The start of the rebase instruction in a return prompt: with the fetch, or without when the base is local. */
function rebaseOnto(ctx: Pick<Ctx, 'config'>, fetch: string): string {
  return fetchesBase(ctx) ? `${fetch}, rebase` : 'Rebase';
}

function fetchThen(ctx: Pick<Ctx, 'config'>): string {
  return fetchesBase(ctx) ? ' run `git fetch origin`, then' : '';
}

/** What `update-checkout` came to: the forge's answer, and `after_update` when `merge.after_update` ran (`ok` or why it failed). */
type CheckoutOutcome = { reason?: string; branch: string; after_update?: string; commit?: string };

/** How long `merge.after_update` may run. */
const AFTER_UPDATE_TIMEOUT_MS = 10 * 60e3;

/** Runs one effect; `file-issue` returns the number of the issue it opened, `update-checkout` its outcome. */
async function perform(ctx: Ctx, job: Job, e: Effect): Promise<number | CheckoutOutcome | void> {
  const n = job.issue;
  switch (e.type) {
    case 'comment':
      return ctx.source.comment(n, e.body);
    case 'write-spec':
      writeFileNoFollow(join(ctx.store.jobDir(n), 'spec.md'), e.markdown);
      return;
    case 'create-worktree': {
      const w = await ctx.worktrees.create(job.branch!, n);
      job.worktree = w.path;
      await excludeExchangeDir(w.path);
      return;
    }
    case 'push':
      return ctx.proposals.push(job.worktree!, job.branch!);
    case 'create-pr':
      job.pr = await ctx.proposals.createDraftPr(job.worktree!, job.branch!, job.prText!.pr_title, await prBody(ctx, job));
      return;
    case 'update-pr':
      return ctx.proposals.updatePr(job.pr!.number, job.prText!.pr_title, await prBody(ctx, job));
    case 'pr-ready':
      return ctx.proposals.markReady(job.pr!.number);
    case 'pr-comment':
      return ctx.proposals.commentPr(job.pr!.number, e.body);
    case 'file-issue':
      return ctx.source.fileIssue(e.title, e.body);
    case 'merge':
      return ctx.proposals.merge(job.pr!.number, job.gated!.head, `${await prBody(ctx, job)}\n\n${landTrailers(ctx.config, job)}`);
    case 'land': {
      // One landing at a time per repo, whichever process runs it.
      const message = `${job.prText!.pr_title}\n\n${await prBody(ctx, job)}\n\n${landTrailers(ctx.config, job)}`;
      const { commit } = await withPidLock(join(ctx.root, '.werk', 'state', 'land.lock'), 30_000, 'another werk process is landing a job', () => ctx.git.land(job.gated!, message));
      return { branch: await ctx.git.defaultBranch(), commit };
    }
    case 'remove-sandbox':
      for (const w of await removeJobSandbox(ctx.root, { issue: n })) console.error(`werk: warning: ${ref(ctx, n)}: ${w}`);
      return;
    case 'remove-worktree':
      await ctx.worktrees.remove(e.path, e.branch, { dryRun: false, deleteBranch: true });
      return;
    case 'update-checkout': {
      const r = await ctx.git.updateCheckout(ctx.config.merge.via === 'local' ? job.gated?.base : undefined);
      if (r.reason) console.error(`werk: warning: ${ref(ctx, n)}: main checkout not updated: ${r.reason}`);
      const command = ctx.config.merge.after_update;
      if (r.reason || !r.moved || !command) return { branch: r.branch, ...(r.reason ? { reason: r.reason } : {}) };
      const after_update = await runAfterUpdate(ctx, n, command);
      if (after_update !== 'ok') console.error(`werk: warning: ${ref(ctx, n)}: after-update command failed: ${after_update}`);
      return { branch: r.branch, after_update };
    }
  }
}

/** The base branch's name for the texts that name it: only a local merge shows it (`waitingFor`); a PR names no branch. `undefined` also when no base branch is found, so the texts say `the base branch`; any other error propagates. */
export async function localBase(ctx: Pick<Ctx, 'config' | 'git'>): Promise<string | undefined> {
  if (ctx.config.merge.via !== 'local') return undefined;
  try {
    return await ctx.git.defaultBranch();
  } catch (e) {
    if (e instanceof BaseBranchError) return undefined;
    throw e;
  }
}

export function stickyBody(config: Config, job: Job, jobs: Job[] = [], base?: string): string {
  const parts = [`stage: \`${job.stage}\``];
  parts.push(`gate attempts ${job.counters.gate_attempts}/${config.limits.gate_attempts}`);
  parts.push(`review rounds ${job.counters.review_rounds}/${config.limits.review_rounds}`);
  if (job.pr) parts.push(`PR: ${job.pr.url}`);
  const waits = waitingFor(job, config, jobs, base);
  return `<!-- werk:sticky -->\n**werk** · ${parts.join(' · ')}${waits ? `\n\nWaiting for: ${waits}` : ''}`;
}

/** Runs `merge.after_update` on the host in the main checkout; `ok`, or the reason it failed. Never throws. */
async function runAfterUpdate(ctx: Ctx, n: number, command: string): Promise<string> {
  try {
    const dir = ctx.store.jobDir(n);
    mkdirSync(dir, { recursive: true });
    const logFile = join(dir, 'after-update.log');
    const { code, signal, timedOut } = await runShell(command, ctx.root, AFTER_UPDATE_TIMEOUT_MS, logFile, { WERK_ISSUE: String(n) }, 'after-update command');
    if (code === 0 && !timedOut) return 'ok';
    if (timedOut) return afterUpdateReason(`timed out after ${AFTER_UPDATE_TIMEOUT_MS / 1000}s`);
    const first = readFileNoFollow(logFile).split('\n').map((l) => clean(l).trim()).find((l) => l);
    return afterUpdateReason(first ?? (signal ? `killed by ${signal}` : `exit code ${code}`));
  } catch (e) {
    return afterUpdateReason(((e as Error).message ?? String(e)).split('\n')[0] ?? '') || 'error';
  }
}

/** A failure reason for stderr and the journal: control characters removed, at most 200 characters. */
function afterUpdateReason(text: string): string {
  const t = clean(text).trim();
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

function effectEntry(ctx: Ctx, job: Job, e: Effect, done?: number | CheckoutOutcome | void): Extract<JournalEvent, { kind: 'effect' }> {
  switch (e.type) {
    case 'create-worktree':
      return { kind: 'effect', effect: e.type, path: job.worktree!, branch: job.branch! };
    case 'remove-worktree':
      return { kind: 'effect', effect: e.type, path: e.path, ...(e.branch ? { branch: e.branch } : {}) };
    case 'push':
      return { kind: 'effect', effect: e.type, branch: job.branch! };
    case 'write-spec':
      return { kind: 'effect', effect: e.type, path: join(ctx.store.jobDir(job.issue), 'spec.md') };
    case 'create-pr':
    case 'update-pr':
    case 'pr-ready':
    case 'merge':
      return { kind: 'effect', effect: e.type, pr: job.pr! };
    case 'pr-comment':
      return { kind: 'effect', effect: e.type, pr: job.pr!, reviewer: e.reviewer, verdict: e.verdict, findings: e.findings };
    case 'file-issue':
      return { kind: 'effect', effect: e.type, reviewer: e.reviewer, ...(typeof done === 'number' ? { filed: done } : {}) };
    case 'land': {
      const r = done && typeof done === 'object' ? done : undefined;
      return { kind: 'effect', effect: e.type, ...(r?.commit ? { commit: r.commit } : {}), ...(r ? { branch: r.branch } : {}) };
    }
    case 'update-checkout': {
      const r = done && typeof done === 'object' ? done : undefined;
      return { kind: 'effect', effect: e.type, ...(r ? { branch: r.branch } : {}), ...(r?.reason ? { reason: r.reason } : {}), ...(r?.after_update !== undefined ? { after_update: r.after_update } : {}) };
    }
    case 'comment':
    case 'remove-sandbox':
      return { kind: 'effect', effect: e.type };
  }
}

/** A job that blocks another: its number and the files of the other job it overlaps. */
export interface Blocker {
  issue: number;
  files: string[];
}

/**
 * The jobs that keep `job` from starting its build: other jobs that entered build (have a worktree), are not done or rejected, are not held
 * themselves, and share a file with `job`. Ascending by issue; a job without files has none.
 */
export function blockersOf(job: Pick<Job, 'issue' | 'files'>, jobs: Job[]): Blocker[] {
  const mine = job.files ?? [];
  if (!mine.length) return [];
  return jobs
    .filter((j) => j.issue !== job.issue && j.worktree && !j.held && j.stage !== 'done' && j.stage !== 'rejected')
    .map((j) => ({ issue: j.issue, files: (j.files ?? []).filter((f) => mine.includes(f)).sort() }))
    .filter((b) => b.files.length > 0)
    .sort((a, b) => a.issue - b.issue);
}

/** Whether a job about to enter build for the first time with these files must be held. */
function mustHold(ctx: Ctx, job: Pick<Job, 'issue' | 'files'>): boolean {
  return ctx.config.limits.serialize_overlapping && blockersOf(job, ctx.store.all()).length > 0;
}

/** Journals a `waiting` entry for a held job when its blockers differ from its last journal entry. */
function noteHeld(ctx: Ctx, job: Job): void {
  const blockers = blockersOf(job, ctx.store.all());
  if (!blockers.length) return;
  const on = blockers.map((b) => b.issue);
  const files = [...new Set(blockers.flatMap((b) => b.files))].sort();
  const last = ctx.journal.read().findLast((e) => e.issue === job.issue);
  const same = last?.kind === 'waiting' && last.on.join() === on.join() && (last.files ?? []).join() === files.join() && last.error === undefined && last.awaiting_review === undefined;
  if (!same) ctx.journal.append({ issue: job.issue }, { kind: 'waiting', on, files });
}

/** The usage error for a command that needs a build that has not started. */
function heldMessage(ctx: Ctx, job: Job, what: string): string {
  return `issue ${ref(ctx, job.issue)} is held: its build has not started and ${what}; ${waitingFor(job, ctx.config, ctx.store.all())}`;
}

/** A failure inside `advance()`: `stateChanged` says whether the job was already saved in its new stage. The original message comes first. */
export class EffectError extends Error {
  constructor(
    message: string,
    readonly stateChanged: boolean,
    override readonly cause: unknown,
  ) {
    super(message);
  }
}

function wrapFailure(e: unknown, ctx: Ctx, job: Job, next: Job, stateChanged: boolean): unknown {
  if (e instanceof UsageError || e instanceof TransitionError) return e;
  const message = (e as Error).message ?? String(e);
  const where = stateChanged
    ? `issue ${ref(ctx, job.issue)} already moved to ${next.stage}: do not report it again; the board status and sticky comment are set again at its next transition`
    : `issue ${ref(ctx, job.issue)} is still in ${job.stage}: nothing was saved, so running the same command again retries it (effects that already ran run again)`;
  return new EffectError(`${message}; ${where}`, stateChanged, e);
}

export async function advance(ctx: Ctx, job: Job, event: Event): Promise<Job> {
  const { job: next, effects } = transition(job, event, ctx.config);
  try {
    for (const e of effects) {
      const done = await perform(ctx, next, e);
      ctx.journal.append({ issue: next.issue }, effectEntry(ctx, next, e, done));
    }
    if (next.stage !== job.stage) {
      // A resume keeps a result written after the job entered needs-human.
      const since = event.type === 'resume' && job.updated ? Date.parse(job.updated) : NaN;
      ctx.store.clearResults(next.issue, next.stage, next.worktree, Number.isNaN(since) ? undefined : since);
    }
    if (next.stage === 'review' && next.review.pending === null) {
      const needs = (f: (r: (typeof ctx.config.reviewers)[number]) => boolean) => ctx.config.reviewers.some(f);
      const labels = needs((r) => r.labels.length > 0) ? (await ctx.source.get(next.issue)).labels : [];
      const lines = needs((r) => r.min_diff_lines !== undefined) ? await ctx.git.changedLines(next.worktree!) : 0;
      next.review.pending = routeReviewers(ctx.config, next.intake, await ctx.git.changedFiles(next.worktree!), { labels, lines });
    }
    next.updated = new Date().toISOString();
    ctx.store.save(next);
  } catch (e) {
    throw wrapFailure(e, ctx, job, next, false);
  }
  try {
    ctx.journal.append({ issue: next.issue }, {
      kind: 'transition',
      from: job.stage,
      to: next.stage,
      event: event.type,
      ...(next.reason ? { reason: next.reason } : {}),
      ...(next.stage === 'review' && next.review.pending ? { reviewers: next.review.pending } : {}),
    });
    await ctx.source.setStatus(next.issue, statusFor(next.stage));
    await ctx.source.upsertSticky(next.issue, stickyBody(ctx.config, next, ctx.store.all(), await localBase(ctx)));
  } catch (e) {
    throw wrapFailure(e, ctx, job, next, true);
  }
  return next;
}

// ── actions ────────────────────────────────────────────────────────────────

/** The issue number of a subject the engine's job code can act on; a routine has no job until routines are defined (#264). */
export function issueOf(s: Subject): number {
  if ('routine' in s) throw new UsageError(`no routine "${s.routine}"`);
  return s.issue;
}

export interface AgentSpec {
  profile: string;
  model?: string;
  command?: string;
  resume?: string;
  /** The `[sandboxes.<name>]` the profile runs in, a command profile or a model profile; `werk run` and `werk agent` run it, in a container (a model profile needs `[run] model_command`). */
  sandbox?: string;
}

export interface Action {
  /** What the action is about: a job's issue, or a routine. */
  subject: Subject;
  stage: ActionStage;
  kind: 'agent' | 'exec';
  reviewer?: string;
  /** A review action of an advisory reviewer: its findings comment on the PR and never block. */
  advisory?: true;
  agent?: AgentSpec;
  command?: string;
  worktree: string | null;
  /** Working directory for the agent or command: the worktree, else the main checkout. */
  cwd: string;
  prompt_file?: string;
  result_file?: string;
  session: string | null;
  /** Why this stage runs again: what returned the job. Null on a first run. A driver that continues an agent says it in the brief (`continueBrief`). */
  return: 'gate' | 'review' | 'conflict' | 'behind' | 'carried' | 'round' | 'rebased' | 'repro' | 'mutation' | 'answer' | null;
  /** For an `answer` return: what the person said to the builder's question. */
  answer?: string;
  runner: string;
}

const RETURN_WHY: Record<NonNullable<Action['return']>, string> = {
  gate: 'your work failed the check; werk removed your previous result file, so write it again when you are done',
  review: 'reviewers asked for changes, or for their should findings to be fixed; werk removed your previous result file, so write it again when you are done',
  conflict: 'the pull request conflicts with the base branch and needs a rebase; werk removed your previous result file, so write it again when you are done',
  behind: 'the base branch moved since your branch last passed the check; rebase onto it and run the check again; werk removed your previous result file, so write it again when you are done',
  carried: 'your branch carries another unfinished job\'s commits and needs a rebase onto the base branch without them; werk removed your previous result file, so write it again when you are done',
  repro: 'the check passed, but no test you added or changed fails without your change; werk removed your previous result file, so write it again when you are done',
  mutation: 'the check passed, but mutants of lines you changed survived the tests; werk removed your previous result file, so write it again when you are done',
  rebased: 'werk rebased the branch onto the moved base branch since your last review; no builder changed it. werk removed your previous result file, so check that the change still holds on top of the new base and write the result file again, even if your verdict is unchanged',
  answer: 'you stopped with a question and a person answered it',
  round: 'the builder changed the branch since your last review; werk removed your previous result file, so review the current diff and write the result file again, even if your verdict is unchanged',
};

/** The brief for a fresh agent. */
export function freshBrief(a: Pick<Action, 'prompt_file' | 'cwd'>): string {
  return `Read \`${a.prompt_file}\` and follow it. Work in \`${a.cwd}\`.`;
}

/** The brief for continuing an earlier agent: the fresh brief, plus why the prompt file changed when the action is a return. */
export function continueBrief(a: Pick<Action, 'prompt_file' | 'cwd' | 'return'>): string {
  if (a.return === null) return freshBrief(a);
  return `${freshBrief(a)} The prompt file changed since your last turn: ${RETURN_WHY[a.return]}. Read it again and work from it, not from your earlier answer.`;
}

export function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

function fill(line: string, vars: Record<string, string>): string {
  return line.replace(/\{(\w+)\}/g, (m, key: string) => (key in vars ? shellQuote(vars[key]!) : m));
}

export function agentSpec(name: string, p: Profile, vars: Record<string, string>, session: string | null): AgentSpec {
  if (p.model !== undefined) return { profile: name, model: p.model, ...(p.sandbox !== undefined ? { sandbox: p.sandbox } : {}) };
  const spec: AgentSpec = { profile: name, command: fill(p.command!, vars), ...(p.sandbox !== undefined ? { sandbox: p.sandbox } : {}) };
  if (p.resume && session) spec.resume = fill(p.resume, { ...vars, session });
  return spec;
}

/**
 * The command line `werk run` runs a model profile with: `[run] model_command`, and its resume form for a session.
 * `{session}` in `model_command` is `fresh.session` (the id werk generated), in `model_resume` the session to continue;
 * `{brief}` is the prompt sent as the agent's first message: `fresh.brief`, `continued` for the resume form.
 */
export function modelCommand(
  run: Pick<Config['run'], 'model_command' | 'model_resume'>,
  model: string,
  vars: Record<string, string>,
  session: string | null,
  briefs: { fresh?: { session: string; brief: string }; continued?: string } = {},
): { command: string; resume?: string } | null {
  if (run.model_command === undefined) return null;
  const all = { ...vars, model };
  const spec: { command: string; resume?: string } = { command: fill(run.model_command, { ...all, ...(briefs.fresh ? { session: briefs.fresh.session, brief: briefs.fresh.brief } : {}) }) };
  if (run.model_resume && session) spec.resume = fill(run.model_resume, { ...all, session, ...(briefs.continued !== undefined ? { brief: briefs.continued } : {}) });
  return spec;
}

function issueData(source: { kind: string }, issue: Issue): string {
  const head = `${issueRef(source, issue.number)} ${issue.title}\nauthor: ${issue.author}\nlabels: ${issue.labels.join(', ') || '(none)'}`;
  const comments = issue.comments.map((c) => data('comment', `author: ${c.author}\n\n${c.body}`)).join('\n\n');
  return data('issue', `${head}\n\n${issue.body}`) + (comments ? `\n\nComments on the issue:\n\n${comments}` : '');
}

/** The intake prompt's list of other open issues and werk's jobs, as one data tag. */
export function othersData(issue: number, open: { number: number; title: string; status: Status | null }[], jobs: Job[], claimedTitle: (n: number) => string | undefined, source: { kind: string } = { kind: 'github-project' }): string {
  const r = (n: number) => issueRef(source, n);
  const lines: string[] = [];
  for (const o of open) {
    if (o.number === issue || o.status === 'done' || o.status === 'rejected') continue;
    lines.push(`${r(o.number)} [${o.status ?? '-'}] ${o.title}`);
  }
  const titles = new Map(open.map((o) => [o.number, o.title]));
  for (const j of jobs) {
    if (j.issue === issue || j.stage === 'done' || j.stage === 'rejected' || j.stage === 'ready') continue;
    const title = titles.get(j.issue) ?? claimedTitle(j.issue) ?? '(title unknown)';
    lines.push(`${r(j.issue)} ${title} — stage ${j.stage}${j.branch ? `, branch ${j.branch}` : ''}${j.pr ? `, PR #${j.pr.number}${j.prText?.pr_title ? ` "${j.prText.pr_title}"` : ''}` : ''}`);
  }
  return data('open-issues', lines.length ? lines.join('\n') : '(none)');
}

function skillsLine(skills: string[]): string {
  return skills.length ? `Use these skills: ${skills.map((s) => `\`${s}\``).join(', ')}.` : '';
}

/** The prompt section naming the project's conventions files; paths only, the agent reads them. '' when none. */
export function conventionsBlock(paths: string[], role: 'build' | 'review'): string {
  if (!paths.length) return '';
  const files = paths.map((p) => `\`${p}\``).join(', ');
  const rest =
    role === 'build'
      ? 'Read them before you change anything, and follow them. The spec decides what to build; these files decide how, unless the spec says otherwise.'
      : 'Read them before you review, and check the change against them. A finding about a broken convention names the file and the rule it breaks (quoted or closely paraphrased) in its `summary`.';
  return `## Conventions\n\nThis project writes down its conventions in these files (paths in the worktree): ${files}. ${rest}`;
}

function tail(text: string, lines: number): string {
  const all = text.split('\n');
  return all.length > lines ? `[… ${all.length - lines} earlier lines cut]\n${all.slice(-lines).join('\n')}` : text;
}

/** The text of one non-answer feedback; `commits` is the already-rendered commits block, so an answer carrying a prior shows it once. */
async function feedbackText(ctx: Ctx, job: Job, f: Exclude<Feedback, { kind: 'answer' }>, commits: string): Promise<string> {
  if (f.kind === 'gate') {
    const log = join(ctx.store.jobDir(job.issue), 'gate.log');
    return `This is a return: your earlier work failed the check. Fix it. The end of the check's output (full log: ${log}):\n\n${data('gate-log', tail(f.log, 200))}\n\nCommits so far on the branch:\n\n${commits}`;
  }
  if (f.kind === 'conflict') {
    const base = await ctx.git.diffBase();
    return `This is a return: the pull request is ready but conflicts with \`${base}\`, which moved on. Run \`git fetch origin\`, rebase the branch onto \`${base}\`, and resolve each conflict so both sides' intent survives. Run the check again and commit. The PR text stays unless the change itself changed.\n\nCommits so far on the branch:\n\n${commits}\n\nLast step, once the branch is rebased, the check passes and everything is committed: werk removed your previous result file, so write the result file again as described under Result below, with \`verdict\` \`done\` and the same \`pr_title\` and \`pr_body\` as before unless the change itself changed, then stop.`;
  }
  if (f.kind === 'behind') {
    const base = await ctx.git.diffBase();
    return `This is a return: the pull request was approved, but \`${base}\` moved on since the check last ran on this branch, and werk only merges a branch that contains \`${base}\`. ${rebaseOnto(ctx, 'Run `git fetch origin`')} the branch onto \`${base}\`, and resolve any conflicts so both sides' intent survives. Run the check again and commit. The PR text stays unless the change itself changed.\n\nCommits so far on the branch:\n\n${commits}\n\nLast step, once the branch is rebased, the check passes and everything is committed: werk removed your previous result file, so write the result file again as described under Result below, with \`verdict\` \`done\` and the same \`pr_title\` and \`pr_body\` as before unless the change itself changed, then stop.`;
  }
  if (f.kind === 'carried') {
    const base = await ctx.git.diffBase();
    const jobs = f.jobs.map((c) => `- ${ref(ctx, c.issue)} (\`${c.branch}\`)`).join('\n');
    const first = f.jobs[0]!;
    return `This is a return: the check passed, but the branch contains commits from other werk jobs' branches, which werk would merge without their own review:\n\n${jobs}\n\nRebase so the branch holds only this job's commits on top of \`${base}\`:${fetchThen(ctx)} e.g. \`git rebase --onto ${base} ${first.branch}\`, or drop their commits. Run the check again. If this job's work cannot stand without theirs, set \`verdict\` to \`blocked\` and say in \`message\` that the issue should \`Depends on ${ctx.config.source.kind === 'files' ? 'W-N' : '#N'}\` for each of them.\n\nCommits so far on the branch:\n\n${commits}\n\nLast step, once the branch is rebased and the check passes: werk removed your previous result file, so write the result file again as described under Result below, then stop. Use \`verdict\` \`done\` with the same \`pr_title\` and \`pr_body\` as before unless the change itself changed, or \`blocked\` as described above when this job's work cannot stand without the other jobs'.`;
  }
  if (f.kind === 'repro') {
    const log = f.log ? `\n\nThe end of the output of that run (full log: ${join(ctx.store.jobDir(job.issue), 'repro.log')}):\n\n${data('repro-log', tail(f.log, 200))}` : '';
    return `This is a return: the check passed, but werk found no test that fails without your change. ${f.reason}. werk runs \`${ctx.config.verify.repro}\` on the base commit with the branch's test files (\`verify.tests\`) in place and expects it to fail. Add or change a test that fails without your change and passes with it. Do not change the code under test to make that happen.${log}\n\nCommits so far on the branch:\n\n${commits}`;
  }
  if (f.kind === 'mutation') {
    const shown = f.survived.slice(0, 50).map((s) => `- ${s.file}:${s.line}: ${s.description}`);
    if (f.survived.length > 50) shown.push(`… and ${f.survived.length - 50} more`);
    const log = f.log ? `\n\nThe end of the output of that run (full log: ${join(ctx.store.jobDir(job.issue), 'mutation.log')}):\n\n${data('mutation-log', tail(f.log, 200))}` : '';
    return `This is a return: the check passed, but these mutants of lines the branch changed survived the tests. werk runs \`${ctx.config.verify.mutation}\` on the changed lines; each mutant below is a small change to your code that no test noticed:\n\n${data('mutants', shown.join('\n'))}\n\nAdd or tighten tests so each one fails: a test that passes with the mutant does not pin the behaviour. Do not change the code under test just to kill a mutant, unless the mutant shows the code is wrong.${log}\n\nCommits so far on the branch:\n\n${commits}`;
  }
  // A rebased job is in the gate, never in build: a gate failure replaces `rebased` with `gate`.
  if (f.kind === 'rebased') return '';
  const list = f.findings.map((x) => `- [${x.severity}] ${x.file ? `${x.file}:${x.line} ` : ''}(${x.reviewer}): ${x.summary}`).join('\n');
  if (f.should) {
    return `This is a return: the reviewers approved, and this project fixes their \`should\` findings before merging (\`review.should = "fix"\`). Fix each finding below; leave one only when fixing it would make the change wrong, and say why in the PR body.\n\n${data('findings', list)}\n\nCommits so far on the branch:\n\n${commits}`;
  }
  return `This is a return: reviewers asked for changes. Fix every \`must\` finding; fix \`should\` findings where cheap.\n\n${data('findings', list)}\n\nCommits so far on the branch:\n\n${commits}`;
}

async function buildFeedback(ctx: Ctx, job: Job): Promise<string> {
  const f = job.feedback;
  if (!f) return '';
  const commits = data('commits', (await ctx.git.log(job.worktree!)) || '(none)');
  if (f.kind !== 'answer') return feedbackText(ctx, job, f, commits);
  const head = `This is a return: you stopped with a question, and a person answered it. Continue from where you stopped.\n\nYour question:\n\n${data('question', f.question)}\n\nThe answer: ${f.answer}`;
  if (!f.prior) return `${head}\n\nCommits so far on the branch:\n\n${commits}`;
  return `${head}\n\nWhat you were working from when you stopped:\n\n${await feedbackText(ctx, job, f.prior, commits)}`;
}

function readSpec(ctx: Ctx, job: Job): string {
  const p = join(ctx.store.jobDir(job.issue), 'spec.md');
  // lstat, not exists: a dangling link is an entry, and reading it is refused with an error naming the path.
  return data('spec', lstatSync(p, { throwIfNoEntry: false }) ? readFileNoFollow(p) : '(no spec)');
}

/** The review prompt's section on test files that existed on the base and that the branch modified or deleted; empty when there are none, else ending in a blank line so the placeholder sits directly before the next heading. */
async function testChangesSection(ctx: Ctx, cwd: string, diffBase: string): Promise<string> {
  const globs = ctx.config.verify.tests;
  const changed = (await ctx.git.changedStatus(cwd, diffBase)).filter((c) => c.status !== 'A' && globs.some((g) => matchesGlob(c.file, g)));
  if (!changed.length) return '';
  const list = changed.map((c) => (c.status === 'D' ? `- \`${c.file}\` (deleted)` : `- \`${c.file}\` (modified): \`git -C ${shellQuote(cwd)} diff ${diffBase}...HEAD -- ${shellQuote(c.file)}\``)).join('\n');
  return `## Changes to existing tests\n\nThis branch modifies or deletes test files that existed before it. Read each diff on its own: a removed or weakened assertion, a newly skipped test or a deleted test is a \`must\` finding unless the spec asks for it.\n\n${list}\n\n`;
}

/** What `next` knows about running agents: the journal, and the result files of the actions the caller says it runs. */
interface Running {
  entries: JournalEntry[];
  /** `actionKey`s the journal says are running. */
  journal: ReadonlySet<string>;
  /** Result files of the actions the caller runs. */
  files?: ReadonlySet<string>;
}

/** An agent's prompt path holds something that is not a regular file, and the action ran before: `next` gives it up. */
class PromptGivenUp extends Error {
  constructor(
    readonly stage: Stage,
    readonly reviewer: string | undefined,
    readonly promptFile: string,
  ) {
    super(`${promptFile} is not a regular file`);
  }
}

/**
 * Writes an agent action's prompt, unless the action is running (the journal says so, or the caller does): then the file stays as it is.
 * An action the caller runs (`running.files`) keeps its prompt whatever it is; the caller's report handles it. An action running only per the
 * journal, or one that ran before, whose prompt path is not a regular file is given up (`PromptGivenUp`), not replaced.
 */
function writePrompt(running: Running, job: Job, stage: Stage, reviewer: string | undefined, prompt_file: string, result_file: string, prompt: string): void {
  if (running.files?.has(result_file)) return;
  if (running.journal.has(actionKey({ issue: job.issue }, stage, reviewer))) {
    const at = lstatSync(prompt_file, { throwIfNoEntry: false });
    if (at && !at.isFile()) throw new PromptGivenUp(stage, reviewer, prompt_file);
    return;
  }
  if (startedSinceClaim(running.entries, { issue: job.issue }, stage, reviewer)) {
    const at = lstatSync(prompt_file, { throwIfNoEntry: false });
    if (at && !at.isFile()) throw new PromptGivenUp(stage, reviewer, prompt_file);
  }
  writeFileNoFollow(prompt_file, prompt);
}

/**
 * `running`: what `next` read from the journal, and the result files of the agent actions the caller runs. The prompt of a running
 * action is left as it is, unless it is running only per the journal (or ran before) and its prompt path holds a non-regular file: that throws `PromptGivenUp`.
 * `only`: a review's reviewer, the one action to build.
 */
async function agentActions(ctx: Ctx, job: Job, running: Running, only?: string): Promise<Action[]> {
  const { config, store, root } = ctx;
  const n = job.issue;
  const issue = await ctx.source.get(n);
  const cwd = job.worktree ?? root;
  const base = { subject: { issue: n }, worktree: job.worktree ?? null, cwd, runner: ctx.runner };

  if (job.stage === 'review') {
    const diffBase = await ctx.git.diffBase();
    // A check that already reported (its result file exists) waits for the round's others: no action to run again.
    const todo = (job.review.pending ?? []).filter((name) => !job.review.failed?.includes(name)).filter((name) => only === undefined || name === only).filter((name) => {
      const r = config.reviewers.find((x) => x.name === name);
      return r?.check === undefined || !existsSync(store.resultFile({ issue: n }, 'review', name, job.worktree));
    });
    const testChanges = todo.some((name) => config.reviewers.find((x) => x.name === name)?.check === undefined) ? await testChangesSection(ctx, cwd, diffBase) : '';
    return todo.map((name): Action => {
      const r = config.reviewers.find((x) => x.name === name);
      if (!r) throw new UsageError(`reviewer "${name}" is no longer in the config; edit the config or drop issue ${ref(ctx, n)}`);
      // A check reviewer is run and reported by the CLI itself: an exec action, no prompt.
      if (r.check !== undefined) {
        return { ...base, stage: job.stage, kind: 'exec', reviewer: name, ...(r.mode === 'advisory' ? { advisory: true as const } : {}), command: `werk -C ${shellQuote(root)} check ${n} --reviewer ${shellQuote(name)}`, cwd: root, session: null, return: null };
      }
      const prompt_file = store.promptFile({ issue: n }, 'review', name, job.worktree);
      const result_file = store.resultFile({ issue: n }, 'review', name, job.worktree);
      const prompt = renderTemplate(root, ['review'], {
          reviewer: name,
          focus: readFileSync(findTemplate(root, [`review-${name}`]), 'utf8').trim(),
          issue_number: String(n),
          issue_ref: ref(ctx, n),
          cwd,
          branch: job.branch ?? '',
          spec: readSpec(ctx, job),
          diff_command: `git -C ${shellQuote(cwd)} diff ${diffBase}...HEAD`,
          test_changes: testChanges,
          gate: config.gate.command,
          skills: skillsLine(r.skills),
          conventions: name === 'code' ? conventionsBlock(config.conventions, 'review') : '',
          result_file,
          schema: JSON.stringify(resultJsonSchema('review'), null, 2),
      });
      // Re-checked right before the write: the folder may have been swapped since the path was made.
      store.exchangeDir({ issue: n }, job.worktree);
      writePrompt(running, job, 'review', name, prompt_file, result_file, prompt);
      const profile = reviewerProfile(r, job.intake);
      const session = job.sessions[`review:${name}`] ?? null;
      const vars = { prompt_file, result_file, worktree: cwd, job_dir: store.exchangeDir({ issue: n }, job.worktree), usage_file: store.usageFile({ issue: n }, 'review', name, job.worktree) };
      return {
        ...base,
        stage: job.stage,
        kind: 'agent' as const,
        reviewer: name,
        ...(r.mode === 'advisory' ? { advisory: true as const } : {}),
        agent: agentSpec(profile, profileFor(config, profile), vars, session),
        prompt_file,
        result_file,
        session,
        return: job.review.verdicts[name] !== undefined ? (job.review.rebased ? 'rebased' : 'round') : null,
      };
    });
  }

  const stage = job.stage as 'intake' | 'spec' | 'build';
  const stageConf = config.stages[stage];
  const prompt_file = store.promptFile({ issue: n }, stage, undefined, job.worktree);
  const result_file = store.resultFile({ issue: n }, stage, undefined, job.worktree);
  const vars: Record<string, string> = {
    issue_number: String(n),
    issue_ref: ref(ctx, n),
    cwd,
    issue: issueData(config.source, issue),
    skills: skillsLine(stageConf.skills),
    result_file,
    schema: JSON.stringify(resultJsonSchema(stage), null, 2),
  };
  vars.gate = config.gate.command;
  if (stage !== 'build') vars.base = await ctx.git.diffBase();
  if (stage === 'intake') {
    vars.flags = intakeFlagsLine(config);
    const open = await ctx.source.open();
    const claimed = new Map<number, string>();
    for (const e of ctx.journal.read()) if (e.kind === 'claimed' && e.issue !== undefined) claimed.set(e.issue, e.title);
    vars.others = othersData(n, open, store.all(), (i) => claimed.get(i), config.source);
  }
  if (stage === 'spec') vars.intake = `Intake result:\n\n\`\`\`json\n${JSON.stringify(job.intake, null, 2)}\n\`\`\``;
  if (stage === 'build') {
    vars.branch = job.branch ?? '';
    vars.conventions = conventionsBlock(config.conventions, 'build');
    vars.base = await ctx.git.diffBase();
    vars.spec = readSpec(ctx, job);
    vars.feedback = await buildFeedback(ctx, job);
  }
  const prompt = renderTemplate(root, [stage], vars);
  // Re-checked right before the write: the folder may have been swapped during the awaits above.
  store.exchangeDir({ issue: n }, job.worktree);
  writePrompt(running, job, stage, undefined, prompt_file, result_file, prompt);
  const session = job.sessions[stage] ?? null;
  const profile = stageConf.agent;
  return [
    {
      ...base,
      stage,
      kind: 'agent',
      agent: agentSpec(profile, profileFor(config, profile), { prompt_file, result_file, worktree: cwd, job_dir: store.exchangeDir({ issue: n }, job.worktree), usage_file: store.usageFile({ issue: n }, stage, undefined, job.worktree) }, session),
      prompt_file,
      result_file,
      session,
      // `rebased` feedback never reaches build: a gate failure replaces it with `gate`.
      return: stage === 'build' && job.feedback?.kind !== 'rebased' ? (job.feedback?.kind ?? null) : null,
      ...(stage === 'build' && job.feedback?.kind === 'answer' ? { answer: job.feedback.answer } : {}),
    },
  ];
}

async function actionsFor(ctx: Ctx, job: Job, running: Running): Promise<Action[]> {
  if (job.held) return [];
  if (STAGE_KIND[job.stage] === 'agent') return agentActions(ctx, job, running);
  if (job.stage === 'gate') {
    return [
      {
        subject: { issue: job.issue },
        stage: 'gate',
        kind: 'exec',
        command: `werk -C ${shellQuote(ctx.root)} gate ${job.issue}`,
        worktree: job.worktree ?? null,
        cwd: ctx.root,
        session: null,
        return: null,
        runner: ctx.runner,
      },
    ];
  }
  return [];
}

// ── commands ───────────────────────────────────────────────────────────────

/** Runs f; when werk refused to run git under unsafe repo config, journals that on the job `issue()` names, then rethrows. */
async function refusing<T>(ctx: Ctx, issue: () => number | undefined, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    const n = issue();
    // `advance` wraps a failed effect in an EffectError; the refusal is its cause.
    const refusal = e instanceof EffectError ? e.cause : e;
    if (refusal instanceof UnsafeGitConfigError && n !== undefined) {
      ctx.journal.append({ issue: n }, { kind: 'git-config', path: refusal.dir, keys: refusal.keys });
    }
    throw e;
  }
}

/**
 * `running`: result files of the agent actions the caller runs (`werk run`). A CLI driver passes nothing: `next` reads the journal,
 * and an action `started` and not yet reported is running too. `next` does not rewrite the prompt file of a running action. An action
 * that ran before and whose prompt path is not a regular file is given up: the job goes to needs-human.
 */
export async function next(ctx: Ctx, only?: number, running?: ReadonlySet<string>, opts: NextOptions = {}): Promise<Action[]> {
  const at: { issue?: number } = {};
  return refusing(ctx, () => at.issue, () => nextActions(ctx, only, at, running, opts));
}

export interface NextOptions {
  /** false: hand out no routine (`--no-routines`, `werk run --once`). */
  routines?: boolean;
  /** When the caller's run began (epoch ms): routine attempts started since then count against `[routines] per_run`. */
  runStart?: number;
  /** false: claim no ready issue (a paused driver); jobs already claimed go on. */
  claims?: boolean;
}

/** What `landLocal` did with a job: landed it, left it waiting in ready-to-merge, found it behind (to be rebased and gated), or sent it to needs-human. */
type LandOutcome = 'landed' | 'waiting' | 'behind' | 'diverged';

/**
 * Local mode: land a job in ready-to-merge that werk merges (`werkMerges`). No PR, no CI checks: the gate is the check, so the gated
 * commit lands when the base is still the one it passed on. `canLand` false reports a job that is ready to land as waiting (one landing per pass).
 * A job whose gated commit is already on the base (a land whose later effect failed) is only cleaned up, even when `canLand` is false: nothing is
 * rebased, gated or landed again. The caller holds the job's lock.
 */
async function landLocal(ctx: Ctx, job: Job, canLand: boolean): Promise<LandOutcome> {
  const { git, journal } = ctx;
  // First: the worktree may already be gone.
  if (job.gated && (await git.landed(job.gated))) {
    await advance(ctx, job, { type: 'auto-merge', landed: true });
    return 'landed';
  }
  const wt = job.worktree ?? '';
  if (!(await git.containsBase(wt))) return 'behind';
  const tip = await git.baseTip(wt);
  const { head } = await git.revs(wt);
  // A job gated before werk recorded holds is gated again, never landed unchecked.
  if (!(job.gated && job.mergeHolds !== undefined && job.gated.head === head && job.gated.base === tip)) return 'behind';
  if (!canLand) return 'waiting';
  try {
    await advance(ctx, job, { type: 'auto-merge' });
  } catch (err) {
    // `land` is the first effect of auto-merge: nothing ran and nothing was saved, so the job is still in ready-to-merge.
    const refusal = err instanceof EffectError ? err.cause : undefined;
    if (refusal instanceof LandWaitError) {
      const last = journal.last({ issue: job.issue }, 'land-waiting');
      if (last?.reason !== refusal.reason) journal.append({ issue: job.issue }, { kind: 'land-waiting', reason: refusal.reason });
      return 'waiting';
    }
    if (refusal instanceof BaseDivergedError) {
      await advance(ctx, job, { type: 'diverged', branch: refusal.branch });
      return 'diverged';
    }
    if (!(refusal instanceof BaseMovedError)) throw err;
    const entry = { kind: 'land-refused' as const, gated: job.gated!.base, detail: refusal.detail };
    const last = journal.last({ issue: job.issue }, 'land-refused');
    if (last?.gated !== entry.gated || last.detail !== entry.detail) journal.append({ issue: job.issue }, entry);
    return 'behind';
  }
  return 'landed';
}

/** `at.issue` is the job being worked on, for journaling a refusal to run git. */
async function nextActions(ctx: Ctx, only: number | undefined, at: { issue?: number }, running?: ReadonlySet<string>, opts: NextOptions = {}): Promise<Action[]> {
  const { store, source, git, proposals, config } = ctx;
  const mine = (n: number) => only === undefined || n === only;

  // One auto-merge per pass: the next job sees the base the merge produced.
  let merged = false;
  // Behind jobs wait for the end of the pass: one is rebased and gated at a time, after this pass's merge.
  const behind: Job[] = [];
  // Reconcile waiting jobs with the board and with PR states.
  for (const job of store.all().filter((j) => mine(j.issue))) {
    at.issue = job.issue;
    if (job.stage === 'needs-info' || job.stage === 'spec-review' || job.stage === 'needs-human') {
      const issue = await source.get(job.issue);
      // A person merged or closed the PR of a job waiting for them: the PR check runs before the card is looked at.
      let ended = false;
      if (job.stage === 'needs-human' && job.pr && config.merge.via === 'pr') {
        const pr = await proposals.prState(job.pr.number);
        const closedReason = prClosedReason(job.pr.number);
        const event: Event | null = pr.state === 'merged' ? { type: 'merged' } : pr.state === 'closed' && job.reason !== closedReason ? { type: 'closed' } : null;
        if (event) {
          await store.withLock({ issue: job.issue }, async () => {
            const current = store.get(job.issue);
            if (current?.stage !== 'needs-human') return;
            if (event.type === 'closed' && current.reason === closedReason) return;
            await advance(ctx, current, event);
            ended = event.type === 'merged';
          });
        }
      }
      if (ended) continue;
      if (!issue.open && !job.pr) {
        // A closed issue ends the job, whatever its card says.
        await store.withLock({ issue: job.issue }, async () => {
          const current = store.get(job.issue);
          if (current && !current.pr && (current.stage === 'needs-info' || current.stage === 'spec-review' || current.stage === 'needs-human')) {
            await advance(ctx, current, { type: 'issue-closed', completed: issue.closedAs === 'completed' });
          }
        });
      } else if (job.stage === 'spec-review') {
        if (issue.status === 'approved') await store.withLock({ issue: job.issue }, async () => {
          const current = store.get(job.issue)!;
          const after = await advance(ctx, current, mustHold(ctx, current) ? { type: 'approved', hold: true } : { type: 'approved' });
          if (after.held) noteHeld(ctx, after);
        });
      } else if (job.stage === 'needs-human' && issue.status === 'ready') {
        await store.withLock({ issue: job.issue }, async () => {
          const current = store.get(job.issue);
          if (current?.stage === 'needs-human') await advance(ctx, current, { type: 'resume' });
        });
      }
    } else if (job.stage === 'ready-to-merge' && !job.pr && config.merge.via === 'local' && werkMerges(job, config)) {
      await store.withLock({ issue: job.issue }, async () => {
        const current = store.get(job.issue)!;
        const outcome = await landLocal(ctx, current, !merged);
        if (outcome === 'landed') merged = true;
        else if (outcome === 'behind') behind.push(current);
      });
    } else if (job.stage === 'ready-to-merge' && job.pr) {
      const pr = await proposals.prState(job.pr.number);
      let event: Event | null = pr.state === 'merged' ? { type: 'merged' } : pr.state === 'closed' ? { type: 'closed' } : pr.conflicting ? { type: 'conflict' } : null;
      if (!event && werkMerges(job, config) && !(await git.containsBase(job.worktree ?? ''))) {
        behind.push(job);
        continue;
      }
      if (!event && werkMerges(job, config)) {
        const checks = await proposals.checks(job.pr.number);
        const seen = ctx.journal.last({ issue: job.issue }, 'checks');
        if (seen?.pr !== job.pr.number || seen.state !== checks.state || seen.detail !== checks.detail) {
          ctx.journal.append({ issue: job.issue }, { kind: 'checks', pr: job.pr.number, ...checks });
        }
        // The job's last transition is when it reached ready-to-merge (or was resumed there).
        const waited = Date.now() - Date.parse(job.updated ?? new Date().toISOString());
        if (checks.state === 'passing') {
          // Merge only the commit the gate passed on, at the base tip as it is now.
          const tip = await git.baseTip(job.worktree ?? '');
          const { head } = await git.revs(job.worktree ?? '');
          // A job gated before werk recorded holds is gated again, never merged unchecked.
          if (job.gated && job.mergeHolds !== undefined && job.gated.head === head && job.gated.base === tip) {
            if (!merged) event = { type: 'auto-merge' };
          } else {
            behind.push(job);
            continue;
          }
        } else if (checks.state === 'failing') event = { type: 'checks-failed', detail: checks.detail };
        else if (waited > config.merge.checks_timeout) {
          event = { type: 'checks-failed', detail: `${checks.detail} after ${Math.round(waited / 60e3)} minutes, longer than merge.checks_timeout` };
        }
      }
      if (event) {
        const e = event;
        await store.withLock({ issue: job.issue }, async () => {
          const current = store.get(job.issue)!;
          try {
            await advance(ctx, current, e);
          } catch (err) {
            // `merge` is the first effect of auto-merge: nothing ran and nothing was saved, so the job is still in ready-to-merge.
            const refusal = err instanceof EffectError ? err.cause : undefined;
            if (e.type !== 'auto-merge' || !(refusal instanceof MergeRefusedError)) throw err;
            const entry = { kind: 'merge-refused' as const, pr: current.pr!.number, head: refusal.head, gated: refusal.expected };
            const last = ctx.journal.last({ issue: job.issue }, 'merge-refused');
            if (last?.pr !== entry.pr || last.head !== entry.head || last.gated !== entry.gated) ctx.journal.append({ issue: job.issue }, entry);
            behind.push(current);
            return;
          }
          if (e.type === 'auto-merge') merged = true;
        });
      }
    }
  }

  // The job waiting longest goes first, and none while another is in the gate after a behind return.
  const gating = store.all().some((j) => j.stage === 'gate' && (returnKind(j.feedback) === 'rebased' || returnKind(j.feedback) === 'behind'));
  const first = gating ? undefined : behind.sort((a, b) => (a.updated ?? '').localeCompare(b.updated ?? '') || a.issue - b.issue)[0];
  at.issue = first?.issue;
  if (first) {
    await store.withLock({ issue: first.issue }, async () => {
      const current = store.get(first.issue)!;
      // werk rebases itself; the builder is only needed when that fails.
      if (current.stage !== 'ready-to-merge' || !current.worktree) return;
      const rebased = await git.rebaseOntoBase(current.worktree);
      await advance(ctx, current, rebased ? { type: 'behind', rebased } : { type: 'behind' });
    });
  }

  // A held job does not take a slot. Release those whose blockers are gone, lowest issue first, while slots are free.
  let free = config.concurrency - store.all().filter((j) => isActive(j.stage) && !j.held).length;
  for (const held of store.all().filter((j) => j.held && mine(j.issue)).sort((a, b) => a.issue - b.issue)) {
    at.issue = held.issue;
    if (config.limits.serialize_overlapping && blockersOf(held, store.all()).length) {
      noteHeld(ctx, held);
      continue;
    }
    if (free <= 0) continue;
    await store.withLock({ issue: held.issue }, async () => {
      const current = store.get(held.issue)!;
      if (current.held) await advance(ctx, current, { type: 'release' });
    });
    free--;
  }

  // Claim ready issues up to the free slots. A finished job whose issue is ready again starts over. A paused driver claims none.
  for (const issue of opts.claims === false ? [] : await source.ready()) {
    if (free <= 0) break;
    if (!mine(issue.number)) continue;
    at.issue = issue.number;
    const existing = store.get(issue.number);
    const restart = !existing || existing.stage === 'done' || existing.stage === 'rejected';
    if (!restart && existing.stage !== 'needs-info') continue;
    if (!(await dependenciesMet(ctx, issue))) continue;
    const cap = config.limits.awaiting_review;
    if (cap !== undefined) {
      const counted = awaitingReview(ctx);
      if (counted.length >= cap) {
        const last = ctx.journal.read().findLast((e) => e.issue === issue.number);
        const same = last?.kind === 'waiting' && last.on.join() === counted.join() && last.awaiting_review === cap;
        if (!same) ctx.journal.append({ issue: issue.number }, { kind: 'waiting', on: counted, awaiting_review: cap });
        break;
      }
    }
    await store.withLock({ issue: issue.number }, async () => {
      if (restart) store.remove(issue.number);
      ctx.journal.append({ issue: issue.number }, { kind: 'claimed', title: issue.title });
      await advance(ctx, restart ? newJob(issue.number) : existing, { type: 'claim' });
    });
    free--;
  }

  const actions: Action[] = [];
  const jobs = store.all().filter((j) => mine(j.issue));
  at.issue = undefined;
  if (jobs.some((j) => j.stage === 'intake' || j.stage === 'spec')) await git.fetchBase();
  const entries = ctx.journal.read();
  const state: Running = { entries, journal: new Set(runningActions(entries).keys()), ...(running ? { files: running } : {}) };
  for (const job of jobs) {
    at.issue = job.issue;
    try {
      actions.push(...(await actionsFor(ctx, job, withLive(ctx, job, state))));
    } catch (e) {
      if (!(e instanceof PromptGivenUp)) throw e;
      await giveUpPrompt(ctx, job.issue, e);
    }
  }
  // Routines come once the board has no work left: no issue action, no job waiting on CI checks, and the call is not limited to one issue.
  if (!actions.length && only === undefined && opts.routines !== false && !store.all().some((j) => waitingOn(j, config) === 'checks')) {
    at.issue = undefined;
    actions.push(...(await routineActions(ctx, opts, running)));
  }
  return actions;
}

/** Journals `abandoned` for the action whose prompt path is not a regular file and sends the job to needs-human. */
async function giveUpPrompt(ctx: Ctx, n: number, g: PromptGivenUp): Promise<void> {
  await ctx.store.withLock({ issue: n }, async () => {
    const job = ctx.store.get(n);
    if (!job || job.stage !== g.stage) return;
    ctx.journal.append({ issue: n }, { kind: 'abandoned', stage: g.stage, ...(g.reviewer ? { reviewer: g.reviewer } : {}), error: g.message });
    await advance(ctx, job, { type: 'stopped', reason: `${g.message}; an agent may have replaced it. Remove it, then werk resume ${n}` });
  });
}

/** `running` plus the result files of the job's actions a live `werk agent` process runs (it leaves a marker): their prompt files stay as they are too. */
function withLive(ctx: Ctx, job: Job, running: Running): Running {
  const keys = job.stage === 'intake' || job.stage === 'spec' || job.stage === 'build' || job.stage === 'review' ? ctx.store.liveAgents({ issue: job.issue }) : [];
  if (!keys.length) return running;
  const all = new Set(running.files);
  for (const key of keys) {
    if (job.stage === 'review' ? key.startsWith('review.') : key === job.stage) {
      all.add(ctx.store.resultFile({ issue: job.issue }, job.stage, job.stage === 'review' ? key.slice('review.'.length) : undefined, job.worktree ?? undefined));
    }
  }
  return { ...running, files: all };
}

/** The message for a model profile when there is no `[run] model_command` to run it with. */
export function modelCommandMissing(profile: string, model: string): string {
  return `profile "${profile}" uses a model ("${model}"); set [run] model_command to run model profiles under werk run`;
}

/**
 * What `werk next` prints: an agent action whose profile has a sandbox becomes the exec action `werk agent` that runs it, when
 * werk can (a command profile always, a model profile with `[run] model_command`). `werk run` runs the engine's own agent form.
 */
export function sandboxedAsExec(actions: Action[], config: Pick<Config, 'run'>, root: string): Action[] {
  return actions.map((a): Action => {
    if (a.kind !== 'agent' || a.agent?.sandbox === undefined || (a.agent.model !== undefined && config.run.model_command === undefined)) return a;
    const { agent: _agent, ...rest } = a;
    return { ...rest, kind: 'exec', command: `werk -C ${shellQuote(root)} agent ${subjectKey(a.subject)}${a.reviewer ? ` --reviewer ${shellQuote(a.reviewer)}` : ''}`, cwd: root };
  });
}

/**
 * The agent action of job `n` for `werk agent`: built the way `next` builds it (it renders and writes the prompt file) but without
 * reconciling, claiming, merging or rebasing anything. A usage error when the job has no such action, or it is not one werk runs.
 */
export async function agentAction(ctx: Ctx, subject: Subject | number, reviewer?: string): Promise<Action> {
  const s: Subject = typeof subject === 'number' ? { issue: subject } : subject;
  if (isRoutine(s)) return routineAgentActionFor(ctx, s.routine, reviewer);
  const n = s.issue;
  return refusing(ctx, () => n, async () => {
    const job = jobOrFail(ctx, n);
    if (STAGE_KIND[job.stage] !== 'agent') throw new UsageError(`issue ${ref(ctx, n)} is in stage "${job.stage}", which runs no agent`);
    if (job.held) throw new UsageError(heldMessage(ctx, job, 'there is no agent to run yet'));
    let profileName: string;
    if (job.stage === 'review') {
      const pending = (job.review.pending ?? []).filter((name) => !job.review.failed?.includes(name));
      const r = ctx.config.reviewers.find((x) => x.name === reviewer);
      if (r?.check !== undefined) throw new UsageError(checkReviewerMessage(r.name));
      if (!reviewer || !r || !pending.includes(reviewer)) throw new UsageError(`in the review stage, agent needs --reviewer with one of: ${pending.join(', ')}`);
      profileName = reviewerProfile(r, job.intake);
    } else if (reviewer) throw new UsageError(`--reviewer only applies to the review stage; issue ${ref(ctx, n)} is in "${job.stage}"`);
    else profileName = ctx.config.stages[job.stage as 'intake' | 'spec' | 'build'].agent;
    // Before agentActions, which writes the prompt file: a usage error must leave the prompt of a running agent alone.
    const p = profileFor(ctx.config, profileName);
    if (p.sandbox === undefined) throw new UsageError(`profile "${profileName}" has no sandbox; a driver runs it itself`);
    if (p.model !== undefined && ctx.config.run.model_command === undefined) throw new UsageError(modelCommandMissing(profileName, p.model));
    const entries = ctx.journal.read();
    const state: Running = { entries, journal: new Set(runningActions(entries).keys()) };
    const a = (await agentActions(ctx, job, withLive(ctx, job, state), reviewer))[0];
    if (!a) throw new UsageError(`issue ${ref(ctx, n)} has no ${job.stage} action to run`);
    return a;
  });
}

/** Whether `reviewer`'s result was already used by a closed round (listed in `review.counted`, not a check, not pending in the current round): its report is journaled without changing the job. */
function countedLate(ctx: Ctx, job: Job, reviewer: string | undefined, failed?: boolean): boolean {
  if (reviewer === undefined || failed) return false;
  if (ctx.config.reviewers.find((x) => x.name === reviewer)?.check !== undefined) return false;
  return (job.review.counted ?? []).includes(reviewer) && !(job.stage === 'review' && (job.review.pending ?? []).includes(reviewer));
}

/**
 * Where job `a.issue` (an issue only: a routine never moves on) is now when `werk agent` must not go on with `a` (the stage changed, the reviewer is not pending any more, the job is gone); else null.
 * With `counted` (the finishing check), a reviewer whose result the closed round already used is not moved: its report is still due. Before a launch or rerun it stays moved.
 */
export function movedOn(ctx: Ctx, a: { issue: number; stage: ActionStage; reviewer?: string }, opts: { counted?: boolean } = {}): { issue: number; stage: Stage | 'dropped' } | null {
  const job = ctx.store.get(a.issue);
  if (!job) return { issue: a.issue, stage: 'dropped' };
  if (opts.counted && countedLate(ctx, job, a.reviewer)) return null;
  const there = job.stage === a.stage && (a.reviewer === undefined || ((job.review.pending ?? []).includes(a.reviewer) && !job.review.failed?.includes(a.reviewer)));
  return there ? null : { issue: a.issue, stage: job.stage };
}

/** The same-repo issues a body says it `Depends on #N` or `Depends on W-N` (one phrase may list several), ascending, without `self`. */
export function dependsOn(body: string, self: number): number[] {
  const found = new Set<number>();
  for (const m of body.matchAll(/depends on((?:[\s,&]|\band\b|(?:#|W-)\d+(?![\w/]))+)/gi)) {
    for (const n of (m[1] ?? '').matchAll(/(?:#|W-)(\d+)/gi)) found.add(Number(n[1]));
  }
  found.delete(self);
  return [...found].sort((a, b) => a - b);
}

/** False (and a `waiting` entry unless the last one says the same) while a dependency of the issue is open or unfetchable. */
async function dependenciesMet(ctx: Ctx, issue: Issue): Promise<boolean> {
  const deps = dependsOn(issue.body, issue.number);
  const unmet: number[] = [];
  const errors: string[] = [];
  for (const dep of deps) {
    try {
      if ((await ctx.source.get(dep)).open) unmet.push(dep);
    } catch (err) {
      unmet.push(dep);
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (!unmet.length) return true;
  const error = errors.length ? errors.join('; ') : undefined;
  const last = ctx.journal.read().findLast((e) => e.issue === issue.number);
  const same = last?.kind === 'waiting' && last.on.join() === unmet.join() && last.error === error && last.awaiting_review === undefined;
  if (!same) ctx.journal.append({ issue: issue.number }, { kind: 'waiting', on: unmet, ...(error ? { error } : {}) });
  return false;
}

export interface ReportOutcome {
  issue: number;
  stage: Stage;
  waiting_for?: string[];
  /** A reviewer's report for a result the closing round already used. */
  counted?: true;
}

function jobOrFail(ctx: Ctx, n: number): Job {
  const job = ctx.store.get(n);
  if (!job) throw new UsageError(`no job for issue ${ref(ctx, n)}`);
  return job;
}

function readResult<S extends 'intake' | 'spec' | 'build' | 'review'>(file: string, stage: S) {
  if (!lstatSync(file, { throwIfNoEntry: false })) return { ok: false as const, error: `result file ${file} does not exist` };
  let text: string;
  try {
    text = readFileNoFollow(file);
  } catch (e) {
    return { ok: false as const, error: `result file ${(e as Error).message}` };
  }
  return parseResult(stage, text);
}

/**
 * The tokens an agent run used, for its report: what the driver says, else the `result` event of the agent's stream (`werk run`),
 * else the usage file its command wrote (read once), else Claude Code's transcripts since the run started. None for a review round reported whole.
 */
function runUsage(ctx: Ctx, job: Job, stage: Stage, opts: ReportOptions, session: string | undefined): Usage | undefined {
  if (opts.tokens !== undefined) return { tokens: opts.tokens, source: 'driver' };
  if (opts.usage !== undefined) return opts.usage;
  if (stage === 'review' && !opts.reviewer) return undefined;
  const file = ctx.store.usageFile({ issue: job.issue }, stage, opts.reviewer, job.worktree); // re-checks the folder right before the read and the remove
  if (existsSync(file)) {
    let u: Usage | null;
    try {
      u = parseUsageFile(readFileNoFollow(file));
    } catch {
      u = null; // not a regular file: counts as absent
    }
    rmSync(file, { force: true });
    if (u) return u;
  }
  const started = ctx.journal
    .read()
    .filter((e) => e.issue === job.issue && e.kind === 'started' && e.stage === stage && e.reviewer === opts.reviewer)
    .at(-1);
  if (!started) return undefined;
  const cwd = job.worktree ?? ctx.root;
  const sess = session ?? (opts.reviewer ? job.sessions[`review:${opts.reviewer}`] : job.sessions[stage]) ?? (started.kind === 'started' ? started.session : undefined);
  const profile = started.kind === 'started' && started.profile !== undefined ? ctx.config.agents[started.profile] : undefined;
  // A sandboxed agent's sessions are in the job's own Claude config dir, on the host.
  const configDir = profile?.sandbox !== undefined ? claudeConfigDir(ctx.root, { issue: job.issue }) : undefined;
  const paths = findTranscripts({ root: ctx.root, cwd, session: sess, worktreeScan: stage === 'build' && job.worktree !== undefined, ...(configDir !== undefined ? { configDir } : {}) });
  return transcriptUsage(paths, Date.parse(started.at), Date.now()) ?? undefined;
}

export interface ReportOptions {
  session?: string;
  reviewer?: string;
  /** An advisory reviewer could not deliver a result this round. */
  failed?: boolean;
  /** The run's tokens, from a driver that knows them. */
  tokens?: number;
  /** The usage of the last `result` event of the agent's stream, from `werk run`; `tokens` wins over it. */
  usage?: Usage;
}

function checkReviewerMessage(name: string): string {
  return `reviewer "${name}" is a check; werk check runs and reports it`;
}

/** Before a result is read: a prompt path that holds something other than a regular file means the agent replaced it; werk gives the action up (exit 1: the agent is not sent back). */
function refuseNonRegularPrompt(ctx: Ctx, job: Job, stage: Stage, reviewer?: string): void {
  const prompt_file = ctx.store.promptFile({ issue: job.issue }, stage, reviewer, job.worktree); // re-checks the folder
  const at = lstatSync(prompt_file, { throwIfNoEntry: false });
  if (!at || at.isFile()) return;
  const error = `${prompt_file} is not a regular file`;
  ctx.journal.append({ issue: job.issue }, { kind: 'abandoned', stage, ...(reviewer ? { reviewer } : {}), error });
  throw new Error(`${error}: an agent may have replaced it, so ${ref(ctx, job.issue)} ${stage}${reviewer ? ` (${reviewer})` : ''} is given up and its result is not read. Remove it, then run werk next`);
}

/** Like `refuseNonRegularPrompt`, for another reviewer whose result a report is about to read: journals `abandoned` and returns true instead of throwing. */
function giveUpNonRegularPrompt(ctx: Ctx, job: Job, reviewer: string): boolean {
  const prompt_file = ctx.store.promptFile({ issue: job.issue }, 'review', reviewer, job.worktree); // re-checks the folder
  const at = lstatSync(prompt_file, { throwIfNoEntry: false });
  if (!at || at.isFile()) return false;
  ctx.journal.append({ issue: job.issue }, { kind: 'abandoned', stage: 'review', reviewer, error: `${prompt_file} is not a regular file` });
  return true;
}

/** Reads the pending reviewers' result files and reports them; a check's report carries no usage (nothing ran as an agent). */
async function reportReview(ctx: Ctx, job: Job, opts: ReportOptions, check: boolean): Promise<ReportOutcome> {
  const n = job.issue;
  const { store } = ctx;
  const pending = job.review.pending ?? [];
  if (opts.session && !opts.reviewer) throw new UsageError('in the review stage, --session needs --reviewer <name>');
  if (opts.reviewer && !pending.includes(opts.reviewer)) {
    throw new UsageError(`reviewer "${opts.reviewer}" is not in this round (${pending.join(', ')})`);
  }
  const failed = [...new Set([...(job.review.failed ?? []), ...(opts.failed ? [opts.reviewer!] : [])])];
  const results: Record<string, ReviewResult> = {};
  const fileSessions: Record<string, string> = {};
  const missing: string[] = [];
  const errors: string[] = [];
  for (const name of pending) {
    if (failed.includes(name)) continue;
    const file = store.resultFile({ issue: n }, 'review', name, job.worktree);
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      if (name === opts.reviewer) errors.push(`${name}: result file ${file} does not exist`);
      else missing.push(name);
      continue;
    }
    if (ctx.config.reviewers.find((x) => x.name === name)?.check === undefined && giveUpNonRegularPrompt(ctx, job, name)) {
      missing.push(name);
      continue;
    }
    const r = readResult(file, 'review');
    if (r.ok) {
      const { session, ...result } = r.value;
      results[name] = result;
      if (session) fileSessions[name] = session;
    } else errors.push(`${name}: ${r.error}`);
  }
  const reviewerSession = opts.reviewer ? (opts.session ?? fileSessions[opts.reviewer]) : undefined;
  const usage = check ? undefined : runUsage(ctx, job, job.stage, opts, reviewerSession);
  const entry = { kind: 'report' as const, stage: job.stage, ...(opts.reviewer ? { reviewer: opts.reviewer } : {}), ...(reviewerSession ? { session: reviewerSession } : {}), ...(usage ? { usage } : {}) };
  if (errors.length) {
    ctx.journal.append({ issue: n }, { ...entry, valid: false, error: errors.join(' | ') });
    throw new UsageError(`invalid review result for ${ref(ctx, n)}: ${errors.join(' | ')}`);
  }
  ctx.journal.append({ issue: n }, { ...entry, valid: true, ...(opts.failed ? { failed: true as const } : {}), ...(missing.length ? { waiting_for: missing } : {}) });
  if (failed.length) job.review.failed = failed;
  for (const [name, h] of Object.entries(fileSessions)) job.sessions[`review:${name}`] = h;
  if (opts.reviewer && opts.session) job.sessions[`review:${opts.reviewer}`] = opts.session;
  if (missing.length) {
    store.save(job);
    return { issue: n, stage: job.stage, waiting_for: missing };
  }
  // Only findings on lines the branch changed can block: a blocking reviewer's others go to the PR as notes.
  const outside: Record<string, ReviewFinding[]> = {};
  if (job.worktree && pending.some((name) => results[name] && !isAdvisory(ctx.config, name))) {
    let ranges: Range[] | null = null;
    try {
      ranges = await ctx.git.diffRanges(job.worktree);
    } catch (e) {
      if (e instanceof UnsafeGitConfigError) throw e;
      // Without ranges nothing is split: every finding counts as in the diff.
    }
    if (ranges) {
      for (const name of pending) {
        const r = results[name];
        if (!r || isAdvisory(ctx.config, name)) continue;
        const inside = r.findings.filter((f) => findingAddressed(f, ranges) !== false);
        if (inside.length === r.findings.length) continue;
        outside[name] = r.findings.filter((f) => !inside.includes(f));
        results[name] = { ...r, verdict: inside.some((f) => f.severity === 'must') ? 'changes' : 'approve', findings: inside };
        for (const f of unposted(job, name, outside[name]!)) ctx.journal.append({ issue: n }, { ...findingEntry(name, f, 'pr'), outside_diff: true });
      }
    }
  }
  // Findings that go only to the PR: an advisory reviewer's, and a blocking approve's.
  for (const { name } of ctx.config.reviewers) {
    const r = results[name];
    if (!pending.includes(name) || !r) continue;
    if (isAdvisory(ctx.config, name) || r.verdict === 'approve') for (const f of unposted(job, name, r.findings)) ctx.journal.append({ issue: n }, findingEntry(name, f, 'pr'));
  }
  const head = job.worktree ? await ctx.git.head(job.worktree) : undefined;
  const after = await advance(ctx, job, { type: 'review', results, failed, ...(Object.keys(outside).length ? { outside } : {}), ...(head ? { head } : {}) });
  return { issue: n, stage: after.stage };
}

/** A late report for a reviewer whose result the closed round already used: journal its run, change nothing else. */
function reportCounted(ctx: Ctx, job: Job, opts: ReportOptions, reviewer: string): ReportOutcome {
  const n = job.issue;
  const file = ctx.store.resultFile({ issue: n }, 'review', reviewer, job.worktree);
  const r = lstatSync(file, { throwIfNoEntry: false }) ? readResult(file, 'review') : undefined;
  const session = opts.session ?? (r?.ok ? r.value.session : undefined) ?? job.sessions[`review:${reviewer}`];
  const usage = runUsage(ctx, job, 'review', { ...opts, reviewer }, session);
  ctx.journal.append({ issue: n }, { kind: 'report', stage: 'review', reviewer, ...(session ? { session } : {}), valid: true, counted: true, ...(usage ? { usage } : {}) });
  const left = (job.review.counted ?? []).filter((name) => name !== reviewer);
  if (left.length) job.review.counted = left;
  else delete job.review.counted;
  if (opts.session) job.sessions[`review:${reviewer}`] = opts.session;
  ctx.store.save(job);
  return { issue: n, stage: job.stage, counted: true };
}

export async function report(ctx: Ctx, subject: number | { issue: number }, opts: ReportOptions): Promise<ReportOutcome>;
export async function report(ctx: Ctx, subject: Subject, opts: ReportOptions): Promise<ReportOutcome | RoutineOutcome>;
export async function report(ctx: Ctx, subject: number | Subject, opts: ReportOptions): Promise<ReportOutcome | RoutineOutcome> {
  const s: Subject = typeof subject === 'number' ? { issue: subject } : subject;
  if (isRoutine(s)) return reportRoutine(ctx, s.routine, opts);
  const n = s.issue;
  return refusing(ctx, () => n, () => reportJob(ctx, n, opts));
}

async function reportJob(ctx: Ctx, n: number, opts: ReportOptions): Promise<ReportOutcome> {
  return ctx.store.withLock({ issue: n }, async () => {
    const job = jobOrFail(ctx, n);
    const { store } = ctx;

    if (opts.failed) {
      if (job.stage !== 'review') throw new UsageError(`--failed only applies to the review stage; issue ${ref(ctx, n)} is in "${job.stage}"`);
      if (!opts.reviewer) throw new UsageError('--failed needs --reviewer <name>');
      const pending = job.review.pending ?? [];
      if (!pending.includes(opts.reviewer)) throw new UsageError(`reviewer "${opts.reviewer}" is not in this round (${pending.join(', ')})`);
      if (!isAdvisory(ctx.config, opts.reviewer)) throw new UsageError(`reviewer "${opts.reviewer}" is blocking; only an advisory reviewer can be reported failed`);
    }

    if (job.held) throw new UsageError(heldMessage(ctx, job, 'there is no result to report yet'));

    const isCheck = opts.reviewer !== undefined && ctx.config.reviewers.find((x) => x.name === opts.reviewer)?.check !== undefined;
    const late = countedLate(ctx, job, opts.reviewer, opts.failed);
    if (late) return reportCounted(ctx, job, opts, opts.reviewer!);

    if (job.stage === 'intake' || job.stage === 'spec' || job.stage === 'build') {
      if (opts.reviewer) throw new UsageError(`--reviewer only applies to the review stage; issue ${ref(ctx, n)} is in "${job.stage}"`);
      refuseNonRegularPrompt(ctx, job, job.stage);
      const file = store.resultFile({ issue: n }, job.stage, undefined, job.worktree);
      const r = readResult(file, job.stage);
      const session = opts.session ?? (r.ok ? r.value.session : undefined);
      const usage = runUsage(ctx, job, job.stage, opts, session);
      const entry = { kind: 'report' as const, stage: job.stage, ...(session ? { session } : {}), ...(usage ? { usage } : {}) };
      if (!r.ok) {
        ctx.journal.append({ issue: n }, { ...entry, valid: false, error: r.error });
        throw new UsageError(`invalid ${job.stage} result for ${ref(ctx, n)}: ${r.error}`);
      }
      const returned = returnKind(job.feedback);
      const back = returned === 'conflict' ? 'from a conflict' : returned === 'behind' ? 'because the base moved' : null;
      if (job.stage === 'build' && back && 'verdict' in r.value && r.value.verdict === 'done' && !(await ctx.git.containsBase(job.worktree ?? '')) && !(await ctx.git.rebaseOntoBase(job.worktree ?? ''))) {
        const base = await ctx.git.diffBase();
        const error = `branch is behind ${base}: the build came back ${back} but does not contain ${base}. ${rebaseOnto(ctx, 'Run git fetch origin')} onto ${base}, resolve the conflicts, run the check, commit, then write the result again.`;
        ctx.journal.append({ issue: n }, { ...entry, valid: false, error });
        throw new UsageError(error);
      }
      ctx.journal.append({ issue: n }, { ...entry, valid: true });
      if (session) job.sessions[job.stage] = session;
      const { session: _session, ...result } = r.value;
      const event = { type: job.stage, result } as Event;
      if (event.type === 'spec' && ctx.config.spec.approval !== 'human' && mustHold(ctx, { issue: n, files: normaliseFiles(event.result.files ?? []) })) event.hold = true;
      const after = await advance(ctx, job, event);
      if (after.held) noteHeld(ctx, after);
      return { issue: n, stage: after.stage };
    }

    if (job.stage === 'review') {
      if (isCheck) throw new UsageError(checkReviewerMessage(opts.reviewer!));
      if (opts.reviewer && !opts.failed && (job.review.pending ?? []).includes(opts.reviewer)) refuseNonRegularPrompt(ctx, job, 'review', opts.reviewer);
      return reportReview(ctx, job, opts, false);
    }

    throw new UsageError(`issue ${ref(ctx, n)} is in stage "${job.stage}"; there is no result to report`);
  });
}

/** Where a repo command of a sandboxed job runs: in this job container, never on the host. */
interface ContainerTarget {
  name: string;
  envFile: string;
}

/** The job container of a sandboxed job (the build profile has a sandbox), else undefined: its commands run on the host. */
function jobContainer(ctx: Ctx, n: number): ContainerTarget | undefined {
  return buildSandbox(ctx.config) === undefined ? undefined : { name: containerName(ctx.root, { issue: n }), envFile: envFilePath(ctx.root, { issue: n }) };
}

/** Makes the job container of a sandboxed job run before its first command; a refusal reads `sandbox <name>: <reason>`. */
async function readyContainer(ctx: Ctx, n: number, worktree: string): Promise<void> {
  const sandboxName = buildSandbox(ctx.config);
  if (sandboxName === undefined) return;
  try {
    await readyJobContainer({ root: ctx.root, config: ctx.config, sandboxName, subject: { issue: n }, worktree, log: join(ctx.store.jobDir(n), 'container-setup.log'), token: agentInJobContainer(ctx.config) });
  } catch (e) {
    if (e instanceof SandboxRefusal) throw new SandboxRefusal(`sandbox ${sandboxName}: ${e.message}`);
    throw e;
  }
}

/** The checkout a repo command runs in must be visible in the container; an old container lacks the verify mount, which must not read as a failing test. */
async function assertVisible(target: ContainerTarget, path: string): Promise<void> {
  try {
    await run(containerBin(), ['exec', target.name, 'test', '-d', path]);
  } catch (e) {
    if (e instanceof SandboxRefusal) throw e;
    throw new Error(`container ${target.name} cannot see ${path}: it predates the verify mount; run \`container delete --force ${target.name}\`, then run the gate again`);
  }
}

/**
 * Runs a repo command with its output in `logFile`. `werkVars` are the WERK_* variables: on the host they join werk's own
 * environment; in a container they are all it gets (the token blanked), and `timeout` there stops the whole command.
 */
function runShell(command: string, cwd: string, timeoutMs: number, logFile: string, werkVars: Record<string, string>, what = 'gate', target?: ContainerTarget): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }> {
  return new Promise((done, fail) => {
    let log: WriteStream;
    try {
      log = createWriteStream('', { fd: openOverwriteNoFollow(logFile) });
    } catch (e) {
      fail(e);
      return;
    }
    let child;
    try {
      child = target
        ? spawn(containerBin(), commandExecArgs(target.name, target.envFile, cwd, werkVars, Math.ceil(timeoutMs / 1000), command), { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
        : spawn(command, { cwd, env: { ...process.env, ...werkVars }, shell: true, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      log.end();
      fail(e);
      return;
    }
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.on('error', fail);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) log.write(`\n[werk] ${what} timed out after ${timeoutMs / 1000}s\n`);
      log.end(() => done({ code, signal, timedOut }));
    });
  });
}

/**
 * The reproduction check: the branch's test files on the base commit must fail. Returns why they did not, or undefined when
 * they fail there. Journals one `repro` entry; a git error throws.
 */
async function reproCheck(ctx: Ctx, job: Job, gated: { head: string; base: string }, werkVars: Record<string, string>): Promise<{ reason: string; log: string } | undefined> {
  const n = job.issue;
  const { verify } = ctx.config;
  const worktree = job.worktree!;
  const t0 = Date.now();
  const tests = (await ctx.git.changedStatus(worktree, gated.base)).filter((c) => verify.tests.some((g) => matchesGlob(c.file, g)));
  const files = tests.filter((c) => c.status !== 'D').map((c) => c.file);
  if (!files.length) {
    const reason = `the branch adds or changes no test file (verify.tests: ${verify.tests.join(', ')})`;
    ctx.journal.append({ issue: n }, { kind: 'repro', reproduced: false, files: [], duration_ms: Date.now() - t0, reason });
    return { reason, log: '' };
  }
  const logFile = join(ctx.store.jobDir(n), 'repro.log');
  const command = verify.repro!.replaceAll('{files}', () => files.map(shellQuote).join(' '));
  const target = jobContainer(ctx, n);
  // A container that predates the verify mount may run without the dir; the probe below then names the fix.
  if (target) {
    try {
      ensureOwnDir(verifyDir(ctx.root, { issue: n }));
    } catch (e) {
      const reason = `could not prepare the verify dir: ${(e as Error).message}`;
      ctx.journal.append({ issue: n }, { kind: 'repro', reproduced: false, files: [], duration_ms: Date.now() - t0, reason });
      return { reason, log: '' };
    }
  }
  const path = await ctx.git.baseCheckout(worktree, gated.base, { write: files, remove: tests.filter((c) => c.status === 'D').map((c) => c.file) }, target ? verifyDir(ctx.root, { issue: n }) : undefined);
  let result: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean };
  let cleanup: string | undefined;
  try {
    if (target) await assertVisible(target, path);
    result = await runShell(command, path, verify.timeout ?? ctx.config.gate.timeout, logFile, { ...werkVars, WERK_VERIFY: 'repro' }, 'reproduction check', target);
  } finally {
    try {
      await ctx.git.removeBaseCheckout(worktree, path);
    } catch (e) {
      cleanup = (e as Error).message;
    }
  }
  const reproduced = result.code !== 0 || result.timedOut;
  const reason = reproduced ? undefined : `with the branch's test files on the base commit ${gated.base.slice(0, 7)}, \`${command}\` passed: no test the branch added or changed fails without the change`;
  ctx.journal.append({ issue: n }, {
    kind: 'repro',
    reproduced,
    files,
    duration_ms: Date.now() - t0,
    log: logFile,
    ...(reason ? { reason } : {}),
    ...(result.timedOut ? { timed_out: true as const } : {}),
    ...(!result.timedOut && result.code !== null ? { exit_code: result.code } : {}),
    ...(!result.timedOut && result.code === null && result.signal ? { signal: result.signal } : {}),
    ...(cleanup ? { cleanup_error: cleanup } : {}),
  });
  return reason === undefined ? undefined : { reason, log: tail(readFileNoFollow(logFile), 400) };
}

/**
 * Mutation testing of the lines the branch changed: the project's tool runs on a detached checkout of the gated head and writes
 * the surviving mutants to a result file. Returns the survivors on the changed lines, why the run failed, or undefined when
 * nothing survived or there was nothing to run. Journals one `mutation` entry; a git error throws.
 */
async function mutationCheck(ctx: Ctx, job: Job, gated: { head: string; base: string }, werkVars: Record<string, string>): Promise<{ survived: MutationResult['survived']; log: string } | { error: string } | undefined> {
  const n = job.issue;
  const { verify } = ctx.config;
  const worktree = job.worktree!;
  const t0 = Date.now();
  const ranges = (await ctx.git.addedRanges(worktree, gated.base)).filter((r) => !verify.tests.some((g) => matchesGlob(r.file, g)));
  if (!ranges.length) {
    ctx.journal.append({ issue: n }, { kind: 'mutation', files: [], mutants: 0, survived: [], duration_ms: Date.now() - t0, reason: 'no changed lines outside test files' });
    return undefined;
  }
  const files = [...new Set(ranges.map((r) => r.file))];
  const dir = ctx.store.jobDir(n);
  const target = jobContainer(ctx, n);
  // A sandboxed job's command writes where the container sees; it may plant anything there, so nothing planted is followed.
  const exchange = target ? verifyDir(ctx.root, { issue: n }) : dir;
  const rangesFile = join(exchange, 'mutation-ranges.txt');
  const outFile = join(exchange, 'mutation.json');
  const logFile = join(dir, 'mutation.log');
  const shown = (p: string) => relative(ctx.root, p) || p;
  try {
    if (target) ensureOwnDir(exchange);
    else mkdirSync(exchange, { recursive: true });
    writeFileNoFollow(rangesFile, ranges.map((r) => `${r.file}:${r.start}-${r.end}`).join('\n') + '\n');
    rmSync(outFile, { force: true });
  } catch (e) {
    // Something in the container-writable dir got in the way: a failed run like any other, not a crash.
    const error = `mutation run could not prepare ${shown(exchange)}: ${(e as Error).message}`;
    ctx.journal.append({ issue: n }, { kind: 'mutation', files, mutants: 0, survived: [], duration_ms: Date.now() - t0, error });
    return { error };
  }
  const vars: Record<string, string> = { files: files.map(shellQuote).join(' '), ranges: shellQuote(rangesFile), out: shellQuote(outFile) };
  const command = verify.mutation!.replace(/\{(files|ranges|out)\}/g, (_m, key: string) => vars[key]!);
  const path = await ctx.git.baseCheckout(worktree, gated.head, { write: [], remove: [] }, target ? exchange : undefined);
  let result: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean };
  let cleanup: string | undefined;
  try {
    if (target) await assertVisible(target, path);
    result = await runShell(command, path, verify.timeout ?? ctx.config.gate.timeout, logFile, { ...werkVars, WERK_VERIFY: 'mutation' }, 'mutation run', target);
  } finally {
    try {
      await ctx.git.removeBaseCheckout(worktree, path);
    } catch (e) {
      cleanup = (e as Error).message;
    }
  }
  const exit = result.timedOut ? 'timed out' : result.code !== null ? `exit ${result.code}` : result.signal ? `killed by ${result.signal}` : 'killed';
  let error: string | undefined;
  let parsed: MutationResult | undefined;
  if (result.timedOut) {
    error = `mutation run timed out after ${(verify.timeout ?? ctx.config.gate.timeout) / 1000}s; see ${shown(logFile)}`;
  } else {
    let json: unknown;
    try {
      json = JSON.parse(readFileNoFollow(outFile));
    } catch {
      json = undefined;
    }
    const r = MutationResult.safeParse(json);
    if (r.success) parsed = r.data;
    else error = `mutation run wrote no valid result to ${shown(outFile)} (${exit}); see ${shown(logFile)}`;
  }
  const survived = (parsed?.survived ?? []).filter((s) => ranges.some((r) => r.file === s.file && s.line >= r.start && s.line <= r.end)).map((s) => ({ file: s.file, line: s.line, description: s.description }));
  ctx.journal.append({ issue: n }, {
    kind: 'mutation',
    files,
    mutants: parsed?.mutants ?? 0,
    survived,
    duration_ms: Date.now() - t0,
    log: logFile,
    ...(error ? { error } : {}),
    ...(result.timedOut ? { timed_out: true as const } : {}),
    ...(!result.timedOut && result.code !== null ? { exit_code: result.code } : {}),
    ...(!result.timedOut && result.code === null && result.signal ? { signal: result.signal } : {}),
    ...(cleanup ? { cleanup_error: cleanup } : {}),
  });
  if (error) return { error };
  return survived.length ? { survived, log: tail(readFileNoFollow(logFile), 400) } : undefined;
}

export async function gate(ctx: Ctx, n: number): Promise<{ issue: number; pass: boolean; log: string; stage: Stage; carried?: { issue: number; branch: string }[]; repro?: string; mutation?: string }> {
  return refusing(ctx, () => n, () => gateJob(ctx, n).finally(closeAllProxies));
}

async function gateJob(ctx: Ctx, n: number): Promise<{ issue: number; pass: boolean; log: string; stage: Stage; carried?: { issue: number; branch: string }[]; repro?: string; mutation?: string }> {
  const job = jobOrFail(ctx, n);
  if (job.stage !== 'gate') throw new UsageError(`issue ${ref(ctx, n)} is in stage "${job.stage}", not "gate"`);
  if (!job.worktree) throw new Error(`issue ${ref(ctx, n)} has no worktree`);
  const logFile = join(ctx.store.jobDir(n), 'gate.log');
  // WERK_ISSUE tells the check it runs as werk's gate, e.g. to switch on CI-only rules.
  const werkVars = { WERK_ISSUE: String(n) };
  // A sandboxed job's commands run in its container: it must run before anything is journaled or rebased.
  await readyContainer(ctx, n, job.worktree);
  ctx.journal.append({ issue: n }, { kind: 'started', stage: 'gate', command: ctx.config.gate.command });
  // A base that moved during the build: rebase onto it first, so the gate runs (and records) the current base.
  // A conflicting rebase is aborted and the gate runs on the branch as built.
  // The builder's changed ranges are taken before the rebase, so base commits never count as addressing a finding.
  const answeringBefore = job.review.answering;
  let builtRanges: Range[] | null | undefined;
  if (!(await ctx.git.containsBase(job.worktree))) {
    if (answeringBefore?.head) {
      try {
        builtRanges = await ctx.git.changedRanges(job.worktree, answeringBefore.head);
      } catch (e) {
        if (e instanceof UnsafeGitConfigError) throw e;
        builtRanges = null;
      }
    }
    await ctx.git.rebaseOntoBase(job.worktree);
  }
  // What the gate checks: HEAD as it is before the command runs, and the base it contains.
  const gated = await ctx.git.revs(job.worktree);
  const t0 = Date.now();
  const { code, timedOut } = await runShell(ctx.config.gate.command, job.worktree, ctx.config.gate.timeout, logFile, werkVars, 'gate', jobContainer(ctx, n));
  const pass = code === 0 && !timedOut;
  // A passing check is not enough while the branch carries commits of other unfinished jobs.
  let carried: { issue: number; branch: string }[] = [];
  if (pass) {
    const others = ctx.store
      .all()
      .filter((j) => j.issue !== n && j.branch && j.branch !== job.branch && j.stage !== 'done' && j.stage !== 'rejected')
      .map((j) => ({ issue: j.issue, branch: j.branch! }));
    const hits = new Set(await ctx.git.carriedBranches(job.worktree, others.map((o) => o.branch)));
    carried = others.filter((o) => hits.has(o.branch));
  }
  // After werk's own rebase, a gate pass that left the patch as it was needs no new review.
  const rebasedFrom = job.feedback?.kind === 'rebased' ? job.feedback.from : undefined;
  const unchanged = pass && !carried.length && rebasedFrom !== undefined ? await ctx.git.patchUnchanged(job.worktree, rebasedFrom) : undefined;
  ctx.journal.append({ issue: n }, {
    kind: 'gate',
    pass,
    duration_ms: Date.now() - t0,
    log: logFile,
    ...(timedOut ? { timed_out: true } : {}),
    ...(carried.length ? { carried: carried.map((c) => c.issue) } : {}),
  });
  // Then the tests must show the change: the branch's test files fail on the base commit.
  const rebaseKept = unchanged === true && job.feedback?.kind === 'rebased';
  const repro =
    pass && !carried.length && !rebaseKept && ctx.config.verify.repro !== undefined && (job.intake?.type === 'fix' || job.intake?.type === 'feature')
      ? await reproCheck(ctx, job, gated, werkVars)
      : undefined;
  // Then the tests must pin the change: mutants of the changed lines must not survive them.
  const mutationRun =
    pass && !carried.length && !rebaseKept && !repro && ctx.config.verify.mutation !== undefined && (job.intake?.type === 'fix' || job.intake?.type === 'feature')
      ? await mutationCheck(ctx, job, gated, werkVars)
      : undefined;
  const mutation = mutationRun && 'survived' in mutationRun ? mutationRun : undefined;
  const mutationError = mutationRun && 'error' in mutationRun ? mutationRun.error : undefined;
  const mutationLine = mutation
    ? `${mutation.survived.length} mutant${mutation.survived.length === 1 ? '' : 's'} survived on the changed lines: ${mutation.survived.map((s) => `${s.file}:${s.line} (${s.description})`).join(', ')}`
    : mutationError;
  const log = readFileNoFollow(logFile);
  // The changed paths that steer later agents, from the status without rename detection: a rename into `.claude/` shows as its added path.
  let mergeHolds: string[] | undefined;
  if (pass) {
    const globs = holdGlobs(ctx.config);
    mergeHolds = globs.length ? [...new Set((await ctx.git.changedStatus(job.worktree, gated.base)).map((c) => c.file).filter((f) => globs.some((g) => matchesGlob(f, g))))].sort() : [];
  }
  const after = await ctx.store.withLock({ issue: n }, async () => {
    const current = jobOrFail(ctx, n);
    if (current.stage !== 'gate') throw new UsageError(`issue ${ref(ctx, n)} left the gate stage while the gate ran`);
    // Only when the hold changes what werk would do: a person merges anyway when the policy does not let werk.
    if (mergeHolds && mergePolicy(current, ctx.config)) {
      const before = current.mergeHolds ?? [];
      if (before.length !== mergeHolds.length || before.some((p, i) => p !== mergeHolds[i])) ctx.journal.append({ issue: n }, { kind: 'merge-hold', paths: mergeHolds });
    }
    // A pass back into review ends the builds that answer the last round: judge its findings now.
    const answering = current.review.answering;
    const unaddressed: (ReviewFinding & { reviewer: string })[] = [];
    const addressedFindings: (ReviewFinding & { reviewer: string })[] = [];
    const addressedReviewers: string[] = [];
    if (pass && !carried.length && !repro && !mutationRun && answering && !(unchanged && current.feedback?.kind === 'rebased')) {
      let ranges: Range[] | null = null;
      if (builtRanges !== undefined) ranges = builtRanges;
      else if (answering.head) {
        try {
          ranges = await ctx.git.changedRanges(job.worktree!, answering.head);
        } catch (e) {
          if (e instanceof UnsafeGitConfigError) throw e;
          ranges = null;
        }
      }
      for (const f of answering.findings) {
        const addressed = findingAddressed(f, ranges);
        if (f.severity === 'must' && addressed === false) unaddressed.push(f);
        if (addressed === true) addressedFindings.push(f);
        if (addressed !== false && !addressedReviewers.includes(f.reviewer)) addressedReviewers.push(f.reviewer);
        ctx.journal.append({ issue: n }, { ...findingEntry(f.reviewer, f, 'builder'), ...(addressed === undefined ? {} : { addressed }) });
      }
    }
    // Keep the feedback compact; the full log stays in gate.log.
    return advance(ctx, current, { type: 'gate', pass, log: tail(log, 400), ...(mergeHolds ? { mergeHolds } : {}), ...(carried.length ? { carried } : {}), ...(unchanged !== undefined ? { unchanged } : {}), ...(pass ? { gated } : {}), ...(repro ? { repro } : {}), ...(mutation ? { mutation } : {}), ...(mutationError !== undefined ? { mutationError } : {}), ...(unaddressed.length ? { unaddressed } : {}), ...(addressedFindings.length ? { addressed: addressedFindings } : {}), ...(addressedReviewers.length ? { addressedReviewers } : {}) });
  });
  return { issue: n, pass: pass && !carried.length && !repro && !mutationRun, log: logFile, stage: after.stage, ...(carried.length ? { carried } : {}), ...(repro ? { repro: repro.reason } : {}), ...(mutationLine !== undefined ? { mutation: mutationLine } : {}) };
}

const CHECK_LINES = 100;
const CHECK_CHARS = 4000;

/** The end of a check's output: its last 100 lines and at most 4000 characters, a cut marked. */
function checkTail(output: string): string {
  const text = output.trim();
  const lines = text.split('\n');
  let out = lines.slice(-CHECK_LINES).join('\n');
  let cut = lines.length > CHECK_LINES;
  if (out.length > CHECK_CHARS) {
    out = out.slice(-CHECK_CHARS);
    cut = true;
  }
  return cut ? `[… earlier output cut]\n${out}` : out;
}

/** The placeholders a check line may use. */
export const CHECK_PLACEHOLDERS = ['pr_url', 'pr_number', 'worktree', 'branch', 'base', 'issue'] as const;

/** Runs a check reviewer's command in the job's worktree and reports its result as that reviewer's review. */
export async function check(ctx: Ctx, n: number, reviewerName: string | undefined): Promise<{ issue: number; reviewer: string; pass: boolean; log: string; stage: Stage; waiting_for?: string[] }> {
  return refusing(ctx, () => n, () => checkJob(ctx, n, reviewerName).finally(closeAllProxies));
}

async function checkJob(ctx: Ctx, n: number, reviewerName: string | undefined): Promise<{ issue: number; reviewer: string; pass: boolean; log: string; stage: Stage; waiting_for?: string[] }> {
  const job = jobOrFail(ctx, n);
  if (job.stage !== 'review') throw new UsageError(`issue ${ref(ctx, n)} is in stage "${job.stage}", not "review"`);
  if (!reviewerName) throw new UsageError('check needs --reviewer <name>');
  const r = ctx.config.reviewers.find((x) => x.name === reviewerName);
  if (!r) throw new UsageError(`no reviewer named "${reviewerName}"`);
  if (r.check === undefined) throw new UsageError(`reviewer "${reviewerName}" is an agent, not a check`);
  if (!(job.review.pending ?? []).includes(reviewerName)) throw new UsageError(`reviewer "${reviewerName}" is not in this round (${(job.review.pending ?? []).join(', ')})`);
  if (!job.worktree) throw new Error(`issue ${ref(ctx, n)} has no worktree`);
  const worktree = job.worktree;
  const logFile = join(ctx.store.jobDir(n), `check.${reviewerName}.log`);
  const vars: Record<string, string> = {
    pr_url: job.pr?.url ?? '',
    pr_number: job.pr ? String(job.pr.number) : '',
    worktree,
    branch: job.branch ?? '',
    base: await ctx.git.diffBase(),
    issue: String(n),
  };
  const command = fill(r.check, vars);
  const timeout = r.timeout ?? ctx.config.gate.timeout;
  const werkVars = { WERK_ISSUE: String(n), WERK_REVIEWER: reviewerName };
  await readyContainer(ctx, n, worktree);
  ctx.journal.append({ issue: n }, { kind: 'started', stage: 'review', reviewer: reviewerName, command: r.check });
  const t0 = Date.now();
  const { code, signal, timedOut } = await runShell(command, worktree, timeout, logFile, werkVars, 'check', jobContainer(ctx, n));
  const pass = code === 0 && !timedOut;
  ctx.journal.append({ issue: n }, {
    kind: 'check',
    reviewer: reviewerName,
    pass,
    duration_ms: Date.now() - t0,
    log: logFile,
    ...(timedOut ? { timed_out: true as const } : {}),
    ...(code !== null ? { exit_code: code } : {}),
  });
  const output = checkTail(readFileNoFollow(logFile));
  const head = timedOut ? `check \`${command}\` timed out after ${timeout / 1000}s` : `check \`${command}\` failed (${code === null ? `killed by ${signal ?? 'a signal'}` : `exit ${code}`})`;
  const result: ReviewResult = pass ? { verdict: 'approve', findings: [] } : { verdict: 'changes', findings: [{ file: '', line: 0, severity: 'must', summary: output ? `${head}\n${output}` : head }] };
  const outcome = await ctx.store.withLock({ issue: n }, async () => {
    const current = jobOrFail(ctx, n);
    if (current.stage !== 'review' || !(current.review.pending ?? []).includes(reviewerName)) throw new UsageError(`issue ${ref(ctx, n)} left the review round while the check ran`);
    writeFileNoFollow(ctx.store.resultFile({ issue: n }, 'review', reviewerName, current.worktree), JSON.stringify(result, null, 2) + '\n');
    return reportReview(ctx, current, { reviewer: reviewerName }, true);
  });
  return { issue: n, reviewer: reviewerName, pass, log: logFile, stage: outcome.stage, ...(outcome.waiting_for ? { waiting_for: outcome.waiting_for } : {}) };
}

/** Issue numbers (ascending) of the jobs in `ready-to-merge` that werk will not merge itself: they wait for a person. */
export function awaitingReview(ctx: Ctx): number[] {
  return ctx.store
    .all()
    .filter((j) => j.stage === 'ready-to-merge' && !werkMerges(j, ctx.config))
    .map((j) => j.issue)
    .sort((a, b) => a - b);
}

/** What a job waits on, for a driver to act on: its own work, the gate, CI checks (then werk merges), or a person. */
export type WaitingOn = 'agent' | 'gate' | 'checks' | 'person' | 'slot' | null;

export function waitingOn(job: Job, config: Config): WaitingOn {
  if (job.held) return 'slot';
  switch (job.stage) {
    case 'ready':
      return 'slot';
    case 'gate':
      return 'gate';
    case 'ready-to-merge':
      return werkMerges(job, config) ? 'checks' : 'person';
    case 'spec-review':
    case 'needs-info':
    case 'needs-human':
      return 'person';
    default:
      return STAGE_KIND[job.stage] === 'agent' ? 'agent' : null;
  }
}

/** What the job waits for; `base` names the base branch of a local merge. */
export function waitingFor(job: Job, config: Config, jobs: Job[], base = 'the base branch'): string | null {
  if (job.held) {
    const blockers = config.limits.serialize_overlapping ? blockersOf(job, jobs) : [];
    if (!blockers.length) return 'a free slot';
    const files = [...new Set(blockers.flatMap((b) => b.files))].sort();
    return `${blockers.map((b) => issueRef(config.source, b.issue)).join(', ')} to merge first (overlapping files: ${files.join(', ')})`;
  }
  switch (job.stage) {
    case 'ready':
      return 'a free slot';
    case 'spec-review':
      return 'the card moved to the approved status';
    case 'ready-to-merge':
      if (config.merge.via === 'local') {
        if (werkMerges(job, config)) return `the gate to have passed on the branch at the current base; werk lands it on ${base} then`;
        return `a person to approve it: werk approve ${issueRef(config.source, job.issue)} (merge.via = "local", no PR)${mergePolicy(job, config) && job.mergeHolds?.length ? ` (holds: ${job.mergeHolds.join(', ')})` : ''}`;
      }
      if (werkMerges(job, config)) return 'the gate to have passed on the branch at the current base, and the PR\'s CI checks; werk merges once they pass';
      return mergePolicy(job, config) && job.mergeHolds?.length ? `a person to merge the PR (holds: ${job.mergeHolds.join(', ')})` : 'a person to merge the PR';
    case 'needs-info':
      return `an answer on the issue, then the card moved back to ready (${job.reason ?? ''})`;
    case 'needs-human':
      return `a person, then \`werk resume ${job.issue}\` or the card moved back to ready (${job.reason ?? ''})`;
    case 'gate':
      return 'the gate to run';
    default:
      return STAGE_KIND[job.stage] === 'agent' ? 'the agent' : null;
  }
}

/** Every job, finished ones (done, rejected) only with all; with since (epoch ms), only jobs with a journal entry at or after it. */
export function status(ctx: Ctx, all = false, since?: number, base?: string) {
  const entries = ctx.journal.read();
  const jobs = ctx.store
    .all()
    .filter((j) => all || STAGE_KIND[j.stage] !== 'end')
    .filter((j) => since === undefined || entries.some((e) => e.issue === j.issue && Date.parse(e.at) >= since));
  return jobs.map((j) => ({
    issue: j.issue,
    stage: j.stage,
    /** When the job entered its stage; null for a job older than the journal. */
    since: ctx.journal.last({ issue: j.issue }, 'transition', entries)?.at ?? null,
    counters: j.counters,
    worktree: j.worktree ?? null,
    pr: j.pr ?? null,
    waiting_on: waitingOn(j, ctx.config),
    waiting_for: waitingFor(j, ctx.config, ctx.store.all(), base),
    reviewers: j.stage === 'review' ? j.review.pending : undefined,
    findings: [
      ...(j.review.findings ?? []).map(({ reviewer, severity, file, line, summary }): StatusFinding => ({ reviewer, severity, file, line, summary })),
      ...(j.review.outside ?? []).map(({ reviewer, severity, file, line, summary }): StatusFinding => ({ reviewer, severity, file, line, summary, outside_diff: true })),
    ],
  }));
}

type Range = { file: string; start: number; end: number };

/** Whether the build's diff touched a finding's lines: true or false; undefined when it cannot be told (no file, or no ranges because git failed or no head was kept). */
export function findingAddressed(finding: { file: string; line: number }, ranges: Range[] | null): boolean | undefined {
  if (!finding.file || !ranges) return undefined;
  const inFile = ranges.filter((r) => r.file === finding.file);
  if (finding.line <= 0) return inFile.length > 0;
  return inFile.some((r) => r.start - FINDING_WINDOW <= finding.line && finding.line <= r.end + FINDING_WINDOW);
}

export function findingEntry(reviewer: string, f: { severity: 'must' | 'should'; file: string; line: number; summary: string }, to: 'builder' | 'pr') {
  const first = f.summary.split('\n')[0] ?? '';
  return { kind: 'finding' as const, reviewer, severity: f.severity, file: f.file, line: f.line, summary: first.length > 200 ? `${first.slice(0, 199)}…` : first, to };
}

type StatusFinding = { reviewer: string; severity: string; file: string; line: number; summary: string; outside_diff?: boolean };

/** One indented line per finding kept on a job, for the status and run summaries. */
export function findingLines(findings: StatusFinding[]): string[] {
  return findings.map((f) => `  finding [${f.severity}] ${f.file ? `${f.file}:${f.line} ` : ''}(${f.reviewer}${f.outside_diff ? ', outside the diff' : ''}): ${f.summary}`);
}

/** The driver started an agent action; the CLI cannot see that otherwise. Only journals. */
export function started(ctx: Ctx, subject: number | { issue: number }, opts: { reviewer?: string; session?: string }): { issue: number; stage: Stage; reviewer?: string };
export function started(ctx: Ctx, subject: Subject, opts: { reviewer?: string; session?: string }): { issue: number; stage: Stage; reviewer?: string } | { routine: string; stage: 'routine' };
export function started(ctx: Ctx, subject: number | Subject, opts: { reviewer?: string; session?: string }): { issue: number; stage: Stage; reviewer?: string } | { routine: string; stage: 'routine' } {
  const s: Subject = typeof subject === 'number' ? { issue: subject } : subject;
  if (isRoutine(s)) return startedRoutine(ctx, s.routine, opts);
  const n = s.issue;
  const job = jobOrFail(ctx, n);
  if (job.held) throw new UsageError(heldMessage(ctx, job, 'there is no agent to start yet'));
  if (STAGE_KIND[job.stage] !== 'agent') throw new UsageError(`issue ${ref(ctx, n)} is in stage "${job.stage}", which runs no agent`);
  let profile: string;
  if (job.stage === 'review') {
    const r = ctx.config.reviewers.find((x) => x.name === opts.reviewer);
    if (!opts.reviewer || !r || !(job.review.pending ?? []).includes(opts.reviewer)) {
      throw new UsageError(`in the review stage, started needs --reviewer with one of: ${(job.review.pending ?? []).join(', ')}`);
    }
    if (r.check !== undefined) throw new UsageError(checkReviewerMessage(r.name));
    profile = reviewerProfile(r, job.intake);
  } else {
    if (opts.reviewer) throw new UsageError(`--reviewer only applies to the review stage; issue ${ref(ctx, n)} is in "${job.stage}"`);
    profile = ctx.config.stages[job.stage as 'intake' | 'spec' | 'build'].agent;
  }
  const p = profileFor(ctx.config, profile);
  ctx.journal.append({ issue: n }, {
    kind: 'started',
    stage: job.stage,
    ...(opts.reviewer ? { reviewer: opts.reviewer } : {}),
    ...(opts.session ? { session: opts.session } : {}),
    profile,
    ...(p.model !== undefined ? { model: p.model } : { command: firstWord(p.command!) }),
  });
  return { issue: n, stage: job.stage, ...(opts.reviewer ? { reviewer: opts.reviewer } : {}) };
}

/**
 * `werk run` stopped a model agent that stalled or looped: the job goes to needs-human with the reason, the agent's session
 * kept so `resume` can continue it. `stage` is the stage of the action the agent ran for.
 */
export async function stopped(ctx: Ctx, n: number, opts: { stage?: Stage; reviewer?: string; session?: string; why: 'stall' | 'loop'; reason: string }): Promise<{ issue: number; stage: Stage }> {
  return refusing(ctx, () => n, () =>
    ctx.store.withLock({ issue: n }, async () => {
      const job = jobOrFail(ctx, n);
      if (STAGE_KIND[job.stage] !== 'agent' || (opts.stage !== undefined && job.stage !== opts.stage)) {
        throw new UsageError(`issue ${ref(ctx, n)} is in stage "${job.stage}"${opts.stage ? `, no longer in "${opts.stage}"` : ', which runs no agent'}; the stopped agent's result is not reported`);
      }
      if (job.stage === 'review' && !(opts.reviewer && (job.review.pending ?? []).includes(opts.reviewer))) {
        throw new UsageError(`reviewer "${opts.reviewer ?? ''}" is not in the review round of ${ref(ctx, n)} any more`);
      }
      if (opts.session) job.sessions[job.stage === 'review' ? `review:${opts.reviewer}` : job.stage] = opts.session;
      ctx.journal.append({ issue: n }, { kind: 'stopped', stage: job.stage, ...(opts.reviewer ? { reviewer: opts.reviewer } : {}), why: opts.why, reason: opts.reason, ...(opts.session ? { session: opts.session } : {}) });
      const after = await advance(ctx, job, { type: 'stopped', reason: opts.reason });
      return { issue: n, stage: after.stage };
    }),
  );
}

export async function resume(ctx: Ctx, n: number, answer?: string): Promise<{ issue: number; stage: Stage }> {
  return refusing(ctx, () => n, () => resumeJob(ctx, n, answer));
}

async function resumeJob(ctx: Ctx, n: number, answer: string | undefined): Promise<{ issue: number; stage: Stage }> {
  return ctx.store.withLock({ issue: n }, async () => {
    const job = jobOrFail(ctx, n);
    if (job.stage !== 'needs-human') throw new UsageError(`issue ${ref(ctx, n)} is in stage "${job.stage}", not "needs-human"`);
    if (answer !== undefined) {
      if (job.left !== 'build') throw new UsageError('--answer only applies to a job that left build');
      if (answer.trim() === '') throw new UsageError('--answer needs a non-empty answer');
    }
    const after = await advance(ctx, job, answer === undefined ? { type: 'resume' } : { type: 'resume', answer });
    return { issue: n, stage: after.stage };
  });
}

/** The name a person approves or rejects under: `git config user.name` in the main checkout, else the login name. */
async function approver(ctx: Ctx): Promise<string> {
  return (await ctx.git.userName()) || userInfo().username;
}

/** The refusals `approve` and `reject` share, in order: PR mode, then a stage other than ready-to-merge. */
function releasable(ctx: Ctx, job: Job, command: 'approve' | 'reject'): void {
  if (ctx.config.merge.via !== 'local') {
    throw new UsageError(`werk ${command} is for merge.via = "local"; ${job.pr ? `this job has PR #${job.pr.number} (${job.pr.url}): ` : ''}merge or close the PR on GitHub`);
  }
  if (job.stage !== 'ready-to-merge') throw new UsageError(`issue ${ref(ctx, job.issue)} is in stage "${job.stage}", not "ready-to-merge"`);
}

/**
 * `werk approve`: local mode, a person approves the gated commit of a job in ready-to-merge, then werk lands it as auto-merge does.
 * The approval names that commit only (`werkMerges` compares it with `gated.head`).
 */
export async function approve(ctx: Ctx, n: number): Promise<{ issue: number; stage: Stage; by: string; head: string; commit?: string; waiting_for?: string }> {
  return refusing(ctx, () => n, () =>
    ctx.store.withLock({ issue: n }, async () => {
      const job = jobOrFail(ctx, n);
      releasable(ctx, job, 'approve');
      if (!job.gated) throw new UsageError(`issue ${ref(ctx, n)} has no gated commit to approve`);
      const by = await approver(ctx);
      const head = job.gated.head;
      const approved = await advance(ctx, job, { type: 'approve', by });
      ctx.journal.append({ issue: n }, { kind: 'approved', by, head });
      // As auto-merge does: landing that is not possible now is left to the next `werk next` pass.
      const outcome = await landLocal(ctx, approved, true);
      const after = ctx.store.get(n)!;
      const commit = outcome === 'landed' ? ctx.journal.read().findLast((e) => e.issue === n && e.kind === 'effect' && e.effect === 'land') : undefined;
      return {
        issue: n,
        stage: after.stage,
        by,
        head,
        ...(commit && commit.kind === 'effect' && commit.commit ? { commit: commit.commit } : {}),
        ...(after.stage === 'ready-to-merge' ? { waiting_for: waitingFor(after, ctx.config, ctx.store.all(), await localBase(ctx)) ?? '' } : {}),
      };
    }),
  );
}

/** `werk reject`: local mode, a person sends a job in ready-to-merge to needs-human; `werk resume` brings it back. */
export async function reject(ctx: Ctx, n: number, reason?: string): Promise<{ issue: number; stage: Stage }> {
  return refusing(ctx, () => n, () =>
    ctx.store.withLock({ issue: n }, async () => {
      const job = jobOrFail(ctx, n);
      releasable(ctx, job, 'reject');
      if (reason !== undefined && reason.trim() === '') throw new UsageError('--reason needs a non-empty reason');
      const by = await approver(ctx);
      const after = await advance(ctx, job, reason === undefined ? { type: 'reject', by } : { type: 'reject', by, reason });
      return { issue: n, stage: after.stage };
    }),
  );
}

/** The path of the job's spec.md, the one `readSpec` and the `write-spec` effect use. */
const specPath = (ctx: Ctx, n: number): string => join(ctx.store.jobDir(n), 'spec.md');

/** Checks that a job can have its spec edited and returns it with the current spec text; throws a usage error otherwise. */
function editableSpec(ctx: Ctx, n: number): { job: Job; current: string } {
  const job = jobOrFail(ctx, n);
  if (job.stage === 'done' || job.stage === 'rejected') throw new UsageError(`issue ${ref(ctx, n)} is in stage "${job.stage}"; its spec cannot be edited`);
  const p = specPath(ctx, n);
  // lstat, not exists: a dangling link is an entry, and reading it is refused with an error naming the path.
  if (!lstatSync(p, { throwIfNoEntry: false })) throw new UsageError(`issue ${ref(ctx, n)} has no spec yet`);
  return { job, current: readFileNoFollow(p) };
}

/** The job's current spec.md, for `werk spec edit` to hand to an editor. Same refusals as `editSpec`. */
export function currentSpec(ctx: Ctx, n: number): string {
  return editableSpec(ctx, n).current;
}

/**
 * `werk spec edit`: replaces the job's spec.md with `markdown`, journals `spec-edited` and posts the new spec on the issue. The stage and
 * the rest of the job stay as they are. The next prompt werk writes reads the new spec; a prompt already written is not rewritten.
 */
export async function editSpec(ctx: Ctx, n: number, markdown: string): Promise<{ issue: number; stage: Stage; path: string; changed: boolean }> {
  return refusing(ctx, () => n, () =>
    ctx.store.withLock({ issue: n }, async () => {
      // The editor ran before the lock: check the job and its stage again.
      const { job, current } = editableSpec(ctx, n);
      const path = specPath(ctx, n);
      if (markdown.trim() === '') throw new UsageError('the spec is empty; nothing changed');
      if (markdown === current) return { issue: n, stage: job.stage, path, changed: false };
      writeFileNoFollow(path, markdown);
      ctx.journal.append({ issue: n }, { kind: 'spec-edited', path });
      await ctx.source.comment(n, `**werk** · spec edited with \`werk spec edit\`; this replaces the earlier spec.\n\n${markdown}`);
      return { issue: n, stage: job.stage, path, changed: true };
    }),
  );
}

export async function drop(ctx: Ctx, n: number, dryRun: boolean): Promise<{ issue: number; dry_run: boolean; steps: string[] }> {
  return refusing(ctx, () => n, () => dropJob(ctx, n, dryRun));
}

async function dropJob(ctx: Ctx, n: number, dryRun: boolean): Promise<{ issue: number; dry_run: boolean; steps: string[] }> {
  return ctx.store.withLock({ issue: n }, async () => {
    const job = jobOrFail(ctx, n);
    const steps: string[] = [];
    if (usesSandbox(ctx.config)) {
      steps.push(`remove container ${containerName(ctx.root, { issue: n })}`);
      if (!dryRun) for (const w of await removeJobSandbox(ctx.root, { issue: n })) console.error(`werk: warning: ${ref(ctx, n)}: ${w}`);
    }
    if (job.worktree) steps.push(await ctx.worktrees.remove(job.worktree, job.branch, { dryRun, deleteBranch: false }));
    steps.push(`clear state for ${ref(ctx, n)}`);
    if (!dryRun) {
      ctx.store.remove(n);
      ctx.journal.append({ issue: n }, { kind: 'dropped' });
    }
    return { issue: n, dry_run: dryRun, steps };
  });
}

// ── routines ───────────────────────────────────────────────────────────────

/** What `report` returns for a routine: the issues it filed and the proposals it skipped. */
export interface RoutineOutcome {
  routine: string;
  stage: 'routine';
  filed: number[];
  skipped: Skipped[];
}

const HANDOUT_BUSY = 'the routine hand-out is locked by another werk process';
const handoutLock = (ctx: Ctx): string => {
  mkdirSync(ctx.store.dir, { recursive: true });
  return join(ctx.store.dir, 'routines.lock');
};

function routineOf(ctx: Ctx, name: string): Routine {
  const r = ctx.routines.find((x) => x.name === name);
  if (!r) throw new UsageError(`no routine "${name}"`);
  return r;
}

/** `.werk/state/routines/<name>/attempt.json`; nothing is created. */
const attemptPath = (ctx: Ctx, name: string): string => join(ctx.store.dir, 'routines', name, 'attempt.json');

const filingDeps = (ctx: Ctx): FilingDeps => ({ source: ctx.source, journal: ctx.journal, ref: (n) => ref(ctx, n) });

/** Removes the checkout of a routine's attempt and clears it from the record. A checkout already gone is fine; one that stays is warned about and kept in the record. */
async function endCheckout(ctx: Ctx, name: string): Promise<void> {
  const file = attemptPath(ctx, name);
  const rec = readAttempt(file);
  if (!rec?.checkout) return;
  try {
    await ctx.git.removeBaseCheckout(ctx.root, rec.checkout);
  } catch (e) {
    if (existsSync(rec.checkout)) {
      console.error(`werk: warning: routine ${name}: could not remove its checkout ${rec.checkout}: ${(e as Error).message}`);
      return;
    }
  }
  const { checkout: _checkout, ...rest } = rec;
  writeAttempt(file, rest);
}

/** The profile a routine's `agent` resolves to (`agent: review` may fall back to the code reviewer's); a ConfigError for an unknown name. */
function routineProfileOf(ctx: Ctx, agent: string): { name: string; profile: Profile } {
  const p = routineProfile(ctx.config, agent);
  if (!p) throw new ConfigError(`no agent profile named "${agent}"`);
  return p;
}

function startedFor(ctx: Ctx, r: Routine, attempt: string): Extract<JournalEvent, { kind: 'started' }> {
  if (r.agent === undefined) return { kind: 'started', stage: 'routine', attempt, command: firstWord(r.command!) };
  const { name, profile: p } = routineProfileOf(ctx, r.agent);
  return { kind: 'started', stage: 'routine', attempt, profile: name, ...(p.model !== undefined ? { model: p.model } : { command: firstWord(p.command!) }) };
}

/** Writes the attempt record, then journals `started`: the attempt is running from here. Returns its id. */
function beginAttempt(ctx: Ctx, r: Routine): string {
  const id = randomUUID();
  writeAttempt(attemptPath(ctx, r.name), { id, started: new Date().toISOString(), kind: r.agent !== undefined ? 'agent' : 'command' });
  ctx.journal.append({ routine: r.name }, startedFor(ctx, r, id));
  return id;
}

/** Ends the attempt as failed: `abandoned`, the checkout removed. */
async function failAttempt(ctx: Ctx, name: string, error: string): Promise<void> {
  ctx.journal.append({ routine: name }, { kind: 'abandoned', stage: 'routine', error });
  await endCheckout(ctx, name);
}

/**
 * Under the hand-out lock: removes the checkouts of attempts that ended, then abandons the attempts past their timeout, unless
 * their caller still runs them (`callerRuns` holds the result files of the actions it runs) or a live process holds them.
 */
async function sweepRoutines(ctx: Ctx, now: number, callerRuns?: ReadonlySet<string>): Promise<void> {
  const live = runningActions(ctx.journal.read());
  for (const r of ctx.routines) {
    const rec = readAttempt(attemptPath(ctx, r.name));
    const run = runningAttempt(live, r.name);
    if (rec?.checkout && (run === undefined || run.attempt !== rec.id)) await endCheckout(ctx, r.name);
    if (run === undefined) continue;
    const held = (rec?.checkout !== undefined && callerRuns?.has(join(rec.checkout, EXCHANGE_DIR, 'routine.result.json')) === true) || ctx.store.liveAgents({ routine: r.name }).length > 0;
    if (attemptRunning(Date.parse(run.at), r.timeoutMs, now, held)) continue;
    ctx.journal.append({ routine: r.name }, { kind: 'abandoned', stage: 'routine', error: `no report within ${r.timeout}` });
    if (rec?.id === run.attempt) await endCheckout(ctx, r.name);
  }
}

/** The agent action of a routine whose attempt has a checkout; writes nothing. */
function routineAgentAction(ctx: Ctx, r: Routine, checkout: string): Action {
  const subject = { routine: r.name };
  const prompt_file = ctx.store.promptFile(subject, 'routine', undefined, checkout);
  const result_file = ctx.store.resultFile(subject, 'routine', undefined, checkout);
  const vars = { prompt_file, result_file, worktree: checkout, job_dir: ctx.store.exchangeDir(subject, checkout), usage_file: ctx.store.usageFile(subject, 'routine', undefined, checkout) };
  const { name, profile } = routineProfileOf(ctx, r.agent!);
  return { subject, stage: 'routine', kind: 'agent', agent: agentSpec(name, profile, vars, null), worktree: checkout, cwd: checkout, prompt_file, result_file, session: null, return: null, runner: ctx.runner };
}

/** The earlier issues of a routine for its prompt, with their states from the source. */
async function earlierOf(ctx: Ctx, name: string): Promise<string> {
  const filed = filedBy(ctx.journal.read(), name);
  const states = await ctx.source.states([...new Set(filed.map((f) => f.number))]);
  return earlierIssues(filed, states, Date.now(), (n) => ref(ctx, n));
}

/** A fresh detached checkout of the base for a routine's attempt, recorded in its attempt record. Never a job's worktree. */
async function routineCheckout(ctx: Ctx, name: string): Promise<{ checkout: string; base: string }> {
  await ctx.git.fetchBase();
  const base = await ctx.git.diffBase();
  const checkout = await ctx.git.baseCheckout(ctx.root, base, { write: [], remove: [] });
  const file = attemptPath(ctx, name);
  writeAttempt(file, { ...readAttempt(file)!, checkout });
  await excludeExchangeDir(checkout);
  return { checkout, base };
}

/** An agent routine's checkout, its `context` outputs and its prompt file; returns its action. The attempt record must exist. Throws what fails the attempt. */
async function prepareRoutineAgent(ctx: Ctx, r: Routine): Promise<Action> {
  const { checkout, base } = await routineCheckout(ctx, r.name);
  const context = await runContext(r.context, ctx.root, r.timeoutMs);
  const action = routineAgentAction(ctx, r, checkout);
  writeFileNoFollow(action.prompt_file!, routinePrompt(ctx.root, r, { cwd: checkout, base, resultFile: action.result_file!, context, earlier: await earlierOf(ctx, r.name) }));
  return action;
}

/** Starts an attempt of a due routine and builds its action; undefined when building it failed (journaled, checkout removed). */
async function startRoutine(ctx: Ctx, r: Routine): Promise<Action | undefined> {
  const id = beginAttempt(ctx, r);
  if (r.agent === undefined) {
    return { subject: { routine: r.name }, stage: 'routine', kind: 'exec', command: `werk -C ${shellQuote(ctx.root)} routine run ${r.name} --attempt ${id}`, worktree: null, cwd: ctx.root, session: null, return: null, runner: ctx.runner };
  }
  try {
    return await prepareRoutineAgent(ctx, r);
  } catch (e) {
    const error = (e as Error).message;
    await failAttempt(ctx, r.name, error);
    console.error(`werk: routine ${r.name}: ${error}`);
    return undefined;
  }
}

/**
 * The routine actions of a call: the due routines, most overdue first, as many as `[routines] per_run` allows (minus the attempts started
 * since the run began, or without a run start the ones running), each started under the non-waiting hand-out lock. A busy lock hands out nothing.
 */
async function routineActions(ctx: Ctx, opts: NextOptions, callerRuns?: ReadonlySet<string>): Promise<Action[]> {
  const perRun = ctx.config.routines.per_run;
  if (perRun === 0 || !ctx.routines.some((r) => !r.off)) return [];
  mkdirSync(ctx.store.dir, { recursive: true });
  try {
    return await withPidLock(handoutLock(ctx), 0, HANDOUT_BUSY, async () => {
      const now = Date.now();
      await sweepRoutines(ctx, now, callerRuns);
      // Read again after the sweep: what is due now is decided on this journal.
      const entries = ctx.journal.read();
      const live = runningActions(entries);
      const runningNow = [...live.values()].filter((e) => e.routine !== undefined).length;
      const startedSince = opts.runStart === undefined ? 0 : entries.filter((e) => e.routine !== undefined && e.kind === 'started' && e.stage === 'routine' && Date.parse(e.at) >= opts.runStart!).length;
      const budget = Math.min(perRun - runningNow, opts.runStart === undefined ? Infinity : perRun - startedSince);
      const due = dueOrder(
        ctx.routines
          .map((r) => ({ r, name: r.name, everyMs: r.everyMs, last: lastAttempt(entries, r.name), running: runningAttempt(live, r.name) }))
          // A running attempt that is still here after the sweep is running, whatever its age.
          .filter((x) => isDue(x.r, { ...(x.last !== undefined ? { last: x.last } : {}), ...(x.running ? { running: Date.parse(x.running.at) } : {}) }, now, true)),
      );
      const out: Action[] = [];
      for (const { r } of due) {
        if (out.length >= budget) break;
        const a = await startRoutine(ctx, r);
        if (a) out.push(a);
      }
      return out;
    });
  } catch (e) {
    if (e instanceof Error && e.message === HANDOUT_BUSY) return [];
    throw e;
  }
}

/** The running attempt of a routine and its record, or a usage error. */
function runningRoutine(ctx: Ctx, name: string): { routine: Routine; run: StartedEntryOf; rec: AttemptRecord } {
  const routine = routineOf(ctx, name);
  const run = runningAttempt(runningActions(ctx.journal.read()), name);
  const rec = readAttempt(attemptPath(ctx, name));
  if (!run || !rec || run.attempt !== rec.id) throw new UsageError(`routine ${name} has no running attempt; werk next hands one out when it is due`);
  return { routine, run, rec };
}

type StartedEntryOf = NonNullable<ReturnType<typeof runningAttempt>>;

/** `werk agent routine:<name>`: the agent action of the running attempt, rebuilt from its record and the prompt `next` wrote. */
async function routineAgentActionFor(ctx: Ctx, name: string, reviewer?: string): Promise<Action> {
  if (reviewer) throw new UsageError(`--reviewer only applies to the review stage; routine ${name} runs one agent`);
  const r = routineOf(ctx, name);
  if (r.agent === undefined) throw new UsageError(`routine ${name} is a command routine: it runs no agent`);
  const { name: profile, profile: p } = routineProfileOf(ctx, r.agent);
  if (p.sandbox === undefined) throw new UsageError(`profile "${profile}" has no sandbox; a driver runs it itself`);
  if (p.model !== undefined && ctx.config.run.model_command === undefined) throw new UsageError(modelCommandMissing(profile, p.model));
  const { rec } = runningRoutine(ctx, name);
  if (!rec.checkout) throw new UsageError(`routine ${name}: the running attempt has no checkout`);
  const a = routineAgentAction(ctx, r, rec.checkout);
  if (!lstatSync(a.prompt_file!, { throwIfNoEntry: false })?.isFile()) throw new UsageError(`routine ${name}: the prompt file ${a.prompt_file} is missing`);
  return a;
}

/** `werk started routine:<name>`: the hand-out already journaled the attempt, so this only checks that it runs. */
export function startedRoutine(ctx: Ctx, name: string, opts: { reviewer?: string }): { routine: string; stage: 'routine' } {
  if (opts.reviewer) throw new UsageError(`--reviewer only applies to the review stage; routine ${name} runs one agent`);
  runningRoutine(ctx, name);
  return { routine: name, stage: 'routine' };
}

/** What a report of a routine fails with: the attempt is abandoned, its checkout removed, and the command exits 1. */
async function failReport(ctx: Ctx, name: string, error: string): Promise<never> {
  await failAttempt(ctx, name, error);
  throw new Error(`routine ${name} failed: ${error}`);
}

/**
 * `werk report routine:<name>`: reads the result the agent wrote in the attempt's checkout. A missing or blank file fails the attempt
 * (exit 1, no rerun); an invalid one is a usage error and the attempt keeps running; a valid one files its proposals, ends the attempt and removes the checkout.
 */
async function reportRoutine(ctx: Ctx, name: string, opts: ReportOptions): Promise<RoutineOutcome> {
  if (opts.reviewer || opts.failed) throw new UsageError(`--reviewer and --failed only apply to issues; routine ${name} runs one agent`);
  return ctx.store.withLock({ routine: name }, async () => {
    const { routine: r, rec } = runningRoutine(ctx, name);
    if (r.agent === undefined) throw new UsageError(`routine ${name} is a command routine: werk routine run reports it`);
    if (!rec.checkout) throw new UsageError(`routine ${name}: the running attempt has no checkout`);
    const file = ctx.store.resultFile({ routine: name }, 'routine', undefined, rec.checkout);
    if (!lstatSync(file, { throwIfNoEntry: false })) return failReport(ctx, name, `result file ${file} does not exist`);
    let text: string;
    try {
      text = readFileNoFollow(file);
    } catch (e) {
      return failReport(ctx, name, `result file ${(e as Error).message}`);
    }
    if (text.trim() === '') return failReport(ctx, name, `result file ${file} is empty`);
    const usage = routineUsage(ctx, name, rec, opts);
    const entry = { kind: 'report' as const, stage: 'routine' as const, ...(opts.session ? { session: opts.session } : {}), ...(usage ? { usage } : {}) };
    const parsed = parseRoutineResult(text);
    if (!parsed.ok) {
      ctx.journal.append({ routine: name }, { ...entry, valid: false, error: parsed.error });
      throw new UsageError(`invalid routine result for routine ${name}: ${parsed.error}`);
    }
    let out: { filed: number[]; skipped: Skipped[] };
    try {
      out = 'noop' in parsed.value ? { filed: [], skipped: [] } : await fileProposals(filingDeps(ctx), r, parsed.value.proposals);
    } catch (e) {
      return failReport(ctx, name, `filing failed: ${(e as Error).message}`);
    }
    ctx.journal.append({ routine: name }, { ...entry, valid: true });
    await endCheckout(ctx, name);
    return { routine: name, stage: 'routine', ...out };
  });
}

/** The tokens an agent routine used: what the driver says, else the usage file its command wrote (read once). */
function routineUsage(ctx: Ctx, name: string, rec: AttemptRecord, opts: ReportOptions): Usage | undefined {
  if (opts.tokens !== undefined) return { tokens: opts.tokens, source: 'driver' };
  if (opts.usage !== undefined) return opts.usage;
  const file = ctx.store.usageFile({ routine: name }, 'routine', undefined, rec.checkout);
  if (!existsSync(file)) return undefined;
  let u: Usage | null;
  try {
    u = parseUsageFile(readFileNoFollow(file));
  } catch {
    u = null;
  }
  rmSync(file, { force: true });
  return u ?? undefined;
}

/** `werk run` stopped a routine's agent that stalled or looped: the attempt is abandoned and its checkout removed. */
async function stoppedRoutine(ctx: Ctx, name: string, opts: { session?: string; why: 'stall' | 'loop'; reason: string }): Promise<{ stage: 'routine' }> {
  return ctx.store.withLock({ routine: name }, async () => {
    runningRoutine(ctx, name);
    ctx.journal.append({ routine: name }, { kind: 'stopped', stage: 'routine', why: opts.why, reason: opts.reason, ...(opts.session ? { session: opts.session } : {}) });
    await failAttempt(ctx, name, opts.reason);
    return { stage: 'routine' };
  });
}

/** The routine's own handling of the actions the runner drives: what `routineHandler` in run.ts calls. */
export const routineOps = { agentAction: routineAgentActionFor, report: reportRoutine, started: startedRoutine, stopped: stoppedRoutine, endCheckout };

// ── werk routine run ───────────────────────────────────────────────────────

/** The usage error for a hand-out lock that stays busy. */
const lockBusy = (ctx: Ctx): string => `the routine hand-out is locked (${handoutLock(ctx)}); remove it if no werk process is running`;

/**
 * `werk routine run <name>`, the part before anything runs: checks that the routine is on, then starts an attempt (under the hand-out lock, waiting up to 30 s, refusing
 * while one runs) or, with `attempt`, takes the one `werk next` handed out. An agent routine comes with its action, built; a failure to build it ends the attempt
 * and comes back as `failed`. Throws a usage error for a werk error: nothing is journaled then.
 */
export async function routineBegin(ctx: Ctx, name: string, opts: { attempt?: string }): Promise<{ routine: Routine; action?: Action; failed?: string }> {
  const r = routineOf(ctx, name);
  if (r.off) throw new UsageError(`routine ${name} is off (${r.off})`);
  if (r.agent !== undefined) {
    const { name: profile, profile: p } = routineProfileOf(ctx, r.agent);
    if (p.model !== undefined && ctx.config.run.model_command === undefined) throw new UsageError(modelCommandMissing(profile, p.model));
  }
  if (opts.attempt !== undefined) {
    const run = runningAttempt(runningActions(ctx.journal.read()), name);
    const rec = readAttempt(attemptPath(ctx, name));
    if (!run || !rec || rec.id !== opts.attempt || run.attempt !== opts.attempt) throw new UsageError(`--attempt ${opts.attempt} does not name the running attempt of routine ${name}`);
  } else {
    try {
      await withPidLock(handoutLock(ctx), 30_000, HANDOUT_BUSY, async () => {
        await sweepRoutines(ctx, Date.now());
        const run = runningAttempt(runningActions(ctx.journal.read()), name);
        if (run) throw new UsageError(`routine ${name} has a running attempt (started ${clock(run.at)}); wait for its report, or for its timeout (${r.timeout})`);
        beginAttempt(ctx, r);
      });
    } catch (e) {
      if (e instanceof Error && e.message === HANDOUT_BUSY) throw new UsageError(lockBusy(ctx));
      throw e;
    }
  }
  if (r.agent === undefined) return { routine: r };
  const rec = readAttempt(attemptPath(ctx, name))!;
  if (opts.attempt !== undefined && rec.checkout) return { routine: r, action: routineAgentAction(ctx, r, rec.checkout) };
  try {
    return { routine: r, action: await prepareRoutineAgent(ctx, r) };
  } catch (e) {
    const failed = (e as Error).message;
    await failAttempt(ctx, name, failed);
    return { routine: r, failed };
  }
}

/** Runs a command routine's command in a fresh checkout, then files what it printed and reports, or abandons the attempt. The attempt is running. Exit code 0 ran, 1 failed. */
export async function routineCommand(ctx: Ctx, name: string): Promise<{ code: 0 | 1; out?: RoutineOutcome; error?: string }> {
  const r = routineOf(ctx, name);
  // A live marker: the hand-out leaves an attempt this process runs alone, whatever its age.
  const other = ctx.store.claimLiveMarker({ routine: name }, 'routine');
  if (other !== undefined) throw new UsageError(`routine ${name} already runs in another werk process${typeof other === 'number' ? ` (pid ${other})` : ''}`);
  try {
    let error: string | undefined;
    let proposals: Extract<Awaited<ReturnType<typeof runRoutineCommand>>, { ok: true }>['proposals'] = [];
    try {
      const { checkout } = await routineCheckout(ctx, name);
      const outcome = await runRoutineCommand(r, checkout, join(ctx.store.subjectDir({ routine: name }), 'routine.run.log'));
      if (outcome.ok) proposals = outcome.proposals;
      else error = outcome.error;
    } catch (e) {
      error = (e as Error).message;
    }
    if (error !== undefined) {
      await failAttempt(ctx, name, error);
      return { code: 1, error: `routine ${name} failed: ${error}` };
    }
    return await ctx.store.withLock({ routine: name }, async () => {
      let out: { filed: number[]; skipped: Skipped[] };
      try {
        out = proposals.length ? await fileProposals(filingDeps(ctx), r, proposals) : { filed: [], skipped: [] };
      } catch (e) {
        const why = `filing failed: ${(e as Error).message}`;
        await failAttempt(ctx, name, why);
        return { code: 1 as const, error: `routine ${name} failed: ${why}` };
      }
      ctx.journal.append({ routine: name }, { kind: 'report', stage: 'routine', valid: true });
      await endCheckout(ctx, name);
      return { code: 0 as const, out: { routine: name, stage: 'routine' as const, ...out } };
    });
  } finally {
    ctx.store.removeLiveMarker({ routine: name }, 'routine');
  }
}

/** `werk routine run <name> --dry-run`: changes nothing. A command routine runs in a checkout (removed after) and says what it would file; an agent routine gives its prompt. */
export async function routineDryRun(ctx: Ctx, name: string): Promise<{ prompt?: string; file?: { title: string; fp: string }[]; skipped?: Skipped[]; error?: string }> {
  const r = routineOf(ctx, name);
  if (r.off) throw new UsageError(`routine ${name} is off (${r.off})`);
  await ctx.git.fetchBase();
  const base = await ctx.git.diffBase();
  if (r.agent !== undefined) {
    try {
      const context = await runContext(r.context, ctx.root, r.timeoutMs);
      return { prompt: routinePrompt(ctx.root, r, { cwd: `<a fresh checkout of ${base}>`, base, resultFile: `<that checkout>/${EXCHANGE_DIR}/routine.result.json`, context, earlier: await earlierOf(ctx, name) }) };
    } catch (e) {
      if (e instanceof ContextFailure) return { error: e.message };
      throw e;
    }
  }
  const checkout = await ctx.git.baseCheckout(ctx.root, base, { write: [], remove: [] });
  try {
    const outcome = await runRoutineCommand(r, checkout, undefined);
    if (!outcome.ok) return { error: outcome.error };
    const plan = await planFiling(filingDeps(ctx), r, outcome.proposals);
    return { file: plan.file.map((p) => ({ title: p.title, fp: p.fp })), skipped: plan.skipped };
  } finally {
    await ctx.git.removeBaseCheckout(ctx.root, checkout).catch(() => undefined);
  }
}

// ── werk routines ──────────────────────────────────────────────────────────

export interface RoutineRow {
  name: string;
  origin: Routine['origin'];
  kind: 'agent' | 'command';
  /** The agent profile of an agent routine. */
  agent?: string;
  every: string;
  state: 'on' | 'off' | 'running';
  /** Why a routine is off. */
  reason?: string;
  last_attempt: string | null;
  due: boolean;
  /** Its open issues; null when the source lookup failed. */
  issues: number[] | null;
}

/** A routine's state without the source: what the journal and the live agents say. */
export type RoutineState = Omit<RoutineRow, 'issues'> & {
  /** Epoch ms of the last attempt. */
  last?: number;
  /** How the last attempt went; an unfinished one that no longer runs counts as failed. */
  outcome?: { outcome: 'filed' | 'noop' | 'failed' | 'running'; filed: number; error?: string };
};

/** One state per routine, in `ctx.routines` order (by name); no source call. `now` is for tests. */
export function routineStates(ctx: Ctx, now = Date.now()): RoutineState[] {
  const entries = ctx.journal.read();
  const live = runningActions(entries);
  return ctx.routines.map((r): RoutineState => {
    const run = runningAttempt(live, r.name);
    const running = run !== undefined && attemptRunning(Date.parse(run.at), r.timeoutMs, now, ctx.store.liveAgents({ routine: r.name }).length > 0);
    const last = lastAttempt(entries, r.name);
    const o = lastOutcome(entries, r.name);
    return {
      name: r.name,
      origin: r.origin,
      kind: r.agent !== undefined ? 'agent' : 'command',
      ...(r.agent !== undefined ? { agent: r.agent } : {}),
      every: r.every,
      state: running ? 'running' : r.off ? 'off' : 'on',
      ...(r.off && !running ? { reason: r.off } : {}),
      last_attempt: last === undefined ? null : new Date(last).toISOString(),
      due: !running && isDue(r, { ...(last !== undefined ? { last } : {}) }, now),
      ...(last !== undefined ? { last } : {}),
      ...(o ? { outcome: { outcome: o.outcome === 'running' && !running ? 'failed' : o.outcome, filed: o.filed, ...(o.error !== undefined ? { error: o.error } : {}) } } : {}),
    };
  });
}

/** The names of the routines `werk status` says are due, sorted. */
export function dueRoutines(ctx: Ctx, now = Date.now()): string[] {
  return routineStates(ctx, now).filter((r) => r.due).map((r) => r.name);
}

/** The open issues per routine (its `filed` lines, states from the source), one `states` call; null for a routine when the lookup failed. */
async function openIssues(ctx: Ctx, entries: JournalEntry[]): Promise<Map<string, number[] | null>> {
  const filed = new Map(ctx.routines.map((r) => [r.name, [...new Set(filedBy(entries, r.name).map((f) => f.number))]]));
  const all = [...new Set([...filed.values()].flat())];
  let states: Map<number, { open: boolean }> | undefined;
  try {
    states = await ctx.source.states(all);
  } catch {
    states = undefined;
  }
  return new Map([...filed].map(([name, nums]) => [name, states ? nums.filter((n) => states.get(n)?.open).sort((a, b) => a - b) : null]));
}

/** One row per routine, sorted by name. `now` is for tests. */
export async function routinesTable(ctx: Ctx, now = Date.now()): Promise<RoutineRow[]> {
  const entries = ctx.journal.read();
  const open = await openIssues(ctx, entries);
  return routineStates(ctx, now).map(({ last: _l, outcome: _o, ...row }): RoutineRow => ({ ...row, issues: open.get(row.name) ?? null }));
}

/** The routines `werk log --stats` and the dashboard show: every routine that is on, and every off one with an attempt; one `states` call, `open: null` when it fails. */
export async function routineStats(ctx: Ctx, now = Date.now()): Promise<RoutineStat[]> {
  const rows = routineStates(ctx, now).filter((r) => !ctx.routines.find((x) => x.name === r.name)!.off || r.last !== undefined);
  if (!rows.length) return [];
  const open = await openIssues(ctx, ctx.journal.read());
  return rows.map((r): RoutineStat => {
    const off = ctx.routines.find((x) => x.name === r.name)!.off;
    return {
      name: r.name,
      last_attempt: r.last_attempt,
      outcome: r.outcome?.outcome ?? null,
      filed: r.outcome?.filed ?? 0,
      ...(r.outcome?.error !== undefined ? { error: r.outcome.error } : {}),
      ...(off ? { off } : {}),
      open: open.get(r.name) ?? null,
    };
  });
}

/** The effective file of a routine, verbatim. */
export function routineText(ctx: Ctx, name: string): string {
  return routineOf(ctx, name).text;
}
