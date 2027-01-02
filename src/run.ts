// `werk run`: the driver loop of skills/werk/LOOP.md as werk's own code, for projects whose agent profiles are
// `command` profiles, or model profiles with `[run] model_command`; a profile with `sandbox` runs in a container. It calls the engine
// in process and writes state only through `started`, `report` and `stopped` (plus the `abandoned` journal line for an action it
// leaves for a person). A model agent's stdout is read as Claude Code's stream-json: a readable log per action, its session id and
// usage, and a stop for an agent that stalls or loops.
//
// `werk agent` runs one sandboxed action for a session driver (`runAgent`). Both drivers call the same per-action code
// (`createRunner`): starting an action, its stream and stops, and handling its result, so they cannot drift apart.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, type FSWatcher, lstatSync, mkdirSync, statSync, watch as fsWatch, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentInJobContainer, buildSandbox, type Config, ConfigError, loadConfig } from './config.js';
import * as engine from './engine.js';
import { type Action, type Ctx, UsageError } from './engine.js';
import { entrySubject, isIssue, isRoutine, type Subject, subjectKey, subjectLabel } from './subject.js';
import { issueRef, type Stage } from './types.js';
import { appendNoFollow, openAppendNoFollow, readFileNoFollow } from './exec.js';
import { TransitionError } from './machine.js';
import { EventReader, noteDriver, Tail, type WerkEvent } from './events.js';
import { claimDriver, describeDriver, ownDriver, releaseDriver, touchDriver } from './driver.js';
import { parseResult, parseRoutineResult, type ResultStage } from './results.js';
import { describeRoutineReport, loadRoutines, type Skipped } from './routines.js';
import { cost, duration, journalLine, runLine, type RunLine, type StageRole, type Tone } from './runlog.js';
import type { JournalEntry } from './journal.js';
import { clean, eventSession, formatLine, LineSplitter, LoopCounter, parseEvent, readable, resultUsage, toolCalls } from './stream.js';
import type { Usage } from './usage.js';
import { logKey } from './views/model.js';
import { closeAllProxies, containerBin, containerName, envFilePath, execArgs, ForeignNetwork, hostListeners, hostPortsWarning, MovedOn, oneShotName, prepareOneShot, removeJobSandbox, removeOneShot, startJobContainer } from './sandbox.js';

export const CHECKS_INTERVAL_MS = 5 * 60_000;

export interface RunOptions {
  only?: number;
  once?: boolean;
  json?: boolean;
  /** How long to wait for CI checks before asking `next` again; five minutes unless a test shortens it. */
  checksIntervalMs?: number;
  /** Where SIGINT and SIGTERM come from. */
  signals?: NodeJS.EventEmitter;
  /** Start no routine (`--no-routines`); `once` and `only` start none either. */
  noRoutines?: boolean;
  /** `--watch`: stay up when idle and ask `next` again every `[run] poll`, until a signal (with `only`: until that job is done). */
  watch?: boolean;
  /** The file whose change makes an idle watcher restart itself in place: werk's own code, unless a test names another. */
  selfFile?: string;
}

interface Child {
  /** Set once the process exists; a sandboxed action's only after its container is ready. */
  pid: number | undefined;
  /** Resolves with the exit code (null when killed by a signal) once the child has exited. */
  done: Promise<number | null>;
}

/** What werk reads from a model agent's stdout stream. */
interface ModelRun {
  /** The id passed to the agent as `{session}`: the one continued, or the one generated when the command takes it. */
  session?: string;
  /** The `session_id` of the first stream event that has one. */
  seen?: string;
  /** The usage of the last `result` event. */
  usage?: Usage;
  loop: LoopCounter;
  stall?: NodeJS.Timeout;
}

interface Running {
  key: string;
  action: Action;
  /** `Date.now()` when the action was launched. */
  startedAt: number;
  child: Child;
  log: string;
  /** Sent SIGTERM by an interrupt or a stop: its result is not reported. */
  killed: boolean;
  /** A sandboxed action that did not start: already given up and printed (this is the line), nothing to report. */
  refused?: string;
  /** A start withdrawn because the job moved on while it waited for the container's start lock: nothing started, nothing to report. */
  moved?: { issue: number; stage: string };
  /** Set when a stall or a loop stopped the agent: how the stop ended. */
  stop?: Promise<StopResult>;
  /** A model profile's run: its stdout is a stream. */
  model?: ModelRun;
}

/** How a stop of a stalled or looping agent ended. */
type StopResult = { kind: 'stopped'; stage: string } | { kind: 'moved' } | { kind: 'failed'; message: string };

/** What a report of an action returns: `werk report --json` for an issue; a routine has no issue to name. */
export type ActionOutcome = Omit<engine.ReportOutcome, 'issue' | 'stage'> & { issue?: number; stage: string; routine?: string; filed?: number[]; skipped?: Skipped[] };

/**
 * What the per-action code asks of whoever owns the subject: an issue is the engine's job code, a routine is #264's.
 * Everything else the runner does for an action (paths, logs, containers, journal lines of an invalid result) is
 * addressed by the action's subject and needs no handler.
 */
export interface SubjectHandler {
  /** Journals the start of an agent action (`werk started`). */
  started(a: Action, session?: string): void;
  /** Validates the action's result file text against its schema. */
  parseResult(a: Action, text: string): { ok: true } | { ok: false; error: string };
  /** Reports the action's valid result (`werk report`). */
  report(a: Action, opts: { session?: string; usage?: Usage; failed?: true }): Promise<ActionOutcome>;
  /** Hands a stalled or looping action to a person (`engine.stopped` for an issue). */
  stopped(a: Action, opts: { session?: string; why: 'stall' | 'loop'; reason: string }): Promise<{ stage: string }>;
}

/** The handler of issue actions: the engine's job code, exactly as the runner always called it. */
function issueHandler(ctx: Ctx): SubjectHandler {
  const n = (a: Action): number => engine.issueOf(a.subject);
  return {
    started: (a, session) => void engine.started(ctx, n(a), { reviewer: a.reviewer, ...(session ? { session } : {}) }),
    parseResult: (a, text) => parseResult(a.stage as ResultStage, text),
    report: (a, o) => engine.report(ctx, n(a), { reviewer: a.reviewer, ...(o.session ? { session: o.session } : {}), ...(o.usage ? { usage: o.usage } : {}), ...(o.failed ? { failed: true } : {}) }),
    stopped: (a, o) => engine.stopped(ctx, n(a), { stage: a.stage as Stage, ...(a.reviewer ? { reviewer: a.reviewer } : {}), ...(o.session ? { session: o.session } : {}), why: o.why, reason: o.reason }),
  };
}

/** The handler of a routine: the hand-out journaled its start; its result is a `RoutineResult`, filed by the report; a stop abandons the attempt. */
function routineHandler(ctx: Ctx, name: string): SubjectHandler {
  return {
    started: () => {},
    parseResult: (_a, text) => {
      const r = parseRoutineResult(text);
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    },
    report: (_a, o) => engine.routineOps.report(ctx, name, { ...(o.session ? { session: o.session } : {}), ...(o.usage ? { usage: o.usage } : {}) }),
    stopped: (_a, o) => engine.routineOps.stopped(ctx, name, o),
  };
}

/** The handler of a subject: the engine for an issue, the routine's own for a routine. */
export type Handlers = (s: Subject) => SubjectHandler;

/** How a finished agent action was handled: everything is already journaled, reported and printed; this is what a driver goes on with. */
export type Finish =
  /** Reported; `out` is what `werk report` prints. */
  | { kind: 'reported'; out: ActionOutcome }
  /** The action's own result is valid, but `report` refused it with a usage error (another reviewer's file is invalid, say). */
  | { kind: 'refused'; message: string }
  /** A step failed: `report`, or the prompt append. */
  | { kind: 'failed'; message: string }
  /** The first invalid result: the rejection is in the prompt, the agent runs again (`rerun`). */
  | { kind: 'rerun'; paragraph: string }
  /** The second invalid result of an advisory reviewer: reported failed. */
  | { kind: 'advisory'; out: ActionOutcome }
  /** The advisory reviewer's failed report was refused with a usage error. */
  | { kind: 'advisory-refused'; message: string }
  /** The second invalid result of anyone else: left for a person. */
  | { kind: 'abandoned'; message: string }
  /** The first invalid result, while the driver is stopping: not started again. */
  | { kind: 'halted' }
  /** The job is not in the action's stage any more (or the reviewer is not pending): nothing was reported or journaled. */
  | { kind: 'moved'; at: { issue: number; stage: string } };

