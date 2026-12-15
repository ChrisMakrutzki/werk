// `werk run`: the driver loop of skills/werk/SKILL.md as werk's own code, for projects whose agent profiles are
// `command` profiles, or model profiles with `[run] model_command`; a profile with `sandbox` runs in a container, except a build in a pal space, which pal's own sandbox governs. It calls the engine in process and writes state only through `started` and `report`
// (plus the `abandoned` journal line for an action it leaves for a person).

import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { agentInJobContainer, buildSandbox, ConfigError } from './config.js';
import * as engine from './engine.js';
import { type Action, type Ctx, UsageError } from './engine.js';
import { appendNoFollow, openAppendNoFollow, readFileNoFollow } from './exec.js';
import { gitEnv, gitIdentityEnv, hostGitIdentity } from './git.js';
import { builderIssue } from './views/model.js';
import { TransitionError } from './machine.js';
import { parseResult, type ResultStage } from './results.js';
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

interface Running {
  key: string;
  action: Action;
  child: Child;
  log: string;
  /** Sent SIGTERM by an interrupt: its result is not reported. */
  killed: boolean;
  /** A sandboxed action that did not start: already given up and printed, nothing to report. */
  refused?: boolean;
  /** A build in a pal space: the pal calls it waits on, instead of a child process. */
  pal?: PalControl;
}

/** The pal subprocesses one pal build waits on, stoppable without touching its agent. */
interface PalControl {
  /** The pal agent id, once known. */
  id: string | null;
  stopped: boolean;
  stop(): void;
  /** Runs `pal args`; `env` is the environment it gets (werk's own when omitted). */
  call(args: string[], env?: NodeJS.ProcessEnv): Promise<PalReply>;
  /** Resolves after ms, or when stopped. */
  sleep(ms: number): Promise<void>;
}

interface PalReply {
  ok: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result: any;
  error?: string;
}

interface PalAgent {
  id: string;
  label: string;
  status?: string;
  needs_you?: boolean;
  claude_dir?: string;
}

/** How a pal build's sequence ended: the builder's turn is over, the agent or pal is gone, or werk run was interrupted. */
type PalEnd = 'turn' | 'gone' | 'stopped';

const PAL_NUDGE = 'Write the result file as the prompt says, then stop.';
/** Ten seconds between needs-you polls; WERK_PAL_POLL_MS shortens it for the CLI-driven tests. */
const palPollMs = (): number => Number(process.env.WERK_PAL_POLL_MS) || 10_000;

function palControl(): PalControl {
  const children = new Set<ChildProcess>();
  const sleepers = new Set<() => void>();
  const ctl: PalControl = {
    id: null,
    stopped: false,
    stop() {
      ctl.stopped = true;
      for (const c of children) c.kill('SIGTERM');
      for (const w of sleepers) w();
    },
    call(args, env) {
      if (ctl.stopped) return Promise.resolve({ ok: false, result: null, error: 'stopped' });
      return new Promise((resolve) => {
        const child = execFile('pal', args, { env: gitEnv(env), maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
          children.delete(child);
          // A failed call still answers with the envelope on stdout (a timed-out wait carries the status).
          try {
            const j = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: string };
            resolve({ ok: j.ok === true, result: j.result ?? null, error: j.error });
          } catch {
            resolve({ ok: false, result: null, error: (stderr.trim() || err?.message || 'unparsable output').split('\n')[0] });
          }
        });
        children.add(child);
      });
    },
    sleep(ms) {
      return new Promise((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          sleepers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        sleepers.add(done);
      });
    },
  };
  return ctl;
}

/** A build in a pal space: a model profile, with a runner that has spaces. */
const palBuild = (a: Action): boolean => a.kind === 'agent' && a.stage === 'build' && a.agent?.model !== undefined && a.runner === 'pal';

