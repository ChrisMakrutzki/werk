// `werk run`: the driver loop of skills/werk/SKILL.md as werk's own code, for projects whose agent profiles are
// `command` profiles, or model profiles with `[run] model_command`. It calls the engine in process and writes state only through `started` and `report`
// (plus the `abandoned` journal line for an action it leaves for a person).

import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError } from './config.js';
import * as engine from './engine.js';
import { type Action, type Ctx, UsageError } from './engine.js';
import { TransitionError } from './machine.js';
import { parseResult, type ResultStage } from './results.js';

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
  pid: number | undefined;
  /** Resolves with the exit code (null when killed by a signal) once the child has exited. */
  done: Promise<number | null>;
}

interface Running {
  key: string;
  action: Action;
  child: Child;
  log: string;
  /** Sent SIGTERM by an interrupt: its result is not reported. */
  killed: boolean;
}

const key = (a: Action): string => (a.kind === 'exec' ? a.command! : a.result_file!);
const label = (a: Action): string => (a.reviewer ? `${a.stage} (${a.reviewer})` : a.stage);
const mtime = (file: string): number | null => (existsSync(file) ? statSync(file).mtimeMs : null);
const say = (text: string): void => console.error(text);

/** Runs a shell command in its own process group, output appended to a log file. */
export function spawnLogged(command: string, cwd: string, logFile: string): Child {
  const fd = openSync(logFile, 'a');
  let pid: number | undefined;
  const done = new Promise<number | null>((resolve) => {
    const child = spawn(command, { cwd, env: process.env, shell: true, stdio: ['ignore', fd, fd], detached: true });
    pid = child.pid;
    child.on('error', (e) => {
      appendFileSync(logFile, `\n[werk] could not start: ${e.message}\n`);
      resolve(null);
    });
    child.on('close', (code) => resolve(code));
  });
  closeSync(fd);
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
  const { only, once = false, json = false } = opts;
  const checksInterval = opts.checksIntervalMs ?? CHECKS_INTERVAL_MS;
  const signals = opts.signals ?? process;
  const mine = (n: number) => only === undefined || n === only;

  const running = new Map<string, Running>();
  const handled = new Map<string, number | null>();
  const givenUp = new Set<string>();
  /** Actions rejected once this run, with the paragraph their prompt carries for the rerun. */
  const rejected = new Map<string, string>();
  const touched = new Set<number>();
  const startStages = new Map(engine.status(ctx, true).map((j) => [j.issue, j.stage]));

  let failed = false;
  let fatal: number | null = null;
  let stopSignal: NodeJS.Signals | null = null;
  let hard = false;
  let wake = (): void => {};
  let woken = new Promise<void>((r) => (wake = r));
  let hardStop = (): void => {};
  const hardStopped = new Promise<'hard'>((r) => (hardStop = () => r('hard')));

  const stopped = () => stopSignal !== null || fatal !== null || hard;

  const onSignal = (sig: NodeJS.Signals) => {
    if (stopSignal === null) {
      stopSignal = sig;
      for (const r of running.values()) {
        if (r.action.kind === 'agent') {
          r.killed = true;
          killGroup(r.child, 'SIGTERM');
        }
      }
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

  /** Journals the start and spawns the profile's command (its resume form when there is one). */
  function launch(a: Action): Running {
    const command = a.kind === 'exec' ? a.command! : (a.agent!.resume ?? a.agent!.command!);
    if (a.kind === 'agent') {
      try {
        engine.started(ctx, a.issue, { reviewer: a.reviewer });
      } catch (e) {
        say(`#${a.issue} ${label(a)}: started not journaled: ${(e as Error).message}`);
      }
    }
    const log = logFile(a);
    return { key: key(a), action: a, child: spawnLogged(command, a.cwd, log), log, killed: false };
  }

  function start(a: Action): void {
    const r = launch(a);
    running.set(r.key, r);
    const how = a.kind === 'agent' ? (a.agent!.model !== undefined ? `model ${a.agent!.model}` : `command ${(a.agent!.resume ?? a.agent!.command!).split(/\s+/)[0]}`) : '';
    say(a.kind === 'exec' ? `#${a.issue} ${a.stage}: started` : `#${a.issue} ${label(a)}: started (${how})`);
  }

  // ── handling ─────────────────────────────────────────────────────────────

  /** The action's own result file: its error when invalid, else null. */
  function checkOwn(a: Action): string | null {
    const file = a.result_file!;
    if (!existsSync(file)) return `result file ${file} does not exist`;
    const r = parseResult((a.stage === 'review' ? 'review' : a.stage) as ResultStage, readFileSync(file, 'utf8'));
    return r.ok ? null : r.error;
  }

  const markHandled = (a: Action) => handled.set(key(a), mtime(a.result_file!));

  /** Reports a finished agent action; a first rejection starts it again, a second leaves it for a person. */
  async function finishAgent(a: Action): Promise<void> {
    const k = key(a);
    const own = checkOwn(a);
    if (own === null) {
      try {
        const out = await engine.report(ctx, a.issue, { reviewer: a.reviewer });
        markHandled(a);
        say(`#${a.issue} ${label(a)}: reported, now ${out.stage}${out.waiting_for?.length ? `; waiting for ${out.waiting_for.join(', ')}` : ''}`);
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
      appendFileSync(a.prompt_file!, `\n\n${paragraph}\n`);
      say(`#${a.issue} ${label(a)}: result rejected, starting again`);
      const r = launch(a);
      running.set(k, r);
      return;
    }

    ctx.journal.append(a.issue, { kind: 'abandoned', stage: a.stage, ...(a.reviewer ? { reviewer: a.reviewer } : {}), error: message });
    givenUp.add(k);
    failed = true;
    say(`#${a.issue} ${label(a)}: result rejected twice, left for a person: ${message}`);
  }

  async function handle(r: Running, code: number | null): Promise<void> {
    running.delete(r.key);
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
    await finishAgent(a);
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
      if (file && existsSync(file) && !readFileSync(file, 'utf8').includes(paragraph)) appendFileSync(file, `\n\n${paragraph}\n`);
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
        touched.add(a.issue);
        const k = key(a);
        if (running.has(k) || givenUp.has(k)) continue;
        if (a.kind === 'agent') {
          if (handled.has(k) && handled.get(k) === mtime(a.result_file!) && mtime(a.result_file!) !== null) continue;
          if (a.agent!.model !== undefined) {
            const m = engine.modelCommand(
              ctx.config.run,
              a.agent!.model,
              {
                prompt_file: a.prompt_file!,
                result_file: a.result_file!,
                worktree: a.cwd,
                job_dir: ctx.store.exchangeDir(a.issue, a.worktree ?? undefined),
                usage_file: ctx.store.usageFile(a.issue, a.stage, a.reviewer, a.worktree ?? undefined),
              },
              a.session,
            );
            if (m === null) {
              fail(`profile "${a.agent!.profile}" uses a model ("${a.agent!.model}"); set [run] model_command to run model profiles under werk run`, 2);
              break;
            }
            a.agent = { ...a.agent!, ...m };
          }
          if (existsSync(a.result_file!)) {
            await finishAgent(a);
            continue;
          }
        }
        start(a);
      }
      if (stopped()) break;
      if (once) {
        while (running.size && !stopped()) await waitOne();
        break;
      }
      if (running.size === 0) {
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
  }

  await Promise.race([loop(), hardStopped]);
  signals.off('SIGINT', onSignal);
  signals.off('SIGTERM', onSignal);

  // ── summary ──────────────────────────────────────────────────────────────

  const jobs = engine.status(ctx, true).filter((j) => touched.has(j.issue) || (mine(j.issue) && startStages.get(j.issue) !== j.stage));
  if (json) console.log(JSON.stringify(jobs, null, 2));
  else if (!jobs.length) console.log('nothing to do');
  else for (const j of jobs) console.log(`#${j.issue} ${j.stage}${j.pr ? ` PR ${j.pr.url}` : ''}${j.waiting_for ? ` — waiting for ${j.waiting_for}` : ''}`);

  if (stopSignal !== null) return stopSignal === 'SIGINT' ? 130 : 143;
  if (fatal !== null) return fatal;
  return failed ? 1 : 0;
}