/** How werk starts a model action: the command line, and the session id it passes. */
interface ModelPlan {
  command: string;
  session?: string;
}

const key = (a: Action): string => (a.kind === 'exec' ? a.command! : a.result_file!);
const label = (a: Action): string => (a.reviewer ? `${a.stage} (${a.reviewer})` : a.stage);
/** The subject and stage columns of an action's lines; a routine has no stage. */
const columns = (ctx: Pick<Ctx, 'config'>, a: Action, stage = label(a)): { subject: string; stage?: string; role?: StageRole } =>
  isRoutine(a.subject) ? { subject: labelOf(ctx, a.subject) } : { subject: labelOf(ctx, a.subject), stage, role: a.kind === 'agent' ? 'agent' : 'werk' };
const mtime = (file: string): number | null => (existsSync(file) ? statSync(file).mtimeMs : null);
const say = (l: RunLine): void => console.error(runLine(l));
/** A line about an action. */
const sayAction = (ctx: Pick<Ctx, 'config'>, a: Action, text: string, tone?: Tone, stage?: string): void => say({ ...columns(ctx, a, stage), text, ...(tone ? { tone } : {}) });
/** A line of the driver's own. */
const sayWerk = (text: string, tone?: Tone): void => say({ subject: 'werk', text, ...(tone ? { tone } : {}) });
/** A warning of the driver's own. */
const warnWerk = (text: string): void => sayWerk(`warning: ${text}`, 'warn');
/** A warning about a subject (`#12`, `routine deps`). */
const warnSubject = (subject: string, text: string): void => say({ subject, text: `warning: ${text}`, tone: 'warn' });
/** Whether a stage waits for a person. */
const forPerson = (stage: string): boolean => stage === 'needs-human' || stage === 'spec-review';


/** Local midnight today: a watcher counts `[routines] per_run` per day. */
const startOfDay = (now = new Date()): number => new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

/** A wait as people say it: `45s`, `2m`, `30m`. */
const seconds = (ms: number): string => (ms < 1000 ? `${ms}ms` : ms < 120_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);

/** How a person sees the subject of an action: `#12` (`W-12` for the files source), or `routine deps`. */
const labelOf = (ctx: Pick<Ctx, 'config'>, s: Subject): string => subjectLabel(s, ctx.config.source);

/** How a person sees the issue number of a job: `W-12` for the files source, else `#12`. */
const refOf = (ctx: Pick<Ctx, 'config'>, n: number): string => issueRef(ctx.config.source, n);

/** How long an interrupt waits for the containers to be removed before returning anyway. */
const CLEANUP_MS = 8000;

/**
 * Runs a shell command, or the program `argv` names, in its own process group, output appended to a log file. With `onLine`
 * the command's stdout is read line by line (each also appended to the log, unchanged) and only its stderr goes to the log directly.
 */
export function spawnLogged(command: string, cwd: string, logFile: string, argv?: string[], onLine?: (line: string) => void): Child {
  const fd = openAppendNoFollow(logFile);
  let pid: number | undefined;
  let open = true;
  const release = (): void => {
    if (open) closeSync(fd);
    open = false;
  };
  const stdio: ('ignore' | 'pipe' | number)[] = ['ignore', onLine ? 'pipe' : fd, fd];
  const done = new Promise<number | null>((resolve) => {
    const child = argv
      ? spawn(argv[0]!, argv.slice(1), { cwd, env: process.env, stdio, detached: true })
      : spawn(command, { cwd, env: process.env, shell: true, stdio, detached: true });
    pid = child.pid;
    if (onLine && child.stdout) {
      const lines = new LineSplitter();
      const emit = (line: string): void => {
        try {
          writeSync(fd, `${line}\n`);
        } catch {
          // the log is a courtesy
        }
        onLine(line);
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => lines.push(chunk).forEach(emit));
      child.stdout.on('end', () => {
        const rest = lines.end();
        if (rest !== null) emit(rest);
      });
    }
    child.on('error', (e) => {
      try {
        appendNoFollow(logFile, `\n[werk] could not start: ${e.message}\n`);
      } catch {
        // the log is a courtesy
      }
      release();
      resolve(null);
    });
    child.on('close', (code) => {
      release();
      resolve(code);
    });
  });
  if (!onLine) release();
  return { pid, done };
}