const key = (a: Action): string => (a.kind === 'exec' ? a.command! : a.result_file!);
const label = (a: Action): string => (a.reviewer ? `${a.stage} (${a.reviewer})` : a.stage);
const mtime = (file: string): number | null => (existsSync(file) ? statSync(file).mtimeMs : null);
const say = (text: string): void => console.error(text);

/** How long an interrupt waits for the containers to be removed before returning anyway. */
const CLEANUP_MS = 8000;

/** Runs a shell command, or the program `argv` names, in its own process group, output appended to a log file. */
export function spawnLogged(command: string, cwd: string, logFile: string, argv?: string[]): Child {
  const fd = openAppendNoFollow(logFile);
  let pid: number | undefined;
  const done = new Promise<number | null>((resolve) => {
    const child = argv
      ? spawn(argv[0]!, argv.slice(1), { cwd, env: process.env, stdio: ['ignore', fd, fd], detached: true })
      : spawn(command, { cwd, env: process.env, shell: true, stdio: ['ignore', fd, fd], detached: true });
    pid = child.pid;
    child.on('error', (e) => {
      try {
        appendNoFollow(logFile, `\n[werk] could not start: ${e.message}\n`);
      } catch {
        // the log is a courtesy
      }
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
  /** Pal builds sent the no-result-file nudge this run: at most once each. */
  const nudged = new Set<string>();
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

  /** Controls of in-flight `pal agent list` lookups for already-written results, so a signal can stop them. */
  const lookups = new Set<PalControl>();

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
      for (const l of lookups) l.stop();
      for (const r of running.values()) {
        if (r.action.kind === 'agent') {
          r.killed = true;
          // A pal build stops waiting on pal; its agent keeps working in its space.
          if (r.pal) r.pal.stop();
          else killGroup(r.child, 'SIGTERM');
        }
      }
      cleanup = removeUsed();
      wake();
    } else {
      hard = true;
      for (const l of lookups) l.stop();
      for (const r of running.values()) {
        if (r.pal) r.pal.stop();
        else killGroup(r.child, 'SIGKILL');
      }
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
  function journalStarted(a: Action): void {
    if (a.kind !== 'agent') return;
    try {
      engine.started(ctx, a.issue, { reviewer: a.reviewer });
    } catch (e) {
      say(`#${a.issue} ${label(a)}: started not journaled: ${(e as Error).message}`);
    }
  }

  /** The sandbox an action's own process runs in: an agent's profile; for a gate or check (it is werk itself, on the host) the one its commands use, which it only needs ready. */
  const sandboxOf = (a: Action): string | undefined => (a.kind === 'agent' ? a.agent!.sandbox : a.worktree ? buildSandbox(ctx.config) : undefined);

  /** Journals the start and spawns the profile's command (its resume form when there is one). */
  function launch(a: Action): Running {
    const command = a.kind === 'exec' ? a.command! : (a.agent!.resume ?? a.agent!.command!);
    const log = logFile(a);
    const sandbox = sandboxOf(a);
    if (sandbox !== undefined) return launchSandboxed(a, command, sandbox, log);
    journalStarted(a);
    return { key: key(a), action: a, child: spawnLogged(command, a.cwd, log), log, killed: false };
  }

  /** The job container of a build or review action, started once however many actions of the job ask. */
  function ensureJobContainer(a: Action, sandbox: string, log: string): Promise<{ hostOpen: boolean }> {
    const name = containerName(ctx.root, a.issue);
    const entry = used.get(name) ?? { issue: a.issue, job: true, envFile: envFilePath(ctx.root, a.issue), foreignNet: false };
    used.set(name, entry);
    let start = starts.get(name);
    if (!start) {
      start = startJobContainer({ root: ctx.root, config: ctx.config, sandboxName: sandbox, issue: a.issue, worktree: a.worktree!, log, token: agentInJobContainer(ctx.config, ctx.runner) });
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
  function launchSandboxed(a: Action, command: string, sandbox: string, log: string): Running {
    const child: Child = { pid: undefined, done: Promise.resolve(null) };
    const r: Running = { key: key(a), action: a, child, log, killed: false };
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
        journalStarted(a);
        sayStarted(a);
        const spawned = spawnLogged(command, a.cwd, log, argv);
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
    return r;
  }

  function start(a: Action): void {
    if (palBuild(a)) {
      running.set(key(a), palRunning(a, (ctl) => palSequence(a, ctl)));
      return;
    }
    const r = launch(a);
    running.set(r.key, r);
    // A sandboxed action says so once its container is ready.
    if (sandboxOf(a) === undefined) sayStarted(a);
  }

  function sayStarted(a: Action): void {
    const how = a.kind === 'agent' ? (a.agent!.model !== undefined ? `model ${a.agent!.model}` : `command ${(a.agent!.resume ?? a.agent!.command!).split(/\s+/)[0]}`) : '';
    say(a.kind === 'exec' ? `#${a.issue} ${a.stage}: started` : `#${a.issue} ${label(a)}: started (${how})`);
  }

  // ── pal builds ───────────────────────────────────────────────────────────

  const brief = (a: Action) => engine.freshBrief(a);
  const builderLabel = (a: Action) => `werk #${a.issue} build`;

  /** The builders pal lists for this job, else a failure message. */
  async function palList(a: Action, ctl: PalControl): Promise<PalAgent[] | string> {
    const r = await ctl.call(['agent', 'list', '--dir', a.worktree ?? a.cwd, '--label', builderLabel(a), '--json']);
    if (!r.ok) return r.error ?? 'failed';
    return (Array.isArray(r.result) ? (r.result as PalAgent[]) : []).filter((x) => builderIssue(x.label) === a.issue);
  }

  /** Journals a started builder (a failure is printed and ignored) with the pal id as its session. */
  function palStarted(a: Action, id: string, claudeDir?: unknown): void {
    try {
      engine.started(ctx, a.issue, { session: id, ...(typeof claudeDir === 'string' && claudeDir !== '' && isAbsolute(claudeDir) ? { claudeDir } : {}) });
    } catch (e) {
      say(`#${a.issue} ${label(a)}: started not journaled: ${(e as Error).message}`);
    }
  }

  /** Step 4: waits for the builder's turn; a needs_you wait polls until answered, a timeout waits again. */
  async function palAwait(a: Action, ctl: PalControl, id: string, afterStart: boolean): Promise<PalEnd> {
    let after = afterStart;
    for (;;) {
      const r = await ctl.call(['agent', 'wait', id, ...(after ? ['--after-start'] : []), '--timeout', '3600', '--json']);
      if (ctl.stopped) return 'stopped';
      after = false;
      if (r.result?.needs_you === true) {
        const end = await palNeedsYou(a, ctl, id);
        if (end) return end;
        continue;
      }
      if (r.ok) return 'turn';
      if (r.result?.status === 'working') continue; // pal's own timeout: a builder may work for hours
      say(`#${a.issue} ${label(a)}: pal agent wait ${id} failed: ${r.error ?? 'failed'}`);
      return 'gone';
    }
  }

  /** Step 5: journals the wait once, then polls until the builder is answered; null when it is. */
  async function palNeedsYou(a: Action, ctl: PalControl, id: string): Promise<PalEnd | null> {
    ctx.journal.append(a.issue, { kind: 'needs-you', stage: a.stage, session: id });
    say(`#${a.issue} ${label(a)}: needs you in pal (${id}); pal agent read ${id} shows the prompt`);
    for (;;) {
      await ctl.sleep(palPollMs());
      if (ctl.stopped) return 'stopped';
      const list = await palList(a, ctl);
      if (ctl.stopped) return 'stopped';
      if (typeof list === 'string') {
        say(`#${a.issue} ${label(a)}: pal agent list failed: ${list}`);
        return 'gone';
      }
      const agent = list.find((x) => x.id === id);
      if (!agent) {
        say(`#${a.issue} ${label(a)}: pal agent ${id} is gone`);
        return 'gone';
      }
      if (agent.needs_you !== true) return null;
    }
  }

  /** Sends the builder a message, then awaits its turn; a failed send is the agent being gone. */
  async function palSend(a: Action, ctl: PalControl, id: string, text: string): Promise<PalEnd> {
    const r = await ctl.call(['agent', 'send', id, text, '--json']);
    if (ctl.stopped) return 'stopped';
    if (!r.ok) {
      say(`#${a.issue} ${label(a)}: pal agent send ${id} failed: ${r.error ?? 'failed'}`);
      return 'gone';
    }
    return palAwait(a, ctl, id, true);
  }

  /** Step 2: a new builder in the job's space. */
  async function palStart(a: Action, ctl: PalControl): Promise<PalEnd> {
    // The host's git identity goes along, so a commit works inside pal's container.
    const env = { ...process.env, ...gitIdentityEnv(await hostGitIdentity(ctx.root)) };
    const r = await ctl.call(['-C', a.worktree ?? a.cwd, 'agent', 'start', ctx.config.run.pal_agent, '--model', a.agent!.model!, '--task', brief(a), '--label', builderLabel(a), '--json'], env);
    if (ctl.stopped) return 'stopped';
    const id = (r.result as { id?: unknown } | null)?.id;
    if (!r.ok || typeof id !== 'string') {
      say(`#${a.issue} ${label(a)}: pal agent start failed: ${r.error ?? 'no id'}`);
      return 'gone';
    }
    ctl.id = id;
    palStarted(a, id, (r.result as { claude_dir?: unknown }).claude_dir);
    say(`#${a.issue} ${label(a)}: started in pal (${id})`);
    return palAwait(a, ctl, id, true);
  }

  /**
   * The check before a pal build starts or continues an agent: why the action is refused, else null. A profile with `sandbox`
   * runs only when pal's own sandbox applies and the host has a git identity; werk's `[sandboxes.<name>]` does not run the builder, only the job's repo commands.
   * When pal's sandbox applies the build runs sandboxed, which is journaled once per job.
   */
  async function palSandboxGate(a: Action): Promise<string | null> {
    const ctl = palControl();
    lookups.add(ctl);
    let status: engine.PalSandboxStatus;
    try {
      const r = await ctl.call(['-C', ctx.root, 'host', '--json']);
      status = engine.palSandboxStatus(r);
    } finally {
      lookups.delete(ctl);
    }
    if (stopped()) return null;
    const sandbox = a.agent!.sandbox;
    if (!status.applies) return sandbox !== undefined ? status.reason : null;
    if (sandbox !== undefined) {
      const id = await hostGitIdentity(ctx.root);
      if (!id.name) return 'git user.name is not set; a commit in the container would fail';
      if (!id.email) return 'git user.email is not set; a commit in the container would fail';
    }
    if (!ctx.journal.read().some((e) => e.issue === a.issue && e.kind === 'pal-sandbox')) ctx.journal.append(a.issue, { kind: 'pal-sandbox', stage: 'build', ...(sandbox !== undefined ? { sandbox } : {}) });
    return null;
  }

  /** Whether a pal build may start or continue an agent; a refusal is printed, and the action is left alone for this run. */
  async function palAllowed(a: Action): Promise<boolean> {
    const why = await palSandboxGate(a);
    if (stopped()) return false;
    if (why === null) return true;
    say(`#${a.issue} ${label(a)}: sandbox ${a.agent!.sandbox}: ${why}`);
    givenUp.add(key(a));
    failed = true;
    return false;
  }

  /** Steps 1 to 4 for a build action: find the builder, else start one. */
  async function palSequence(a: Action, ctl: PalControl): Promise<PalEnd> {
    const list = await palList(a, ctl);
    if (ctl.stopped) return 'stopped';
    if (typeof list === 'string') {
      say(`#${a.issue} ${label(a)}: pal agent list failed: ${list}`);
      return 'gone';
    }
    const found = list.find((x) => x.id === a.session) ?? list[0];
    if (!found) return palStart(a, ctl);
    ctl.id = found.id;
    if (found.needs_you === true) {
      const end = await palNeedsYou(a, ctl, found.id);
      return end ?? palAwait(a, ctl, found.id, false);
    }
    if (found.status === 'working') {
      say(`#${a.issue} ${label(a)}: awaiting builder in pal (${found.id})`);
      return palAwait(a, ctl, found.id, false);
    }
    const sent = await ctl.call(['agent', 'send', found.id, engine.continueBrief(a), '--json']);
    if (ctl.stopped) return 'stopped';
    if (!sent.ok) return palStart(a, ctl);
    palStarted(a, found.id, found.claude_dir);
    say(`#${a.issue} ${label(a)}: continued in pal (${found.id})`);
    return palAwait(a, ctl, found.id, true);
  }

  /** A running pal build: `child.done` is the whole sequence, 0 for a finished turn, 1 for a builder given up, null when interrupted. */
  function palRunning(a: Action, steps: (ctl: PalControl) => Promise<PalEnd>): Running {
    const ctl = palControl();
    const done = steps(ctl).then((end) => (end === 'turn' ? 0 : end === 'gone' ? 1 : null));
    return { key: key(a), action: a, child: { pid: undefined, done }, log: logFile(a), killed: false, pal: ctl };
  }

  /** The id of the builder pal finds for an action, for reporting a result file that was already there. */
  async function palFindId(a: Action): Promise<string | null> {
    const ctl = palControl();
    lookups.add(ctl);
    let list: Awaited<ReturnType<typeof palList>>;
    try {
      list = await palList(a, ctl);
    } finally {
      lookups.delete(ctl);
    }
    if (typeof list === 'string') return null;
    return (list.find((x) => x.id === a.session) ?? list[0])?.id ?? null;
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
  async function finishAgent(a: Action, pal: string | null = null): Promise<void> {
    const k = key(a);
    const own = checkOwn(a);
    if (own === null) {
      try {
        const out = await engine.report(ctx, a.issue, { reviewer: a.reviewer, ...(pal ? { session: pal } : {}) });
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
      if (pal) {
        // The builder still sits in its space: it gets the rejection there, the prompt file stays as it is.
        say(`#${a.issue} ${label(a)}: result rejected, sent to the builder`);
        running.set(k, palRunning(a, (ctl) => ((ctl.id = pal), palSend(a, ctl, pal, paragraph))));
        return;
      }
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
      if (palBuild(a)) {
        // No builder to send it to: a new one starts, so pal's sandbox is checked again.
        if (!(await palAllowed(a))) return;
        running.set(k, palRunning(a, (ctl) => palSequence(a, ctl)));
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
    if (r.pal) {
      if (code !== 0) {
        // The agent or pal is gone: state stays as it is and the action is left for this run.
        givenUp.add(r.key);
        failed = true;
        return;
      }
      const id = r.pal.id!;
      if (!existsSync(a.result_file!) && !nudged.has(r.key) && !stopped()) {
        nudged.add(r.key);
        say(`#${a.issue} ${label(a)}: nudged (no result file)`);
        running.set(r.key, palRunning(a, (ctl) => ((ctl.id = id), palSend(a, ctl, id, PAL_NUDGE))));
        return;
      }
      await finishAgent(a, id);
      return;
    }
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
      if (r?.pal) continue; // a pal builder got the paragraph as a message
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
          if (a.agent!.model !== undefined && !palBuild(a)) {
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
            const found = palBuild(a) ? await palFindId(a) : null;
            // A signal interrupted the lookup: leave the result for the next run to report.
            if (stopped()) break;
            await finishAgent(a, found);
            reported = true;
            continue;
          }
          if (palBuild(a) && !(await palAllowed(a))) {
            if (stopped()) break;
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
        if (reported) continue;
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
