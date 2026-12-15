// `werk run`: the driver loop of skills/werk/SKILL.md as werk's own code, for projects whose agent profiles are
// `command` profiles, or model profiles with `[run] model_command`; a profile with `sandbox` runs in a container. It calls the engine
// in process and writes state only through `started`, `report` and `stopped` (plus the `abandoned` journal line for an action it
// leaves for a person). A model agent's stdout is read as Claude Code's stream-json: a readable log per action, its session id and
// usage, and a stop for an agent that stalls or loops.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentInJobContainer, buildSandbox, ConfigError } from './config.js';
import * as engine from './engine.js';
import { type Action, type Ctx, UsageError } from './engine.js';
import { appendNoFollow, openAppendNoFollow, readFileNoFollow } from './exec.js';
import { TransitionError } from './machine.js';
import { parseResult, type ResultStage } from './results.js';
import { clean, eventSession, formatLine, LineSplitter, LoopCounter, parseEvent, readable, resultUsage, toolCalls } from './stream.js';
import type { Usage } from './usage.js';
import { logKey } from './views/model.js';
import { closeAllProxies, containerBin, containerName, envFilePath, execArgs, ForeignNetwork, hostPortsWarning, oneShotName, prepareOneShot, removeJobSandbox, removeOneShot, startJobContainer } from './sandbox.js';

export const CHECKS_INTERVAL_MS = 5 * 60_000;

export interface RunOptions {
  only?: number;
  once?: boolean;
  json?: boolean;
  /** How long to wait for CI checks before asking `next` again; five minutes unless a test shortens it. */
  checksIntervalMs?: number;
  /** Where SIGINT and SIGTERM come from. */
  signals?: NodeJS.EventEmitter;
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
  child: Child;
  log: string;
  /** Sent SIGTERM by an interrupt or a stop: its result is not reported. */
  killed: boolean;
  /** A sandboxed action that did not start: already given up and printed, nothing to report. */
  refused?: boolean;
  /** A model profile's run: its stdout is a stream. */
  model?: ModelRun;
}

/** How werk starts a model action: the command line, and the session id it passes. */
interface ModelPlan {
  command: string;
  session?: string;
}

const key = (a: Action): string => (a.kind === 'exec' ? a.command! : a.result_file!);
const label = (a: Action): string => (a.reviewer ? `${a.stage} (${a.reviewer})` : a.stage);
const mtime = (file: string): number | null => (existsSync(file) ? statSync(file).mtimeMs : null);
const say = (text: string): void => console.error(text);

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