/** Signals a child's whole process group. */
export function killGroup(child: Child, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

function errorCode(e: unknown): number {
  return e instanceof UsageError || e instanceof ConfigError || e instanceof TransitionError ? 2 : 1;
}

/** What a driver tells the per-action code about itself. */
export interface Hooks {
  /** The driver is stopping (an interrupt, a fatal error): no rejected result is started again. */
  halted(): boolean;
  /** An interrupt is under way: an agent that stalls is not stopped, the interrupt kills it. */
  interrupted(): boolean;
  /** A step failed: the driver's exit code is 1. */
  fail(): void;
  /** `werk agent`: the job's stage re-read under its lock; non-null when the job moved on. A start waits on this once it holds the start lock. */
  movedOn?(a: Action): Promise<{ issue: number; stage: string } | null>;
}

/**
 * The per-action machinery `werk run` and `werk agent` share: starting an action (in a container when its profile has a
 * sandbox), a model agent's stream with its stall and loop stops, and handling its result. The drivers differ only in what
 * they start and what they do with each outcome.
 */
export function createRunner(ctx: Ctx, hooks: Hooks, handlers: Handlers = (s) => (isIssue(s) ? issueHandler(ctx) : routineHandler(ctx, s.routine))) {
  const running = new Map<string, Running>();
  const handled = new Map<string, number | null>();
  const givenUp = new Set<string>();
  /** Actions rejected once, with the paragraph their prompt carries for the rerun. */
  const rejected = new Map<string, string>();
  /** The stops in progress: an agent killed for stalling or looping, until the job is in needs-human. */
  const stops = new Set<Promise<void>>();
  /** The in-flight or finished start of each job container, so concurrent launches share one. */
  const starts = new Map<string, Promise<{ hostOpen: boolean }>>();
  /** The starts still running. */
  const starting = new Set<Promise<unknown>>();
  /** The jobs whose host-port warning was printed. */
  const hostWarned = new Set<string>();
  /** The containers started or reused, until they are removed: name → subject, whether it is a job container, its env file. */
  const used = new Map<string, { subject: Subject; job: boolean; envFile: string; foreignNet?: boolean }>();

  /** Removes every container used, with the job containers' volumes and env files (unless `keepJob` says another process still needs them); failures only warn. */
  async function removeUsed(keepJob?: () => boolean): Promise<void> {
    const all = async (): Promise<void> => {
      // One-shots first: a job's network cannot go while a one-shot of it is attached.
      for (const job of [false, true]) {
        if (job && keepJob?.()) continue;
        await Promise.all(
          [...used]
            .filter(([, u]) => u.job === job)
            .map(async ([name, u]) => {
              const warnings = u.job ? await removeJobSandbox(ctx.root, u.subject, process.env, u.foreignNet) : await removeOneShot(name, u.envFile).then((w) => (w ? [w] : []));
              for (const w of warnings) warnSubject(labelOf(ctx, u.subject), w);
            }),
        );
      }
    };
    await all();
    // A start that was still running may have made its container after the first pass.
    const pending = [...starting];
    if (pending.length) {
      await Promise.allSettled(pending);
      await all();
    }
  }

  // ── starting ─────────────────────────────────────────────────────────────

  const logFile = (a: Action) => join(ctx.store.subjectDir(a.subject), `${a.reviewer ? `review.${a.reviewer}` : a.stage}.run.log`);

  /** Journals the start of an agent action; a failure is printed and ignored. */
  function journalStarted(a: Action, session?: string): void {
    if (a.kind !== 'agent') return;
    try {
      handlers(a.subject).started(a, session);
    } catch (e) {
      sayAction(ctx, a, `started not journaled: ${(e as Error).message}`, 'bad');
    }
  }

  /** The sandbox an action's own process runs in: an agent's profile; for a gate or check (it is werk itself, on the host) the one its commands use, which it only needs ready. */
  const sandboxOf = (a: Action): string | undefined => (a.kind === 'agent' ? a.agent!.sandbox : a.worktree ? buildSandbox(ctx.config) : undefined);

  /** Where the live log of an action goes: a host-only folder (`.werk/state/live/<n>/`) that no container mounts writable, so an agent cannot plant or append to it. Readers (`werk logs`, the dashboard) still strip control characters and read in bounded chunks. */
  const liveLog = (a: Action) => ctx.store.liveLogFile(a.subject, logKey(a.stage, a.reviewer));

  /** Appends a line to an action's readable log; a failure is ignored, the log is a courtesy. */
  function writeLive(a: Action, line: string): void {
    try {
      const file = liveLog(a);
      mkdirSync(dirname(file), { recursive: true });
      appendNoFollow(file, `${line}\n`);
    } catch {
      // the log is a courtesy
    }
  }

  /** Journals the start and spawns the profile's command (its resume form when there is one); a model action's from its plan. */
  function launch(a: Action, plan?: ModelPlan): Running {
    const command = plan?.command ?? (a.kind === 'exec' ? a.command! : (a.agent!.resume ?? a.agent!.command!));
    const log = logFile(a);
    const sandbox = sandboxOf(a);
    const r: Running = { key: key(a), action: a, startedAt: Date.now(), child: { pid: undefined, done: Promise.resolve(null) }, log, killed: false, ...(plan ? { model: { ...(plan.session ? { session: plan.session } : {}), loop: new LoopCounter() } } : {}) };
    if (sandbox !== undefined) launchSandboxed(r, command, sandbox);
    else {
      journalStarted(a, plan?.session);
      r.child = spawnLogged(command, a.cwd, log, undefined, r.model ? (line) => onLine(r, line) : undefined);
    }
    if (r.model) {
      const model = r.model;
      void r.child.done.then(() => clearTimeout(model.stall));
    }
    return r;
  }

  // ── a model agent's stream ───────────────────────────────────────────────

  /** One stdout line of a model action: a stream event is logged readably, read for its session and usage, and watched for a stall or a loop. */
  function onLine(r: Running, line: string): void {
    const m = r.model!;
    const a = r.action;
    const event = parseEvent(line);
    if (!event || r.killed) return;
    m.seen ??= eventSession(event);
    m.usage = resultUsage(event) ?? m.usage;
    for (const l of readable(event)) writeLive(a, formatLine(l));
    armStall(r);
    for (const call of toolCalls(event)) {
      if (m.loop.call(call.key) < ctx.config.run.loop_repeats) continue;
      const text = clean(`${call.name} ${call.summary}`);
      stopAgent(r, 'loop', `${label(a)} looped: the same tool call (${text.length > 200 ? `${text.slice(0, 200)}…` : text}) ${ctx.config.run.loop_repeats} times in a row; werk stopped it`);
      return;
    }
  }

  /** The stall clock: restarts at every stream event, so it first runs after the action's first one. */
  function armStall(r: Running): void {
    const m = r.model!;
    clearTimeout(m.stall);
    const minutes = ctx.config.run.stall_minutes;
    // Node's timers wrap above 2^31-1 ms; a huge stall_minutes then means "never", not "at once".
    m.stall = setTimeout(() => stopAgent(r, 'stall', `${label(r.action)} stalled: no event from the agent for ${minutes} minutes; werk stopped it`), Math.min(minutes * 60_000, 2_147_483_647));
  }

  /**
   * Stops a model agent that stalled or looped: kills it, hands the job to a person through `engine.stopped`, then removes its
   * job container (which stops the processes inside), so a sibling agent that dies with the container finds the job moved on
   * rather than reporting or rerunning. The stop is said in the agent's readable log. A stop is not a failure of the driver.
   */
  function stopAgent(r: Running, why: 'stall' | 'loop', reason: string): void {
    if (r.killed || hooks.interrupted()) return;
    const a = r.action;
    r.killed = true;
    clearTimeout(r.model?.stall);
    killGroup(r.child, 'SIGTERM');
    const inContainer = a.worktree !== null && sandboxOf(a) !== undefined;
    if (inContainer) {
      for (const other of running.values()) if (other !== r && subjectKey(other.action.subject) === subjectKey(a.subject)) other.killed = true;
    }
    const stop = (async (): Promise<StopResult> => {
      let result: StopResult;
      try {
        const out = await handlers(a.subject).stopped(a, { ...(r.model && (r.model.seen ?? r.model.session) ? { session: r.model.seen ?? r.model.session } : {}), why, reason });
        sayAction(ctx, a, `stopped (${why}): ${reason}; ${isRoutine(a.subject) ? 'the attempt is abandoned' : 'now needs-human'}`, 'bad');
        result = { kind: 'stopped', stage: out.stage };
      } catch (e) {
        givenUp.add(r.key);
        if (!(e instanceof UsageError)) hooks.fail();
        sayAction(ctx, a, (e as Error).message, 'bad');
        result = e instanceof UsageError ? { kind: 'moved' } : { kind: 'failed', message: (e as Error).message };
      }
      if (inContainer) {
        const name = containerName(ctx.root, a.subject);
        const foreignNet = used.get(name)?.foreignNet;
        used.delete(name);
        starts.delete(name);
        for (const w of await removeJobSandbox(ctx.root, a.subject, process.env, foreignNet)) warnSubject(labelOf(ctx, a.subject), w);
      }
      writeLive(a, formatLine({ kind: 'werk', text: `stopped: ${reason}` }));
      return result;
    })();
    r.stop = stop;
    const done = stop.then(() => {});
    stops.add(done);
    void done.finally(() => stops.delete(done));
  }

  /** The job container of a build or review action, started once however many actions of the job ask. */
  function ensureJobContainer(a: Action, sandbox: string, log: string): Promise<{ hostOpen: boolean }> {
    const name = containerName(ctx.root, a.subject);
    const entry = used.get(name) ?? { subject: a.subject, job: true, envFile: envFilePath(ctx.root, a.subject), foreignNet: false };
    used.set(name, entry);
    let start = starts.get(name);
    if (!start) {
      start = startJobContainer({ root: ctx.root, config: ctx.config, sandboxName: sandbox, subject: a.subject, worktree: a.worktree!, log, token: agentInJobContainer(ctx.config), ...(hooks.movedOn ? { proceed: () => hooks.movedOn!(a) } : {}) });
      starts.set(name, start);
      start.catch((e) => {
        if (e instanceof ForeignNetwork) entry.foreignNet = true;
      });
      const settled = start.then(
        () => void starting.delete(settled),
        () => void starting.delete(settled),
      );
      starting.add(settled);
    }
    return start;
  }

  /** A sandboxed command: in the job's container when the action has a worktree, else in a one-shot container. Not started, and not journaled, when the sandbox refuses. */
  function launchSandboxed(r: Running, command: string, sandbox: string): void {
    const { action: a, child, log } = r;
    const spawnIt = async (): Promise<number | null> => {
      let argv: string[] | undefined;
      let oneShot: { name: string; envFile: string } | undefined;
      let hostOpen: boolean;
      if (a.worktree) {
        ({ hostOpen } = await ensureJobContainer(a, sandbox, log));
        if (a.kind === 'agent') argv = [containerBin(), ...execArgs(containerName(ctx.root, a.subject), envFilePath(ctx.root, a.subject), a.worktree, command)];
      } else {
        // Registered before the container exists, so an interrupt during the start still removes it.
        const name = oneShotName(ctx.root, a.subject, a.stage);
        const envFile = envFilePath(ctx.root, a.subject, a.stage);
        used.set(name, { subject: a.subject, job: false, envFile });
        const prepared = prepareOneShot({ root: ctx.root, config: ctx.config, sandboxName: sandbox, subject: a.subject, stage: a.stage, command });
        const settled = prepared.then(
          () => void starting.delete(settled),
          () => void starting.delete(settled),
        );
        starting.add(settled);
        try {
          const p = await prepared;
          oneShot = { name, envFile };
          hostOpen = p.hostOpen;
          argv = [p.bin, ...p.argv];
        } catch (e) {
          used.delete(name);
          throw e;
        }
      }
      if (hostOpen && !hostWarned.has(subjectKey(a.subject))) {
        hostWarned.add(subjectKey(a.subject));
        const found = await hostListeners(process.env);
        const line = hostPortsWarning(a.subject, found.ok ? found.listeners : []);
        warnSubject(labelOf(ctx, a.subject), line.replace(/^werk: warning: .*?: host ports/, 'host ports'));
        try {
          appendNoFollow(log, `${line}\n`);
        } catch {
          // the log is a courtesy
        }
      }
      try {
        if (r.killed) return null;
        journalStarted(a, r.model?.session);
        sayStarted(a);
        const spawned = spawnLogged(command, a.cwd, log, argv, r.model ? (line) => onLine(r, line) : undefined);
        child.pid = spawned.pid;
        if (r.killed) killGroup(child, 'SIGTERM');
        return await spawned.done;
      } finally {
        if (oneShot) {
          used.delete(oneShot.name);
          const w = await removeOneShot(oneShot.name, oneShot.envFile);
          if (w) warnSubject(labelOf(ctx, a.subject), w);
        }
      }
    };
    child.done = spawnIt().catch((e: unknown) => {
      if (r.killed) return null;
      if (e instanceof MovedOn) {
        r.moved = e.at;
        return null;
      }
      r.refused = `sandbox ${sandbox}: ${(e as Error).message}`;
      sayAction(ctx, a, r.refused, 'bad');
      givenUp.add(r.key);
      hooks.fail();
      return null;
    });
  }

  function start(a: Action, plan?: ModelPlan): void {
    const r = launch(a, plan);
    running.set(r.key, r);
    // A sandboxed action says so once its container is ready.
    if (sandboxOf(a) === undefined) sayStarted(a);
  }

  function sayStarted(a: Action): void {
    const how = a.kind === 'agent' ? (a.agent!.model !== undefined ? `model ${a.agent!.model}` : `command ${(a.agent!.resume ?? a.agent!.command!).split(/\s+/)[0]}`) : '';
    sayAction(ctx, a, a.kind === 'exec' ? 'started' : `started (${how})`);
  }

  // ── model profiles ───────────────────────────────────────────────────────

  /**
   * How a model action starts: its resume form when there is a session to continue (and `model_resume`), else a fresh run with a
   * session id of werk's own for `{session}`. `rerun` is werk's own rejection of the first run: it continues that run's session
   * with the rejection paragraph in its brief. Null without `[run] model_command`.
   */
  function modelPlan(a: Action, rerun?: { paragraph: string; session?: string }): ModelPlan | null {
    const run = ctx.config.run;
    const cont = rerun ? (rerun.session ?? null) : a.session;
    const fresh = randomUUID();
    const answer = a.return === 'answer' && a.answer !== undefined ? `\n\nA person answered your question: ${a.answer}` : '';
    const continued = `${engine.continueBrief(a)}${rerun ? ` ${rerun.paragraph}` : ''}${answer}`;
    const m = engine.modelCommand(
      run,
      a.agent!.model!,
      { prompt_file: a.prompt_file!, result_file: a.result_file!, worktree: a.cwd, job_dir: ctx.store.exchangeDir(a.subject, a.worktree ?? undefined), usage_file: ctx.store.usageFile(a.subject, a.stage, a.reviewer, a.worktree ?? undefined) },
      cont,
      { fresh: { session: fresh, brief: engine.freshBrief(a) }, continued },
    );
    if (m === null) return null;
    if (m.resume !== undefined) return { command: m.resume, session: cont! };
    return { command: m.command, ...(run.model_command!.includes('{session}') ? { session: fresh } : {}) };
  }

  /** Starts a rejected action again: a model agent continues the session the first run recorded, when there is one. Null without `[run] model_command`. */
  function rerun(a: Action, paragraph: string, session?: string): Running | null {
    if (a.agent!.model === undefined) return launch(a);
    const plan = modelPlan(a, { paragraph, ...(session ? { session } : {}) });
    return plan === null ? null : launch(a, plan);
  }

  // ── handling ─────────────────────────────────────────────────────────────

  /** The action's own result file: its error when invalid, else null. */
  function checkOwn(a: Action): string | null {
    const file = a.result_file!;
    if (!lstatSync(file, { throwIfNoEntry: false })) return `result file ${file} does not exist`;
    let text: string;
    try {
      text = readFileNoFollow(file);
    } catch (e) {
      return `result file ${(e as Error).message}`;
    }
    const r = handlers(a.subject).parseResult(a, text);
    return r.ok ? null : r.error;
  }

  const markHandled = (a: Action) => handled.set(key(a), mtime(a.result_file!));

  /** A routine's result file is missing or blank. */
  function resultAbsent(a: Action): boolean {
    if (!isRoutine(a.subject)) return false;
    if (!lstatSync(a.result_file!, { throwIfNoEntry: false })) return true;
    try {
      return readFileNoFollow(a.result_file!).trim() === '';
    } catch {
      return false;
    }
  }

  /** What a report of the action took and cost, read from the journal: ` · 19s · $0.21`, each only when known. */
  function spent(a: Action): string {
    const entries = ctx.journal.read();
    const k = subjectKey(a.subject);
    const same = (e: JournalEntry): boolean => subjectKey(entrySubject(e)) === k;
    const reported = entries.findLastIndex((e) => same(e) && e.kind === 'report' && e.stage === a.stage && e.reviewer === a.reviewer && (e.valid || e.failed === true));
    const report = entries[reported];
    if (report?.kind !== 'report') return '';
    const began = entries.slice(0, reported).findLast((e) => same(e) && e.kind === 'started' && e.stage === a.stage && e.reviewer === a.reviewer);
    const took = began ? Date.parse(report.at) - Date.parse(began.at) : NaN;
    return `${Number.isFinite(took) ? ` · ${duration(took)}` : ''}${report.usage?.cost_usd !== undefined ? ` · ${cost(report.usage.cost_usd)}` : ''}`;
  }

  /**
   * Reports a finished agent action; a first rejection says so in its prompt and asks the caller to start it again, a second
   * leaves it for a person. `moved` (`werk agent`) says whether the job went on without the action: then nothing is reported,
   * journaled or started. A reviewer whose result the closing round already used is not moved: it is reported (`counted`) whatever its
   result file holds, since the round already used it.
   */
  async function finishAgent(a: Action, session?: string, usage?: Usage, moved?: (counted?: boolean) => { issue: number; stage: string } | null): Promise<Finish> {
    const k = key(a);
    const own = checkOwn(a);
    const gone = moved?.();
    if (gone && moved!(true)) return { kind: 'moved', at: gone };
    // A routine with no result (missing or blank) failed its attempt: the report says so, and it is not rejected for a rerun.
    if (gone || own === null || resultAbsent(a)) {
      try {
        const out = await handlers(a.subject).report(a, { ...(session ? { session } : {}), ...(usage ? { usage } : {}) });
        markHandled(a);
        if (out.routine !== undefined) sayAction(ctx, a, describeRoutineReport({ routine: out.routine, filed: out.filed ?? [], skipped: out.skipped ?? [] }, (n) => refOf(ctx, n)).slice(`routine ${out.routine}: `.length));
        else if (out.counted) sayAction(ctx, a, `already counted with the round, now ${out.stage}${spent(a)}`, forPerson(out.stage) ? 'person' : 'plain');
        else sayAction(ctx, a, `reported, now ${out.stage}${out.waiting_for?.length ? `; waiting for ${out.waiting_for.join(', ')}` : ''}${spent(a)}`, forPerson(out.stage) ? 'person' : 'plain');
        return { kind: 'reported', out };
      } catch (e) {
        if (e instanceof UsageError) {
          const gone = moved?.();
          if (gone) return { kind: 'moved', at: gone };
          // Our own file is valid; another reviewer's is not, or the job moved on. Their handling decides.
          markHandled(a);
          sayAction(ctx, a, (e as Error).message, 'bad');
          return { kind: 'refused', message: (e as Error).message };
        }
        givenUp.add(k);
        // A routine's failure is journaled and said; like a failed command routine, it does not fail the run.
        if (!isRoutine(a.subject)) hooks.fail();
        sayAction(ctx, a, (e as Error).message, 'bad');
        return { kind: 'failed', message: (e as Error).message };
      }
    }

    const message = `invalid ${a.stage} result for ${labelOf(ctx, a.subject)}: ${own}`;
    ctx.journal.append(a.subject, { kind: 'report', stage: a.stage, ...(a.reviewer ? { reviewer: a.reviewer } : {}), valid: false, error: own });

    if (!rejected.has(k)) {
      const paragraph = `werk rejected your result: ${message}. Fix the result file, then stop.`;
      if (hooks.halted()) {
        sayAction(ctx, a, message, 'bad');
        return { kind: 'halted' };
      }
      rejected.set(k, paragraph);
      try {
        // The folder is re-checked right before the append: the agent may have swapped it or the file for a link.
        ctx.store.exchangeDir(a.subject, a.worktree ?? undefined);
        appendNoFollow(a.prompt_file!, `\n\n${paragraph}\n`);
      } catch (e) {
        givenUp.add(k);
        hooks.fail();
        sayAction(ctx, a, (e as Error).message, 'bad');
        return { kind: 'failed', message: (e as Error).message };
      }
      sayAction(ctx, a, 'result rejected, starting again');
      return { kind: 'rerun', paragraph };
    }

    if (a.advisory && a.reviewer) {
      // An advisory reviewer must not hold the round: report it failed so the blocking reviewers decide.
      givenUp.add(k);
      try {
        const out = await handlers(a.subject).report(a, { failed: true });
        sayAction(ctx, a, `no valid result twice, reported failed; now ${out.stage}${out.waiting_for?.length ? `; waiting for ${out.waiting_for.join(', ')}` : ''}${spent(a)}`, forPerson(out.stage) ? 'person' : 'bad');
        return { kind: 'advisory', out };
      } catch (e) {
        if (!(e instanceof UsageError)) hooks.fail();
        sayAction(ctx, a, (e as Error).message, 'bad');
        if (e instanceof UsageError) {
          const gone = moved?.();
          return gone ? { kind: 'moved', at: gone } : { kind: 'advisory-refused', message: (e as Error).message };
        }
        return { kind: 'failed', message: (e as Error).message };
      }
    }

    ctx.journal.append(a.subject, { kind: 'abandoned', stage: a.stage, ...(a.reviewer ? { reviewer: a.reviewer } : {}), error: message });
    if (isRoutine(a.subject)) await engine.routineOps.endCheckout(ctx, a.subject.routine);
    givenUp.add(k);
    hooks.fail();
    sayAction(ctx, a, `result rejected twice, left for a person: ${message}`, 'bad');
    return { kind: 'abandoned', message };
  }

  return { running, handled, givenUp, rejected, stops, starts, removeUsed, launch, start, modelPlan, rerun, finishAgent };
}

/** Runs the driver loop holding the driver lock (`.werk/state/driver.json`): a live driver already working the project refuses it (exit 2). */
export async function run(ctx: Ctx, opts: RunOptions = {}): Promise<number> {
  const ref = (n: number) => refOf(ctx, n);
  const claim = await claimDriver(ctx.store, opts.watch ? 'watch' : 'run', { ...(opts.only !== undefined ? { only: opts.only } : {}) });
  if (!claim.ok) {
    const message = `another driver works this project: ${describeDriver(claim.holder, ref)}; run one driver per project at a time${claim.holder.mode === 'session' ? ' (werk driver release, once that session has ended)' : ''}`;
    if (opts.json) console.log(JSON.stringify({ error: message }));
    else console.error(`werk: ${message}`);
    return 2;
  }
  if (claim.replaced) sayWerk(`took over the driver lock of ${describeDriver(claim.replaced, ref)}`);
  noteDriver(ctx.store, 'started', [opts.watch ? 'watching' : opts.once ? 'one pass' : 'until nothing is left', opts.only !== undefined ? `only ${ref(opts.only)}` : null].filter(Boolean).join(', '));
  let code: number | undefined;
  try {
    code = await runLoop(ctx, opts);
    return code;
  } catch (e) {
    const message = (e as Error).message;
    noteDriver(ctx.store, 'crashed', message);
    // The watcher's own notifier is gone with it: tell whoever listens directly.
    const notify = ctx.config.run.notify;
    if (notify !== undefined) {
      const line = `werk: werk run crashed: ${message}. Fix it, then werk driver status`;
      spawnSync('/bin/sh', ['-c', notify], { cwd: ctx.root, input: `${line}\n`, env: { ...process.env, WERK_EVENTS: line }, timeout: 10_000, stdio: ['pipe', 'ignore', 'ignore'] });
    }
    throw e;
  } finally {
    if (code !== undefined) noteDriver(ctx.store, 'stopped', `exit ${code}`);
    await releaseDriver(ctx.store, 'run');
  }
}

async function runLoop(ctx: Ctx, opts: RunOptions): Promise<number> {
  const startedAt = Date.now();
  const { only, once = false, json = false, noRoutines = false, watch: watching = false } = opts;
  const checksInterval = opts.checksIntervalMs ?? CHECKS_INTERVAL_MS;
  const signals = opts.signals ?? process;
  const mine = (n: number) => only === undefined || n === only;
  const ref = (n: number) => refOf(ctx, n);

  /** The routines this run started. */
  const routinesRun = new Set<string>();
  let cleanup: Promise<void> | null = null;
  let failed = false;
  let fatal: number | null = null;
  let stopSignal: NodeJS.Signals | null = null;
  let hard = false;
  let wake = (): void => {};
  let woken = new Promise<void>((r) => (wake = r));
  let hardStop = (): void => {};
  const hardStopped = new Promise<'hard'>((r) => (hardStop = () => r('hard')));

  const stopped = () => stopSignal !== null || fatal !== null || hard;
  const rt = createRunner(ctx, { halted: stopped, interrupted: () => stopSignal !== null, fail: () => void (failed = true) });
  const { running, handled, givenUp, rejected, stops, start, modelPlan } = rt;

  // ── watching ─────────────────────────────────────────────────────────────

  /** A wake-up that came while no wait was pending: the next wait returns at once, so none is lost. */
  let wakePending = false;
  /** Ends the current wait. */
  let active: (() => void) | null = null;
  const nudge = (): void => {
    if (active) active();
    else wakePending = true;
  };
  void woken.then(nudge);
  /** Waits `ms`, or less: a change in the issue files, a signal. A newer wait ends the one before. */
  function wakeAfter(ms: number): Promise<void> {
    active?.();
    if (wakePending || stopped()) {
      wakePending = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (active === done) active = null;
        resolve();
      };
      // Node's timers wrap above 2^31-1 ms.
      const timer = setTimeout(done, Math.min(Math.max(ms, 0), 2 ** 31 - 1));
      active = done;
    });
  }
  /** Ends the current wait without a wake-up: what it waited for came first (an action finished). */
  const endWait = (): void => active?.();
  let issueWatcher: FSWatcher | undefined;
  // What a person asks of this driver (`werk driver pause|resume|stop`) arrives in its lock; a change wakes the watcher.
  let asked = { paused: false, stopping: false };
  const readAsked = () => {
    const own = ownDriver(ctx.store);
    return { paused: own?.paused === true, stopping: own?.stopping === true };
  };
  let lockWatcher: FSWatcher | undefined;
  if (watching) {
    try {
      lockWatcher = fsWatch(ctx.store.dir, (_, f) => {
        if (f !== 'driver.json') return;
        // Its own heartbeat rewrites the lock too: only a changed request wakes it.
        const now = readAsked();
        if (now.paused !== asked.paused || now.stopping !== asked.stopping) nudge();
      });
    } catch (e) {
      warnWerk(`not watching the driver lock (${(e as Error).message}); pause and stop take effect within [run] poll`);
    }
  }
  const issueDir = watching ? ctx.source.watchDir?.() : undefined;
  if (issueDir !== undefined) {
    try {
      mkdirSync(issueDir, { recursive: true });
      issueWatcher = fsWatch(issueDir, () => nudge());
    } catch (e) {
      warnWerk(`not watching ${issueDir} (${(e as Error).message}); new issues start within [run] poll`);
    }
  }
  /** What the watcher said when it went idle, until something ends the spell: one line per spell and form. */
  let idle: 'ready' | 'paused' | null = null;
  /** Whether the issue folder is watched, and how the lines name it. */
  const watchedDir = issueWatcher && issueDir !== undefined ? (() => { const rel = relative(ctx.root, issueDir); return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : issueDir; })() : undefined;
  if (watching) {
    let ready = '?';
    try {
      ready = String((await ctx.source.ready()).length);
    } catch {
      // A board that does not answer: the first pass's `next` handles it.
    }
    let inProgress = '?';
    try {
      inProgress = String(engine.status(ctx).length);
    } catch {
      // Same: not the start line's business.
    }
    sayWerk(`watching: ${ready} ready, ${inProgress} in progress${only !== undefined ? `, only ${ref(only)}` : ''} · checks every ${seconds(ctx.config.run.poll)}${watchedDir !== undefined ? ` and on each change in ${watchedDir}` : ''}`);
  }
  /** Failed actions (and a failed `next`, key `next`): how often in a row, and when to try again. */
  const failures = new Map<string, { count: number; at: number }>();
  function backOff(k: string, line: { subject: string; stage?: string; role?: StageRole; text?: string }): void {
    const count = (failures.get(k)?.count ?? 0) + 1;
    const ms = Math.min(60_000 * 2 ** (count - 1), ctx.config.run.max_backoff);
    failures.set(k, { count, at: Date.now() + ms });
    say({ ...line, text: `${line.text ? `${line.text}: ` : ''}trying again in ${seconds(ms)}`, tone: 'warn' });
  }
  const backedOff = (k: string): boolean => (failures.get(k)?.at ?? 0) > Date.now();
  /** The last change a person or werk made to a job (a transition, a spec edit): a given-up action of the job starts again once it moves. */
  const jobMark = (s: Subject): string | undefined => {
    if (!isIssue(s)) return undefined;
    const entries = ctx.journal.read();
    const last = entries.findLast((e) => e.issue === s.issue && (e.kind === 'transition' || e.kind === 'spec-edited' || e.kind === 'claimed'));
    return last ? `${last.at} ${last.kind}` : undefined;
  };
  const givenMark = new Map<string, string | undefined>();
  /** Whether the action stays given up: always outside a watcher; in one, until its job changes. */
  function stillGivenUp(a: Action, k: string): boolean {
    if (!watching || !isIssue(a.subject)) return true;
    const mark = jobMark(a.subject);
    if (!givenMark.has(k)) {
      givenMark.set(k, mark);
      return true;
    }
    if (givenMark.get(k) === mark) return true;
    givenUp.delete(k);
    rejected.delete(k);
    givenMark.delete(k);
    return false;
  }
  // ── notify ─────────────────────────────────────────────────────────────
  // The events that need a person, collected for `[run] notify_batch` and handed to `[run] notify` together.
  const events = new EventReader(ctx.root, ctx.store, () => ({ config: ctx.config, job: (n) => ctx.store.get(n) }), true);
  let pending: WerkEvent[] = [];
  let pendingSince = 0;
  let notifying: Promise<void> = Promise.resolve();
  function collect(): void {
    try {
      for (const e of events.read()) {
        if (!e.needs_you) continue;
        if (!pending.length) pendingSince = Date.now();
        pending.push(e);
      }
    } catch (e) {
      warnWerk(`reading events for notify: ${(e as Error).message}`);
    }
  }
  function notifyNow(): void {
    // Read fresh: the config reloads only when the watcher idles, and a busy one must not drop what needs a person.
    let command = ctx.config.run.notify;
    if (pending.length) {
      try {
        command = loadConfig(ctx.root).run.notify;
      } catch {
        // An edit that does not load: the last loaded config's command.
      }
    }
    const lines = pending.map((e) => e.text);
    pending = [];
    if (command === undefined || !lines.length) return;
    notifying = notifying.then(
      () =>
        new Promise<void>((resolve) => {
          const child = spawn('/bin/sh', ['-c', command], { cwd: ctx.root, env: { ...process.env, WERK_EVENTS: lines.join(' · ') }, stdio: ['pipe', 'ignore', 'pipe'] });
          let err = '';
          child.stderr.on('data', (d) => (err = (err + d).slice(-500)));
          child.on('error', (e) => {
            warnWerk(`[run] notify did not start: ${e.message}`);
            resolve();
          });
          child.on('close', (code) => {
            if (code !== 0) warnWerk(`[run] notify exited ${code}${err.trim() ? `: ${err.trim()}` : ''}`);
            resolve();
          });
          child.stdin.on('error', () => {});
          child.stdin.end(lines.map((l) => `${l}\n`).join(''));
        }),
    );
  }
  /** Sends what is pending now, and waits (at most 10 s) for the notify command. */
  async function flushNotify(): Promise<void> {
    collect();
    notifyNow();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([notifying, new Promise<void>((r) => (timer = setTimeout(r, 10_000)))]);
    clearTimeout(timer);
  }
  const notifyTimer = setInterval(() => {
    collect();
    if (pending.length && Date.now() - pendingSince >= ctx.config.run.notify_batch) notifyNow();
  }, 1000);

  /** The config as last loaded; an edit that does not load keeps it, said once per distinct error. */
  let configError: string | undefined;
  function reloadConfig(): void {
    let fresh: Config;
    let routines: ReturnType<typeof loadRoutines>;
    try {
      fresh = loadConfig(ctx.root);
      routines = loadRoutines(ctx.root, fresh);
    } catch (e) {
      const message = (e as Error).message;
      if (message !== configError) {
        warnWerk(`the config does not load, keeping the last one: ${message}`);
        noteDriver(ctx.store, 'config-invalid', message);
      }
      configError = message;
      return;
    }
    configError = undefined;
    if (JSON.stringify(fresh) === JSON.stringify(ctx.config) && JSON.stringify(routines) === JSON.stringify(ctx.routines)) return;
    Object.assign(ctx, engine.makeCtx(ctx.root, fresh, routines));
    sayWerk('config reloaded');
  }
  const selfFile = opts.selfFile ?? fileURLToPath(import.meta.url);
  let selfStamp = mtime(selfFile);
  /** werk's own code changed on disk (a merge rebuilt it, an install): restart in place, same pid, same lock. */
  async function restartIfChanged(): Promise<void> {
    if (mtime(selfFile) === selfStamp) return;
    sayWerk('werk changed on disk, restarting');
    await flushNotify();
    noteDriver(ctx.store, 'restarting');
    await closeAllProxies();
    try {
      process.execve!(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], process.env);
    } catch (e) {
      // Still the old code: it goes on, and says so once per change.
      selfStamp = mtime(selfFile);
      warnWerk(`could not restart (${(e as Error).message}); still running the code it started with`);
    }
  }
  /** `--watch --only <n>`: that job is done or rejected, or was claimed and is gone since (dropped). */
  let onlySeen = false;
  function onlyFinished(): boolean {
    if (only === undefined) return false;
    const job = ctx.store.get(only);
    if (job) onlySeen = true;
    return job ? job.stage === 'done' || job.stage === 'rejected' : onlySeen;
  }

  const onSignal = (sig: NodeJS.Signals) => {
    if (stopSignal === null) {
      stopSignal = sig;
      for (const r of running.values()) {
        if (r.action.kind === 'agent') {
          r.killed = true;
          killGroup(r.child, 'SIGTERM');
        }
      }
      cleanup = rt.removeUsed();
      wake();
    } else {
      hard = true;
      for (const r of running.values()) killGroup(r.child, 'SIGKILL');
      hardStop();
    }
  };
  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);

  const fail = (message: string, code: number): void => {
    if (json) console.log(JSON.stringify({ error: message }));
    else console.error(`werk: ${message}`);
    fatal ??= code;
  };

  /** Reports a finished agent action; a first rejection starts it again. */
  async function finishAgent(a: Action, session?: string, usage?: Usage): Promise<void> {
    const f = await rt.finishAgent(a, session, usage);
    if (watching && f.kind === 'failed' && !stopped()) {
      // A failed report (GitHub, git) is tried again later, not given up for the watcher's lifetime.
      givenUp.delete(key(a));
      backOff(key(a), columns(ctx, a));
    } else if (f.kind === 'reported') failures.delete(key(a));
    if (f.kind !== 'rerun') return;
    // The rerun continues the session the first run recorded, when there is one.
    const again = rt.rerun(a, f.paragraph, session);
    if (again) running.set(key(a), again);
  }

  /** What a gate or a check that exited 0 or 1 says, from the journal entry it wrote: `passed in 2m09s`; plain `done` when there is none. */
  function execOutcome(r: Running): [string, Tone] {
    const a = r.action;
    const n = isIssue(a.subject) ? a.subject.issue : undefined;
    const fresh = (e: JournalEntry): boolean => e.issue === n && Date.parse(e.at) >= r.startedAt;
    if (a.stage === 'gate') {
      const g = ctx.journal.read().findLast((e) => e.kind === 'gate' && fresh(e));
      if (g?.kind === 'gate') return g.pass ? [`passed in ${duration(g.duration_ms)}`, 'ok'] : g.timed_out ? [`timed out after ${duration(g.duration_ms)}`, 'bad'] : [`failed in ${duration(g.duration_ms)}`, 'bad'];
    } else if (a.stage === 'review') {
      const c = ctx.journal.read().findLast((e) => e.kind === 'check' && fresh(e) && (a.reviewer === undefined || e.reviewer === a.reviewer));
      if (c?.kind === 'check') return c.pass ? [`done · passed in ${duration(c.duration_ms)}`, 'ok'] : [`done · failed in ${duration(c.duration_ms)}`, 'bad'];
    }
    return ['done', 'plain'];
  }

  /** The Tail of the journal from where this run began: what `werk next` and `werk report` did, printed as it is appended. */
  const journalTail = new Tail(ctx.journal.file, true);
  function flushJournal(): void {
    let lines: string[];
    try {
      lines = journalTail.read();
    } catch {
      return; // the log is a courtesy
    }
    for (const line of lines) {
      try {
        const e = JSON.parse(line) as JournalEntry;
        const l = e.issue !== undefined && mine(e.issue) ? journalLine(e, ref) : undefined;
        if (l) say(l);
      } catch {
        // a line that does not parse
      }
    }
  }

  async function handle(r: Running, code: number | null): Promise<void> {
    running.delete(r.key);
    if (r.refused) return;
    const a = r.action;
    if (a.kind === 'exec') {
      if (isRoutine(a.subject)) {
        // `werk routine run` exits 0 when the routine ran, 1 when it failed (journaled), more for a werk error.
        if (code === 0) sayAction(ctx, a, 'done', 'ok');
        else if (code === 1) sayAction(ctx, a, `failed, see ${r.log}`, 'bad');
        else {
          failed = true;
          sayAction(ctx, a, `${a.command} exited ${code ?? 'by a signal'}, see ${r.log}`, 'bad');
          if (watching && !stopped()) backOff(r.key, columns(ctx, a));
          return;
        }
      } else if (code === 0 || code === 1) {
        const [text, tone] = execOutcome(r);
        sayAction(ctx, a, text, tone, a.stage);
      } else {
        failed = true;
        sayAction(ctx, a, `${a.command} exited ${code ?? 'by a signal'}, see ${r.log}`, 'bad', a.stage);
        if (watching && !stopped()) backOff(r.key, columns(ctx, a, a.stage));
        return;
      }
      failures.delete(r.key);
      return;
    }
    if (r.killed) return;
    await finishAgent(a, r.model ? (r.model.seen ?? r.model.session) : undefined, r.model?.usage);
  }

  /** Waits for any running action to finish and handles it; returns without one when `or` resolves first. */
  async function waitOne(or?: Promise<void>): Promise<void> {
    const r = await Promise.race([...[...running.values()].map((x) => x.child.done.then((code) => ({ x, code }))), ...(or ? [or.then(() => null)] : [])]);
    // The wait lost the race: ended now, so a later wake-up is kept for the next one.
    if (or && r !== null) endWait();
    if (hard || r === null) return;
    await handle(r.x, r.code);
    flushJournal();
  }

  async function sleep(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([new Promise<void>((r) => (timer = setTimeout(r, ms))), woken]);
    clearTimeout(timer);
  }

  // ── the loop ─────────────────────────────────────────────────────────────

  async function loop(): Promise<void> {
    while (!stopped()) {
      const now = readAsked();
      if (now.stopping) {
        sayWerk('stopping: starting nothing more, waiting for what runs');
        noteDriver(ctx.store, 'stopping');
        break;
      }
      if (now.paused !== asked.paused) {
        if (now.paused) sayWerk('paused: claiming nothing new; jobs in flight go on', 'person');
        else sayWerk('resumed: claiming again');
        noteDriver(ctx.store, now.paused ? 'paused' : 'resumed');
      }
      asked = now;
      // A stopped agent's job is in needs-human before the next pass looks at it.
      await Promise.all(stops);
      /** An already-written result file was reported this pass: the next stage is only known to `next`. */
      let reported = false;
      let actions: Action[];
      try {
        actions = await engine.next(ctx, only, new Set([...running.values()].filter((r) => r.action.kind === 'agent').map((r) => r.action.result_file!)), { routines: !once && !noRoutines && !asked.paused, claims: !asked.paused, runStart: watching ? startOfDay() : startedAt });
        await touchDriver(ctx.store, 'run');
        failures.delete('next');
        flushJournal();
      } catch (e) {
        flushJournal();
        // A watcher outlives a failing source or forge; a usage or config error still ends it.
        if (watching && errorCode(e) !== 2) {
          backOff('next', { subject: 'werk', text: `werk next failed: ${(e as Error).message}` });
          // Agents that finish meanwhile are reported; only claiming and new actions wait.
          const retry = wakeAfter(failures.get('next')!.at - Date.now());
          await (running.size ? waitOne(retry) : retry);
          continue;
        }
        fail((e as Error).message, errorCode(e));
        break;
      }
      for (const a of actions) {
        if (stopped()) break;
        const k = key(a);
        if (running.has(k) || (givenUp.has(k) && stillGivenUp(a, k)) || backedOff(k)) continue;
        if (isRoutine(a.subject)) routinesRun.add(a.subject.routine);
        if (a.kind === 'agent') {
          if (handled.has(k) && handled.get(k) === mtime(a.result_file!) && mtime(a.result_file!) !== null) continue;
          let plan: ModelPlan | undefined;
          if (a.agent!.model !== undefined) {
            const p = modelPlan(a);
            if (p === null) {
              fail(engine.modelCommandMissing(a.agent!.profile, a.agent!.model), 2);
              break;
            }
            plan = p;
          }
          if (existsSync(a.result_file!)) {
            await finishAgent(a);
            flushJournal();
            reported = true;
            continue;
          }
          start(a, plan);
          continue;
        }
        start(a);
      }
      if (stopped()) break;
      if (running.size || reported || stops.size) idle = null;
      if (once) {
        while (running.size && !stopped()) await waitOne();
        break;
      }
      if (running.size === 0) {
        if (reported || stops.size) continue;
        if (watching) {
          if (onlyFinished()) break;
          await restartIfChanged();
          // A backed-off action `next` no longer hands out (its job was dropped or moved on) waits for nothing.
          for (const k of failures.keys()) if (k !== 'next' && !actions.some((x) => key(x) === k)) failures.delete(k);
          if (failures.size === 0) {
            const form = asked.paused ? 'paused' : 'ready';
            if (idle !== form) {
              idle = form;
              if (form === 'paused') sayWerk('idle: paused; werk driver resume to claim again');
              else {
                const at = new Date(Date.now() + ctx.config.run.poll);
                const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
                sayWerk(`idle: nothing ready; next check ${hhmm}${issueWatcher ? ', or at once on a new issue' : ''}`);
              }
            }
          }
          const retry = Math.min(...[...failures.values()].map((f) => f.at).filter((at) => at > Date.now()));
          await wakeAfter(Math.min(ctx.config.run.poll, retry - Date.now()));
          if (!stopped()) reloadConfig();
          continue;
        }
        if (engine.status(ctx).some((j) => mine(j.issue) && j.waiting_on === 'checks')) {
          await sleep(checksInterval);
          continue;
        }
        break;
      }
      // A watcher also asks `next` again while agents run: a new issue may have a free slot.
      await waitOne(watching ? wakeAfter(ctx.config.run.poll) : undefined);
    }
    // Nothing more starts; what still runs is waited for.
    while (running.size && !hard) await waitOne();
    await Promise.all(stops);
  }

  try {
    await Promise.race([loop(), hardStopped]);
    if (cleanup) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([cleanup, hardStopped, new Promise<void>((r) => (timer = setTimeout(r, CLEANUP_MS)))]);
      clearTimeout(timer);
    }
  } finally {
    // Also after a throw: a watcher or timer left behind would keep the process up, and the listeners swallow signals.
    signals.off('SIGINT', onSignal);
    signals.off('SIGTERM', onSignal);
    issueWatcher?.close();
    lockWatcher?.close();
    clearInterval(notifyTimer);
  }
  await flushNotify();
  flushJournal();
  // A job container left running keeps no proxy past this run.
  await closeAllProxies();

  // ── summary ──────────────────────────────────────────────────────────────

  const jobs = engine.status(ctx, true, startedAt, await engine.localBase(ctx)).filter((j) => mine(j.issue));
  if (json) console.log(JSON.stringify(jobs, null, 2));
  else if (!jobs.length) console.log(routinesRun.size ? `routines run: ${[...routinesRun].join(', ')}` : 'nothing to do');
  else {
    for (const j of jobs) {
      console.log(`${refOf(ctx, j.issue)} ${j.stage}${j.pr ? ` PR ${j.pr.url}` : ''}${j.waiting_for ? ` — waiting for ${j.waiting_for}` : ''}`);
      for (const l of engine.findingLines(j.findings)) console.log(l);
    }
  }

  if (stopSignal !== null) return stopSignal === 'SIGINT' ? 130 : 143;
  if (fatal !== null) return fatal;
  // A watcher outlives failures it recovered from: only one still backing off when it stops counts.
  return (watching ? failures.size > 0 : failed) ? 1 : 0;
}

/** Where job `a` is now when it moved on without the action; null for a routine, which never moves on. */
function movedOnIssue(ctx: Ctx, a: Action, counted?: boolean): { issue: number; stage: string } | null {
  return isIssue(a.subject) ? engine.movedOn(ctx, { issue: a.subject.issue, stage: a.stage, reviewer: a.reviewer }, { counted }) : null;
}

/** What `werk agent` ends with: its exit code, and what it prints (the object `werk report --json` prints, or an error). Both are absent for an interrupt. */
export interface AgentOutcome {
  code: number;
  out?: { issue?: number; routine?: string; stage: string; waiting_for?: string[]; counted?: true; filed?: number[]; skipped?: Skipped[] };
  error?: string;
}

/**
 * `werk agent`: runs the one agent action `a` (its profile has a sandbox), the way `werk run` runs it, then reports it.
 * It never reconciles or claims anything. An interrupt kills the agent and reports nothing.
 */
export async function runAgent(ctx: Ctx, a: Action, opts: { signals?: NodeJS.EventEmitter; handlers?: Handlers } = {}): Promise<AgentOutcome> {
  const signals = opts.signals ?? process;
  const handlers = opts.handlers;
  const marker = logKey(a.stage, a.reviewer);
  let signal: NodeJS.Signals | null = null;
  let hard = false;
  let current: Running | undefined;
  let cleanup: Promise<void> | null = null;
  let hardStop = (): void => {};
  const hardStopped = new Promise<'hard'>((r) => (hardStop = () => r('hard')));
  const lockedMoved = (x: Action) => ctx.store.withLock(x.subject, async () => movedOnIssue(ctx, x));
  let rt: ReturnType<typeof createRunner>;
  let container: string;

  const onSignal = (sig: NodeJS.Signals) => {
    if (signal === null) {
      signal = sig;
      if (current) {
        current.killed = true;
        killGroup(current.child, 'SIGTERM');
      }
      // Gone from the markers first, so of siblings interrupted together the last one sees none and removes the job container.
      ctx.store.removeLiveMarker(a.subject, marker);
      cleanup = rt.removeUsed(() => ctx.store.liveAgents(a.subject).length > 0);
    } else {
      hard = true;
      if (current) killGroup(current.child, 'SIGKILL');
      hardStop();
    }
  };

  const moved = (counted?: boolean) => movedOnIssue(ctx, a, counted);
  const reportOut = (out: NonNullable<AgentOutcome['out']>): AgentOutcome => ({ code: 0, out });

  async function body(): Promise<AgentOutcome> {
    // The agent finished while nothing watched: its result is reported without starting it again.
    let again: { paragraph: string; session?: string } | undefined;
    for (;;) {
      let session: string | undefined;
      let usage: Usage | undefined;
      if (again || !existsSync(a.result_file!)) {
        if (again) {
          // A sibling cannot touch this process's env file; ready the container again only to cover one a sibling's stop removed in the meantime.
          rt.starts.delete(container);
          const gone = await lockedMoved(a);
          if (gone) return reportOut(gone);
          const r = rt.rerun(a, again.paragraph, again.session);
          if (!r) return { code: 2, error: engine.modelCommandMissing(a.agent!.profile, a.agent!.model!) };
          current = r;
        } else {
          const plan = a.agent!.model !== undefined ? rt.modelPlan(a) : undefined;
          if (plan === null) return { code: 2, error: engine.modelCommandMissing(a.agent!.profile, a.agent!.model!) };
          const gone = await lockedMoved(a);
          if (gone) return reportOut(gone);
          current = rt.launch(a, plan);
        }
        rt.running.set(current.key, current);
        await current.child.done;
        if (signal !== null || hard) return { code: signal === 'SIGINT' ? 130 : 143 };
        if (current.moved) return reportOut(current.moved);
        if (current.refused) return { code: 1, error: current.refused };
        if (current.killed && current.stop) {
          const s = await current.stop;
          if (s.kind === 'stopped') return reportOut({ ...a.subject, stage: s.stage });
          if (s.kind === 'failed') return { code: 1, error: s.message };
          return reportOut(moved() ?? { ...a.subject, stage: a.stage });
        }
        session = current.model ? (current.model.seen ?? current.model.session) : undefined;
        usage = current.model?.usage;
      }
      const f = await rt.finishAgent(a, session, usage, moved);
      switch (f.kind) {
        case 'reported':
        case 'advisory':
          return reportOut(f.out);
        case 'moved':
          return reportOut(f.at);
        case 'refused':
        case 'advisory-refused':
          return { code: 2, error: f.message };
        case 'failed':
          return { code: 1, error: f.message };
        case 'abandoned':
          return { code: 2, error: `result rejected twice, left for a person: ${f.message}` };
        case 'halted':
          return { code: signal === 'SIGINT' ? 130 : 143 };
        case 'rerun':
          again = { paragraph: f.paragraph, ...(session ? { session } : {}) };
      }
    }
  }

  try {
    // Seen by `werk next` in any process: this action's prompt file is not rewritten while this runs. Claimed first in the try, so the finally releases it.
    const other = ctx.store.claimLiveMarker(a.subject, marker);
    const name = `${labelOf(ctx, a.subject)} ${a.stage}${a.reviewer ? ` (${a.reviewer})` : ''}`;
    if (other === 'contended') return { code: 2, error: `${name} is being claimed by another werk agent at the same moment; nothing started` };
    if (other !== undefined) return { code: 2, error: `${name} already runs in werk agent (pid ${other})` };
    rt = createRunner(ctx, { halted: () => signal !== null, interrupted: () => signal !== null, fail: () => {}, movedOn: lockedMoved }, handlers);
    container = containerName(ctx.root, a.subject);
    signals.on('SIGINT', onSignal);
    signals.on('SIGTERM', onSignal);
    let result: AgentOutcome | 'hard';
    try {
      result = await Promise.race([body(), hardStopped]);
    } catch (e) {
      if (signal === null && !hard) throw e;
      result = { code: 1 };
    }
    if (signal !== null || hard) {
      if (cleanup) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([cleanup, hardStopped, new Promise<void>((r) => (timer = setTimeout(r, CLEANUP_MS)))]);
        clearTimeout(timer);
      }
      return { code: signal === 'SIGINT' ? 130 : 143 };
    }
    await Promise.all(rt.stops);
    return result as AgentOutcome;
  } finally {
    signals.off('SIGINT', onSignal);
    signals.off('SIGTERM', onSignal);
    await closeAllProxies();
    try {
      ctx.store.removeLiveMarker(a.subject, marker);
    } catch {
      // gone with the job
    }
  }
}