export async function run(ctx: Ctx, opts: RunOptions = {}): Promise<number> {
  const startedAt = Date.now();
  const { only, once = false, json = false } = opts;
  const checksInterval = opts.checksIntervalMs ?? CHECKS_INTERVAL_MS;
  const signals = opts.signals ?? process;
  const mine = (n: number) => only === undefined || n === only;

  const running = new Map<string, Running>();
  const handled = new Map<string, number | null>();
  const givenUp = new Set<string>();
  /** Actions rejected once this run, with the paragraph their prompt carries for the rerun. */
  const rejected = new Map<string, string>();
  /** The session a rejected run recorded, which its one rerun continues. */
  const rerunSession = new Map<string, string>();
  /** The stops in progress: an agent killed for stalling or looping, until the job is in needs-human. */
  const stops = new Set<Promise<void>>();
  /** The in-flight or finished start of each job container, so concurrent launches share one. */
  const starts = new Map<string, Promise<{ hostOpen: boolean }>>();
  /** The starts still running. */
  const starting = new Set<Promise<unknown>>();
  /** The jobs whose host-port warning was printed this run. */
  const hostWarned = new Set<number>();
  /** The containers this run started or reused, until they are removed: name → issue, whether it is a job container, its env file. */
  const used = new Map<string, { issue: number; job: boolean; envFile: string; foreignNet?: boolean }>();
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

  /** Removes every container this run used, with the job containers' volumes and env files; failures only warn. */
  async function removeUsed(): Promise<void> {
    const all = async (): Promise<void> => {
      // One-shots first: a job's network cannot go while a one-shot of it is attached.
      for (const job of [false, true]) {
        await Promise.all(
          [...used]
            .filter(([, u]) => u.job === job)
            .map(async ([name, u]) => {
              const warnings = u.job ? await removeJobSandbox(ctx.root, u.issue, process.env, u.foreignNet) : await removeOneShot(name, u.envFile).then((w) => (w ? [w] : []));
              for (const w of warnings) say(`werk: warning: #${u.issue}: ${w}`);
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

  const onSignal = (sig: NodeJS.Signals) => {
    if (stopSignal === null) {
      stopSignal = sig;
      for (const r of running.values()) {
        if (r.action.kind === 'agent') {
          r.killed = true;
          killGroup(r.child, 'SIGTERM');
        }
      }
      cleanup = removeUsed();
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

  // ── starting ─────────────────────────────────────────────────────────────

  const logFile = (a: Action) => join(ctx.store.jobDir(a.issue), `${a.reviewer ? `review.${a.reviewer}` : a.stage}.run.log`);

  /** Journals the start of an agent action; a failure is printed and ignored. */
  function journalStarted(a: Action, session?: string): void {
    if (a.kind !== 'agent') return;
    try {
      engine.started(ctx, a.issue, { reviewer: a.reviewer, ...(session ? { session } : {}) });
    } catch (e) {
      say(`#${a.issue} ${label(a)}: started not journaled: ${(e as Error).message}`);
    }
  }

  /** The sandbox an action's own process runs in: an agent's profile; for a gate or check (it is werk itself, on the host) the one its commands use, which it only needs ready. */
  const sandboxOf = (a: Action): string | undefined => (a.kind === 'agent' ? a.agent!.sandbox : a.worktree ? buildSandbox(ctx.config) : undefined);

  /** Where the live log of an action goes: a host-only folder (`.werk/state/live/<n>/`) that no container mounts writable, so an agent cannot plant or append to it. Readers (`werk logs`, the dashboard) still strip control characters and read in bounded chunks. */
  const liveLog = (a: Action) => ctx.store.liveLogFile(a.issue, logKey(a.stage, a.reviewer));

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
    const r: Running = { key: key(a), action: a, child: { pid: undefined, done: Promise.resolve(null) }, log, killed: false, ...(plan ? { model: { ...(plan.session ? { session: plan.session } : {}), loop: new LoopCounter() } } : {}) };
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
   * Stops a model agent that stalled or looped: kills it (its job container too, which stops the processes inside), says why in
   * its readable log, and hands the job to a person through `engine.stopped`. A stop is not a failure of this run.
   */
  function stopAgent(r: Running, why: 'stall' | 'loop', reason: string): void {
    if (r.killed || stopSignal !== null) return;
    const a = r.action;
    r.killed = true;
    clearTimeout(r.model?.stall);
    killGroup(r.child, 'SIGTERM');
    const inContainer = a.worktree !== null && sandboxOf(a) !== undefined;
    if (inContainer) {
      for (const other of running.values()) if (other !== r && other.action.issue === a.issue) other.killed = true;
    }
    const stop = (async () => {
      if (inContainer) {
        const name = containerName(ctx.root, a.issue);
        const foreignNet = used.get(name)?.foreignNet;
        used.delete(name);
        starts.delete(name);
        for (const w of await removeJobSandbox(ctx.root, a.issue, process.env, foreignNet)) say(`werk: warning: #${a.issue}: ${w}`);
      }
      writeLive(a, formatLine({ kind: 'werk', text: `stopped: ${reason}` }));
      try {
        await engine.stopped(ctx, a.issue, { stage: a.stage, ...(a.reviewer ? { reviewer: a.reviewer } : {}), ...(r.model && (r.model.seen ?? r.model.session) ? { session: r.model.seen ?? r.model.session } : {}), why, reason });
        say(`#${a.issue} ${label(a)}: stopped (${why}): ${reason}; now needs-human`);
      } catch (e) {
        givenUp.add(r.key);
        if (!(e instanceof UsageError)) failed = true;
        say(`#${a.issue} ${label(a)}: ${(e as Error).message}`);
      }
    })();
    stops.add(stop);
    void stop.finally(() => stops.delete(stop));
  }

  /** The job container of a build or review action, started once however many actions of the job ask. */
  function ensureJobContainer(a: Action, sandbox: string, log: string): Promise<{ hostOpen: boolean }> {
    const name = containerName(ctx.root, a.issue);
    const entry = used.get(name) ?? { issue: a.issue, job: true, envFile: envFilePath(ctx.root, a.issue), foreignNet: false };
    used.set(name, entry);
    let start = starts.get(name);
    if (!start) {
      start = startJobContainer({ root: ctx.root, config: ctx.config, sandboxName: sandbox, issue: a.issue, worktree: a.worktree!, log, token: agentInJobContainer(ctx.config) });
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
        if (a.kind === 'agent') argv = [containerBin(), ...execArgs(containerName(ctx.root, a.issue), envFilePath(ctx.root, a.issue), a.worktree, command)];
      } else {
        // Registered before the container exists, so an interrupt during the start still removes it.
        const name = oneShotName(ctx.root, a.issue, a.stage);
        const envFile = envFilePath(ctx.root, a.issue, a.stage);
        used.set(name, { issue: a.issue, job: false, envFile });
        const prepared = prepareOneShot({ root: ctx.root, config: ctx.config, sandboxName: sandbox, issue: a.issue, stage: a.stage, command });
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
      if (hostOpen && !hostWarned.has(a.issue)) {
        hostWarned.add(a.issue);
        const line = hostPortsWarning(a.issue);
        say(line);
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
          if (w) say(`werk: warning: #${a.issue}: ${w}`);
        }
      }
    };
    child.done = spawnIt().catch((e: unknown) => {
      if (r.killed) return null;
      say(`#${a.issue} ${label(a)}: sandbox ${sandbox}: ${(e as Error).message}`);
      givenUp.add(r.key);
      failed = true;
      r.refused = true;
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
    say(a.kind === 'exec' ? `#${a.issue} ${a.stage}: started` : `#${a.issue} ${label(a)}: started (${how})`);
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
      { prompt_file: a.prompt_file!, result_file: a.result_file!, worktree: a.cwd, job_dir: ctx.store.exchangeDir(a.issue, a.worktree ?? undefined), usage_file: ctx.store.usageFile(a.issue, a.stage, a.reviewer, a.worktree ?? undefined) },
      cont,
      { fresh: { session: fresh, brief: engine.freshBrief(a) }, continued },
    );
    if (m === null) return null;
    if (m.resume !== undefined) return { command: m.resume, session: cont! };
    return { command: m.command, ...(run.model_command!.includes('{session}') ? { session: fresh } : {}) };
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
    const r = parseResult(a.stage as ResultStage, text);
    return r.ok ? null : r.error;
  }

  const markHandled = (a: Action) => handled.set(key(a), mtime(a.result_file!));

  /** Reports a finished agent action; a first rejection starts it again, a second leaves it for a person. */
  async function finishAgent(a: Action, session?: string, usage?: Usage): Promise<void> {
    const k = key(a);
    const own = checkOwn(a);
    if (own === null) {
      try {
        const out = await engine.report(ctx, a.issue, { reviewer: a.reviewer, ...(session ? { session } : {}), ...(usage ? { usage } : {}) });
        markHandled(a);
        if (out.counted) say(`#${a.issue} ${label(a)}: already counted with the round, now ${out.stage}`);
        else say(`#${a.issue} ${label(a)}: reported, now ${out.stage}${out.waiting_for?.length ? `; waiting for ${out.waiting_for.join(', ')}` : ''}`);
      } catch (e) {
        if (e instanceof UsageError) {
          // Our own file is valid; another reviewer's is not, or the job moved on. Their handling decides.
          markHandled(a);
          say(`#${a.issue} ${label(a)}: ${(e as Error).message}`);
        } else {
          givenUp.add(k);
          failed = true;
          say(`#${a.issue} ${label(a)}: ${(e as Error).message}`);
        }
      }
      return;
    }

    const message = `invalid ${a.stage} result for #${a.issue}: ${own}`;
    ctx.journal.append(a.issue, { kind: 'report', stage: a.stage, ...(a.reviewer ? { reviewer: a.reviewer } : {}), valid: false, error: own });

    if (!rejected.has(k)) {
      const paragraph = `werk rejected your result: ${message}. Fix the result file, then stop.`;
      if (stopped()) {
        say(`#${a.issue} ${label(a)}: ${message}`);
        return;
      }
      rejected.set(k, paragraph);
      try {
        // The folder is re-checked right before the append: the agent may have swapped it or the file for a link.
        ctx.store.exchangeDir(a.issue, a.worktree ?? undefined);
        appendNoFollow(a.prompt_file!, `\n\n${paragraph}\n`);
      } catch (e) {
        givenUp.add(k);
        failed = true;
        say(`#${a.issue} ${label(a)}: ${(e as Error).message}`);
        return;
      }
      say(`#${a.issue} ${label(a)}: result rejected, starting again`);
      if (a.agent!.model !== undefined) {
        // The rerun continues the session the first run recorded, when there is one.
        const plan = modelPlan(a, { paragraph, ...(session ? { session } : {}) });
        if (plan === null) return;
        running.set(k, launch(a, plan));
        return;
      }
      running.set(k, launch(a));
      return;
    }

    if (a.advisory && a.reviewer) {
      // An advisory reviewer must not hold the round: report it failed so the blocking reviewers decide.
      givenUp.add(k);
      try {
        const out = await engine.report(ctx, a.issue, { reviewer: a.reviewer, failed: true });
        say(`#${a.issue} ${label(a)}: no valid result twice, reported failed; now ${out.stage}${out.waiting_for?.length ? `; waiting for ${out.waiting_for.join(', ')}` : ''}`);
      } catch (e) {
        if (!(e instanceof UsageError)) failed = true;
        say(`#${a.issue} ${label(a)}: ${(e as Error).message}`);
      }
      return;
    }

    ctx.journal.append(a.issue, { kind: 'abandoned', stage: a.stage, ...(a.reviewer ? { reviewer: a.reviewer } : {}), error: message });
    givenUp.add(k);
    failed = true;
    say(`#${a.issue} ${label(a)}: result rejected twice, left for a person: ${message}`);
  }

  async function handle(r: Running, code: number | null): Promise<void> {
    running.delete(r.key);
    if (r.refused) return;
    const a = r.action;
    if (a.kind === 'exec') {
      if (code === 0 || code === 1) say(`#${a.issue} ${a.stage}: done`);
      else {
        failed = true;
        say(`#${a.issue} ${a.stage}: ${a.command} exited ${code ?? 'by a signal'}, see ${r.log}`);
      }
      return;
    }
    if (r.killed) return;
    await finishAgent(a, r.model ? (r.model.seen ?? r.model.session) : undefined, r.model?.usage);
  }

  /** Waits for any running action to finish and handles it. */
  async function waitOne(): Promise<void> {
    const r = await Promise.race([...running.values()].map((x) => x.child.done.then((code) => ({ x, code }))));
    if (hard) return;
    await handle(r.x, r.code);
  }

  /** Keeps a rerun's rejection paragraph on its prompt, which `next` renders afresh. */
  function restoreParagraphs(): void {
    for (const [k, paragraph] of rejected) {
      const r = running.get(k);
      const file = r?.action.prompt_file;
      if (!file || !existsSync(file)) continue;
      try {
        ctx.store.exchangeDir(r.action.issue, r.action.worktree ?? undefined);
        if (!readFileNoFollow(file).includes(paragraph)) appendNoFollow(file, `\n\n${paragraph}\n`);
      } catch {
        // not a regular file or folder: the next prompt render replaces it
      }
    }
  }

  async function sleep(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([new Promise<void>((r) => (timer = setTimeout(r, ms))), woken]);
    clearTimeout(timer);
  }

  // ── the loop ─────────────────────────────────────────────────────────────

  async function loop(): Promise<void> {
    while (!stopped()) {
      // A stopped agent's job is in needs-human before the next pass looks at it.
      await Promise.all(stops);
      /** An already-written result file was reported this pass: the next stage is only known to `next`. */
      let reported = false;
      let actions: Action[];
      try {
        actions = await engine.next(ctx, only);
      } catch (e) {
        fail((e as Error).message, errorCode(e));
        break;
      }
      restoreParagraphs();
      for (const a of actions) {
        if (stopped()) break;
        const k = key(a);
        if (running.has(k) || givenUp.has(k)) continue;
        if (a.kind === 'agent') {
          if (handled.has(k) && handled.get(k) === mtime(a.result_file!) && mtime(a.result_file!) !== null) continue;
          let plan: ModelPlan | undefined;
          if (a.agent!.model !== undefined) {
            const p = modelPlan(a);
            if (p === null) {
              fail(`profile "${a.agent!.profile}" uses a model ("${a.agent!.model}"); set [run] model_command to run model profiles under werk run`, 2);
              break;
            }
            plan = p;
          }
          if (existsSync(a.result_file!)) {
            await finishAgent(a);
            reported = true;
            continue;
          }
          start(a, plan);
          continue;
        }
        start(a);
      }
      if (stopped()) break;
      if (once) {
        while (running.size && !stopped()) await waitOne();
        break;
      }
      if (running.size === 0) {
        if (reported || stops.size) continue;
        if (engine.status(ctx).some((j) => mine(j.issue) && j.waiting_on === 'checks')) {
          await sleep(checksInterval);
          continue;
        }
        break;
      }
      await waitOne();
    }
    // Nothing more starts; what still runs is waited for.
    while (running.size && !hard) await waitOne();
    await Promise.all(stops);
  }

  await Promise.race([loop(), hardStopped]);
  if (cleanup) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([cleanup, hardStopped, new Promise<void>((r) => (timer = setTimeout(r, CLEANUP_MS)))]);
    clearTimeout(timer);
  }
  signals.off('SIGINT', onSignal);
  signals.off('SIGTERM', onSignal);
  // A job container left running keeps no proxy past this run.
  await closeAllProxies();

  // ── summary ──────────────────────────────────────────────────────────────

  const jobs = engine.status(ctx, true, startedAt).filter((j) => mine(j.issue));
  if (json) console.log(JSON.stringify(jobs, null, 2));
  else if (!jobs.length) console.log('nothing to do');
  else {
    for (const j of jobs) {
      console.log(`#${j.issue} ${j.stage}${j.pr ? ` PR ${j.pr.url}` : ''}${j.waiting_for ? ` — waiting for ${j.waiting_for}` : ''}`);
      for (const l of engine.findingLines(j.findings)) console.log(l);
    }
  }

  if (stopSignal !== null) return stopSignal === 'SIGINT' ? 130 : 143;
  if (fatal !== null) return fatal;
  return failed ? 1 : 0;
}