/**
 * `werk routine run <name>`: starts an attempt (or continues the one `werk next` handed out), then runs a command routine's command or
 * runs the agent routine through `runAgent`. The code is 0 when it ran (filed or noop), 1 when the routine failed (journaled), more for a werk error (a usage error is thrown).
 */
export async function runRoutine(ctx: Ctx, name: string, opts: { attempt?: string; signals?: NodeJS.EventEmitter } = {}): Promise<{ code: number; out?: engine.RoutineOutcome; error?: string }> {
  const begun = await engine.routineBegin(ctx, name, opts.attempt === undefined ? {} : { attempt: opts.attempt });
  if (begun.failed !== undefined) return { code: 1, error: `routine ${name} failed: ${begun.failed}` };
  if (!begun.action) return engine.routineCommand(ctx, name);
  const r = await runAgent(ctx, begun.action, opts.signals ? { signals: opts.signals } : {});
  if (r.out?.routine !== undefined) return { code: 0, out: { routine: r.out.routine, stage: 'routine', filed: r.out.filed ?? [], skipped: r.out.skipped ?? [] } };
  // A routine that failed is journaled `abandoned`; that is the routine's failure (1), not a werk error (2).
  const abandoned = ctx.journal.read().findLast((e) => e.routine === name)?.kind === 'abandoned';
  return { code: r.code === 2 && abandoned ? 1 : r.code, ...(r.error !== undefined ? { error: r.error } : {}) };
}
