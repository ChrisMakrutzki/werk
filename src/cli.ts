#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, SINCE_HELP, loadConfig, sinceMs } from './config.js';
import { doctor } from './doctor.js';
import { EventReader, eventLine, type WerkEvent } from './events.js';
import { type Detached, claimDriver, describeDriver, driverLive, otherDriver, readDriver, releaseDriver, startDetached, touchDriver, updateDriver } from './driver.js';
import { planSandboxBuild, runSandboxBuild, SHIPPED_SANDBOX } from './sandbox.js';
import { gitEnv } from './git.js';
import * as engine from './engine.js';
import { UsageError } from './engine.js';
import { clock, describe, type JournalEntry, runningActions } from './journal.js';
import { logs } from './logs.js';
import { TransitionError } from './machine.js';
import { entrySubject, parseSubject, type Subject, subjectKey, subjectLabel } from './subject.js';
import { openEditor, runIssue } from './issues.js';
import { issueRef, parseIssueRef } from './types.js';
import { describeRoutineReport, lastRun } from './routines.js';
import { run, runAgent, runRoutine } from './run.js';
import { describeStats, type LaterFixes, stats } from './stats.js';
import { removeToken, tokenStorePath, writeToken } from './token.js';

const USAGE = `werk: turns board issues into reviewed pull requests

Usage: werk [-C <dir>] [--json] <command> [args]
       werk --version

Commands:
  login [--remove]                         save a Claude token for sandboxed agents (from stdin or a no-echo prompt; create one with: claude setup-token);
                                           --remove: delete it
  doctor                                   check config, gh auth, board, runner, gate; names every failure
  sandbox build [<name>]                   build werk's base image and each [sandboxes.<name>] image (or just <name>) with Apple container;
                                           the build context is the Containerfile's folder; the BuildKit VM is stopped after
  next [--only <issue>] [--no-routines] [--run-start <time>]
                                           reconcile, claim ready issues, print ready actions; with none left, the due routines (not with --only or --no-routines);
                                           --run-start: when your run began (an ISO time), so [routines] per_run counts what it started
  run [--only <issue>] [--once | --watch] [--no-routines]
                                           drive the pipeline without a Claude session (model profiles need [run] model_command); --once: one pass, no routines;
                                           --watch: stay up, asking again every [run] poll (the files source also on each issue file change), until a signal;
                                           holds the driver lock, and refuses while another driver works the project
  driver status|claim [--force]|release    the driver lock (.werk/state/driver.json): who drives the project, since when, last seen;
                                           claim/release: for a session driver (/werk loop) at the start and end of its loop; --force replaces a live holder
  driver start [--only <issue>]            start werk run --watch so it outlives this command (output in .werk/state/watch.log, or through [run] launch),
                                           wait until it holds the driver lock, print its status line; refuses while another driver works the project
  events [--follow | --wait] [--since <duration|time>] [--needs-you]
                                           what a person watching cares about, one line each: claims, jobs that need you (with what to run),
                                           PRs ready, merges, the driver's own life; --follow: keep printing; --wait: wait for the next, print it, exit;
                                           --since: only events after that time (the last event's "at" re-arms --wait without a repeat);
                                           --needs-you: only those that need a person
  driver pause|resume|stop [--now]         pause: the driver claims no ready issue (jobs in flight go on) until resume;
                                           stop: werk run starts nothing more, waits for what runs and exits; --now: SIGTERM, stopping its agents
  routines [show <name>]                   the routines: origin, kind, every, state, last attempt, due, open issues; show: the effective file
  routine run <name> [--dry-run]           run one routine now, ignoring when it is due; --dry-run: change nothing, say what it would file (an agent routine: its prompt)
  agent <subject> [--reviewer <name>]      run one sandboxed agent action in its container, then journal and report it (next hands it out as exec)
  report <subject> [--session <handle>] [--reviewer <name> [--failed]] [--tokens <n>]
                                           validate the stage's result file and transition
  started <subject> [--reviewer <name>] [--session <handle>]
                                           the driver started an agent action; journals it, and werk next leaves its prompt alone
  gate <issue>                             run the gate in the job's worktree and transition
  check <issue> --reviewer <name>          run a check reviewer's command in the job's worktree and report its review
  status [--all] [--since <duration|time|last-routine:<name>>] jobs: stage, counters, worktree, PR, what each waits for (--all: finished ones too);
                                           --since: only jobs with a journal entry at or after that time (last-routine:<name>: when that routine last ran)
  resume <issue> [--answer <text>]         take a job out of needs-human; --answer: the person's answer to the question a builder stopped with (a job that left build)
  approve <issue>                          local mode: approve the gated commit of a job in ready-to-merge and land it
  reject <issue> [--reason <text>]         local mode: send a job in ready-to-merge to needs-human
  drop <issue> [--dry-run]                 remove worktree and state; leaves PR and issue alone
  spec edit <issue> [--file <path>]        replace the job's stored spec with the file, or with what $VISUAL or $EDITOR leaves; journals it, posts it on the issue, keeps the stage
  log [<subject>] [--since <duration|time|last-routine:<name>>] [--stats]
                                           the journal, oldest first: claims, transitions, effects, agents, gates, checks;
                                           --since: a duration ("1h") or a date ("2026-12-12"), a local time ("2026-12-12 21:04", as printed here) or one with Z or an offset,
                                           or last-routine:<name>: when that routine last ran to a valid report (everything if it never did);
                                           --stats: time per stage, gate runs and review rounds per job, merges per day, merged jobs by rounds and gate runs and whether they needed a later fix
  logs [-f|--follow] <subject> [--stage <key>]
                                           the readable live log werk run or werk agent wrote for a model agent; key: intake, spec, build or review.<reviewer>
                                           (default: the issue's latest agent); -f: follow it until the agent ends
  dashboard [<dir>...]                     jobs, board, running agents and the journal, live in the terminal; read-only;
                                           with folders, a tab for each that has .werk/config.toml
  factory [<dir>...] [--print [--width <cols>]]
                                           the pipeline drawn from the config, live; --print writes it once as text;
                                           with folders, a tab (or with --print, a section) for each that has .werk/config.toml

  issue new "<title>" [--ready] [--label <l>]... [--no-edit]
                                           files source only: create .werk/issues/<n>-<slug>.md (status backlog, or ready), then open $VISUAL or $EDITOR on it
  issue list [--status <s>] [--label <l>]...  open issues (--status: those with that status, closed ones too; every --label must match)
  issue show <id>                          the issue file, then its <n>.log.md
  issue move <id> <status>                 set backlog, ready, approved, done or rejected (the other statuses are werk's)
  issue close <id> [--as completed|not_planned|duplicate]
                                           done (completed) or rejected (not_planned, duplicate), with closed_as
  issue edit <id>                          open $VISUAL or $EDITOR on the issue file, then check that it parses
  issue import --from github [--status <s>]... [--owner <login> --project <n> [--status-field <name>]] [--dry-run]
                                           move the board's open issues into .werk/issues/ (any source; reads the board, changes nothing on GitHub);
                                           --status: only items with that werk status or backlog; --owner/--project: a board other than [source];
                                           --dry-run: print what it would write

A <subject> is an issue (12, #12 or W-12) or routine:<name>.

Exit codes: 0 done, 1 a step failed, 2 usage or invalid result.`;

/** The folders a view shows: those given that hold .werk/config.toml, or the project itself when none is given. */
function projectRoots(dirs: string[], root: string): string[] {
  if (!dirs.length) return [root];
  const roots = dirs.map((d) => resolve(d)).filter((d) => existsSync(join(d, '.werk', 'config.toml')));
  if (!roots.length) throw new UsageError(`no folder with .werk/config.toml among: ${dirs.join(', ')}`);
  return roots;
}

/** The main worktree when dir is inside a linked git worktree and the main worktree holds .werk/config.toml, else null. Never throws, never prints. */
function mainWorktree(dir: string): string | null {
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv() });
    const [gitDir, common] = out.split('\n');
    if (!gitDir || !common || gitDir === common || basename(common) !== '.git') return null;
    const main = dirname(common);
    return existsSync(join(main, '.werk', 'config.toml')) ? main : null;
  } catch {
    return null;
  }
}

/**
 * The project folder. From inside a linked git worktree (a job's), the main worktree when it holds .werk/config.toml, even if the
 * worktree carries its own copy. Otherwise the nearest directory upwards holding .werk/config.toml, else dir itself.
 */
function findRoot(dir: string): string {
  const main = mainWorktree(resolve(dir));
  if (main) return main;
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, '.werk', 'config.toml'))) return d;
    if (dirname(d) === d) return resolve(dir);
  }
}

/** The token werk login reads: all of stdin when it is not a terminal, else one line typed without echo. */
async function readTokenInput(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let data = '';
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) data += chunk as string;
    return data;
  }
  process.stderr.write('Claude token (create one with: claude setup-token): ');
  return await new Promise<string>((resolvePromise, reject) => {
    let line = '';
    const finish = (err?: Error): void => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      if (err) reject(err);
      else resolvePromise(line);
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish();
        if (ch === '\u0003') return finish(new Error('cancelled'));
        if (ch === '\u007f' || ch === '\b') line = line.slice(0, -1);
        else line += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.resume();
  });
}

const LAST_ROUTINE = /^last-routine:(.*)$/s;

function cutoffArg(raw: string, ctx: engine.Ctx): number {
  const m = LAST_ROUTINE.exec(raw);
  if (m) {
    const name = m[1]!;
    if (!ctx.routines.some((r) => r.name === name)) throw new UsageError(`--since last-routine:${name}: no routine "${name}"`);
    return lastRun(ctx.journal.read(), name) ?? 0;
  }
  const t = sinceMs(raw);
  if (t === null) throw new UsageError(SINCE_HELP);
  return t;
}

function issueArg(positionals: string[], cmd: string): number {
  const raw = positionals[1];
  const n = raw ? parseIssueRef(raw) : null;
  if (n === null) throw new UsageError(`${cmd} needs an issue number`);
  return n;
}

/** The subject of `started`, `report`, `agent`, `logs` and `log`: an issue (`12`, `#12`, `W-12`) or `routine:<name>`. */
function subjectArg(positionals: string[], cmd: string): Subject {
  const raw = positionals[1];
  const s = raw ? parseSubject(raw) : null;
  if (s === null) throw new UsageError(`${cmd} needs an issue number or routine:<name>`);
  return s;
}

/** An action as `werk next --json` prints it: an issue action keeps `issue: <n>` in its first place, a routine action has `routine: <name>` there. */
function wireAction(a: engine.Action): object {
  const { subject, ...rest } = a;
  return { ...subject, ...rest };
}

function onlyArg(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = parseIssueRef(raw);
  if (n === null) throw new UsageError('--only needs an issue number');
  return n;
}

/** `--run-start`: an ISO time, as `/werk` notes it before its first `werk next`. */
function runStartArg(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const t = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(raw) ? Date.parse(raw.replace(' ', 'T')) : NaN;
  if (Number.isNaN(t)) throw new UsageError(`--run-start needs an ISO time like "2026-12-12T09:30:00Z", got "${raw}"`);
  return t;
}

function tokensArg(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--tokens needs a whole number, got "${raw}"`);
  return n;
}

function printHuman(cmd: string, out: unknown, source: { kind: string }): void {
  const ref = (n: number) => issueRef(source, n);
  if (cmd === 'next') {
    const actions = out as engine.Action[];
    if (!actions.length) return console.log('no actions');
    for (const a of actions) {
      const who = a.kind === 'exec' ? a.command : `${a.reviewer ? `${a.reviewer} ${a.advisory ? 'advisory ' : ''}reviewer, ` : ''}profile ${a.agent!.profile}`;
      console.log(`${subjectLabel(a.subject, source)} ${a.stage}: ${who}${a.prompt_file ? `\n  prompt ${a.prompt_file}\n  result ${a.result_file}` : ''}`);
    }
    return;
  }
  if (cmd === 'status') {
    const jobs = out as ReturnType<typeof engine.status>;
    if (!jobs.length) return console.log('no jobs in progress');
    for (const j of jobs) {
      const extra = [
        j.stage === 'done' ? null : `gate ${j.counters.gate_attempts}`,
        j.stage === 'done' ? null : `review ${j.counters.review_rounds}`,
        j.pr ? `PR ${j.pr.url}` : null,
        j.worktree,
      ].filter(Boolean);
      console.log(`${ref(j.issue)} ${j.stage}${extra.length ? ` (${extra.join(', ')})` : ''}${j.waiting_for ? `\n  waiting for ${j.waiting_for}` : ''}`);
      for (const l of engine.findingLines(j.findings)) console.log(l);
    }
    return;
  }
  if (cmd === 'log') {
    const entries = out as JournalEntry[];
    if (!entries.length) return console.log('no journal entries');
    for (const e of entries) console.log(describe(e, source));
    return;
  }
  if (cmd === 'started') {
    const r = out as { issue?: number; routine?: string; stage: string; reviewer?: string };
    if (r.routine !== undefined) return console.log(`routine ${r.routine}: started`);
    return console.log(`${ref(r.issue!)}: started ${r.stage}${r.reviewer ? ` (${r.reviewer})` : ''}`);
  }
  if (cmd === 'report' && (out as { routine?: string }).routine !== undefined) {
    return console.log(describeRoutineReport(out as Parameters<typeof describeRoutineReport>[0], ref));
  }
  if (cmd === 'spec') {
    const s = out as Awaited<ReturnType<typeof engine.editSpec>>;
    return console.log(`${ref(s.issue)}: ${s.changed ? `spec edited (${s.stage})` : 'spec unchanged'}`);
  }
  if (cmd === 'drop') {
    const d = out as Awaited<ReturnType<typeof engine.drop>>;
    for (const s of d.steps) console.log(`${d.dry_run ? 'would ' : ''}${s}`);
    return;
  }
  const r = out as { issue: number; stage: string; reviewer?: string; waiting_for?: string[]; pass?: boolean; log?: string; carried?: { issue: number; branch: string }[]; repro?: string; mutation?: string };
  const carried = r.carried?.length ? `, branch carries ${r.carried.map((c) => ref(c.issue)).join(', ')}` : '';
  const gate = r.repro ? `gate passed (log ${r.log}), but no test fails without the change: ${r.repro}; ` : r.mutation ? `gate passed (log ${r.log}), but ${r.mutation}; ` : r.pass === undefined && !carried ? '' : `${cmd === 'check' ? `check ${r.reviewer}` : 'gate'} ${r.pass || carried ? 'passed' : 'failed'}${carried} (log ${r.log}); `;
  const waiting = r.waiting_for ? `; waiting for ${r.waiting_for.join(', ')}` : '';
  console.log(`${ref(r.issue)}: ${gate}now ${r.stage}${waiting}`);
}

async function main(argv: string[]): Promise<number> {
  let json = false;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        C: { type: 'string', short: 'C' },
        json: { type: 'boolean' },
        only: { type: 'string' },
        once: { type: 'boolean' },
        watch: { type: 'boolean' },
        'no-routines': { type: 'boolean' },
        'run-start': { type: 'string' },
        attempt: { type: 'string' },
        session: { type: 'string' },
        follow: { type: 'boolean', short: 'f' },
        stage: { type: 'string' },
        answer: { type: 'string' },
        reason: { type: 'string' },
        file: { type: 'string' },
        reviewer: { type: 'string' },
        failed: { type: 'boolean' },
        tokens: { type: 'string' },
        'dry-run': { type: 'boolean' },
        all: { type: 'boolean' },
        remove: { type: 'boolean' },
        since: { type: 'string' },
        print: { type: 'boolean' },
        stats: { type: 'boolean' },
        width: { type: 'string' },
        ready: { type: 'boolean' },
        label: { type: 'string', multiple: true },
        status: { type: 'string', multiple: true },
        from: { type: 'string' },
        owner: { type: 'string' },
        project: { type: 'string' },
        'status-field': { type: 'string' },
        as: { type: 'string' },
        'no-edit': { type: 'boolean' },
        force: { type: 'boolean' },
        now: { type: 'boolean' },
        wait: { type: 'boolean' },
        'needs-you': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    });
    json = values.json ?? false;
    const cmd = positionals[0];
    if (values.version) {
      const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
      console.log(pkg.version);
      return 0;
    }
    if (values.help || !cmd) {
      console.log(USAGE);
      return cmd || values.help ? 0 : 2;
    }

    if (cmd === 'login') {
      if (positionals.length > 1) throw new UsageError('werk login takes no arguments; pipe the token on stdin or type it at the prompt');
      const path = tokenStorePath(process.env);
      if (values.remove) {
        const had = removeToken(path);
        if (json) console.log(JSON.stringify({ path, removed: had }));
        else console.log(had ? `removed ${path}` : `no token saved at ${path}`);
        return 0;
      }
      const token = (await readTokenInput()).replace(/\r?\n$/, '');
      if (!token || /[\s\x00-\x1f\x7f]/.test(token)) throw new UsageError('the token must be one line without whitespace or control characters (create one with: claude setup-token)');
      writeToken(path, token);
      if (json) console.log(JSON.stringify({ path }));
      else console.log(`saved the Claude token to ${path}`);
      return 0;
    }

    const root = findRoot(values.C ?? process.cwd());
    if (cmd === 'doctor') {
      const checks = await doctor(root);
      if (json) console.log(JSON.stringify(checks, null, 2));
      else for (const c of checks) console.log(`${c.warn ? '!' : c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`);
      return checks.every((c) => c.ok) ? 0 : 1;
    }
    if (cmd === 'sandbox') {
      if (positionals[1] !== 'build' || positionals.length > 3) throw new UsageError('usage: werk sandbox build [<name>]');
      const plan = planSandboxBuild(loadConfig(root), root, SHIPPED_SANDBOX, process.getuid!(), process.getgid!(), positionals[2]);
      if ('error' in plan) {
        if (plan.kind === 'usage') throw new UsageError(plan.error);
        throw new Error(plan.error);
      }
      const { built } = await runSandboxBuild(plan);
      if (json) console.log(JSON.stringify({ base: 'werk-base', built }, null, 2));
      else for (const b of built) console.log(`built ${b.image} (sandbox ${b.sandbox})`);
      return 0;
    }
    if (cmd === 'dashboard') {
      // Only the views load the terminal UI library.
      const { runDashboard } = await import('./views/dashboard.js');
      return await runDashboard(projectRoots(positionals.slice(1), root));
    }
    if (cmd === 'factory') {
      const { printFactory, runFactory } = await import('./views/factory.js');
      if (!values.print) {
        if (values.width !== undefined) throw new UsageError('--width only applies with --print');
        return await runFactory(projectRoots(positionals.slice(1), root));
      }
      const width = values.width === undefined ? (process.stdout.columns ?? 100) : Number(values.width);
      if (!Number.isInteger(width) || width < 60) throw new UsageError('--width needs a number of columns, 60 or more');
      const roots = projectRoots(positionals.slice(1), root);
      console.log(roots.map((r) => (roots.length > 1 ? `── ${basename(r)} ──\n\n` : '') + printFactory(r, width)).join('\n\n'));
      return 0;
    }
    if (cmd === 'issue') return await runIssue(root, loadConfig(root), positionals, values, json);
    const ctx = engine.makeCtx(root, loadConfig(root));
    let out: unknown;
    // A session driver's commands keep its lock fresh.
    if (cmd === 'next' || cmd === 'started' || cmd === 'report') await touchDriver(ctx.store, 'session');
    switch (cmd) {
      case 'events':
        return await eventsCommand(ctx, { follow: values.follow ?? false, wait: values.wait ?? false, needsYou: values['needs-you'] ?? false, ...(values.since !== undefined ? { since: cutoffArg(values.since, ctx) } : {}) }, json);
      case 'driver':
        return await driverCommand(ctx, positionals, { force: values.force ?? false, now: values.now ?? false, only: onlyArg(values.only) }, json);
      case 'next': {
        const other = otherDriver(ctx.store);
        if (other && other.mode !== 'session') throw new UsageError(`${describeDriver(other, (n) => issueRef(ctx.config.source, n))} drives this project; run one driver per project at a time`);
        // A paused session driver claims nothing new.
        const paused = readDriver(ctx.store)?.paused === true;
        out = engine.sandboxedAsExec(await engine.next(ctx, onlyArg(values.only), undefined, { routines: !values['no-routines'] && !paused, claims: !paused, ...(values['run-start'] !== undefined ? { runStart: runStartArg(values['run-start'])! } : {}) }), ctx.config, root);
        break;
      }
      case 'agent': {
        const r = await runAgent(ctx, await engine.agentAction(ctx, subjectArg(positionals, cmd), values.reviewer));
        if (r.out) print('report', r.out, json, ctx.config.source);
        else if (r.error !== undefined) {
          if (json) console.log(JSON.stringify({ error: r.error }));
          else console.error(`werk: ${r.error}`);
        }
        return r.code;
      }
      case 'run':
        if (values.once && values.watch) throw new UsageError('--once and --watch do not go together: --once makes one pass, --watch stays up');
        return await run(ctx, { only: onlyArg(values.only), once: values.once ?? false, watch: values.watch ?? false, json, noRoutines: values['no-routines'] ?? false, ...(process.env.WERK_TEST_SELF_FILE ? { selfFile: process.env.WERK_TEST_SELF_FILE } : {}) });
      case 'routines': {
        if (positionals[1] === 'show') {
          const name = positionals[2];
          if (name === undefined || positionals.length > 3) throw new UsageError('usage: werk routines show <name>');
          const r = ctx.routines.find((x) => x.name === name);
          if (!r) throw new UsageError(`no routine "${name}"`);
          if (json) console.log(JSON.stringify({ name, origin: r.origin, file: r.shown, text: r.text }, null, 2));
          else process.stdout.write(r.text.endsWith('\n') ? r.text : `${r.text}\n`);
          return 0;
        }
        if (positionals.length > 1) throw new UsageError('usage: werk routines [show <name>]');
        const rows = await engine.routinesTable(ctx);
        if (json) console.log(JSON.stringify(rows, null, 2));
        else if (!rows.length) console.log('no routines');
        else {
          const table = [
            ['name', 'origin', 'kind', 'every', 'state', 'last attempt', 'due', 'open issues'],
            ...rows.map((r) => [r.name, r.origin, r.kind === 'agent' ? `agent ${r.agent}` : 'command', r.every, r.state === 'off' ? `off: ${r.reason}` : r.state, r.last_attempt ? clock(r.last_attempt) : 'never', r.due ? 'yes' : 'no', r.issues === null ? 'unknown' : r.issues.map((n) => issueRef(ctx.config.source, n)).join(', ') || '-']),
          ];
          const widths = table[0]!.map((_, i) => Math.max(...table.map((row) => row[i]!.length)));
          for (const row of table) console.log(row.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd());
        }
        return 0;
      }
      case 'routine': {
        const name = positionals[2];
        if (positionals[1] !== 'run' || name === undefined || positionals.length > 3) throw new UsageError('usage: werk routine run <name> [--dry-run]');
        if (values['dry-run']) {
          if (values.attempt !== undefined) throw new UsageError('--attempt does not go with --dry-run');
          const d = await engine.routineDryRun(ctx, name);
          if (json) console.log(JSON.stringify({ routine: name, dry_run: true, ...d }, null, 2));
          else if (d.error !== undefined) console.error(`werk: routine ${name} would fail: ${d.error}`);
          else if (d.prompt !== undefined) console.log(d.prompt);
          else {
            console.log(`routine ${name} (dry run): would file ${d.file!.length} issue${d.file!.length === 1 ? '' : 's'}${d.file!.length ? ':' : ''}`);
            for (const f of d.file!) console.log(`  "${f.title}" (fp ${f.fp})`);
            if (d.skipped!.length) console.log(`skipped ${d.skipped!.length}:`);
            for (const s of d.skipped!) console.log(`  "${s.title}": ${s.why}`);
          }
          return d.error !== undefined ? 1 : 0;
        }
        const r = await runRoutine(ctx, name, values.attempt === undefined ? {} : { attempt: values.attempt });
        if (r.out) print('report', r.out, json, ctx.config.source);
        else if (r.error !== undefined) {
          if (json) console.log(JSON.stringify({ error: r.error }));
          else console.error(`werk: ${r.error}`);
        }
        return r.code;
      }
      case 'report':
        out = await engine.report(ctx, subjectArg(positionals, cmd), { session: values.session, reviewer: values.reviewer, failed: values.failed, tokens: tokensArg(values.tokens) });
        break;
      case 'gate': {
        const r = await engine.gate(ctx, issueArg(positionals, cmd));
        out = r;
        print(cmd, out, json, ctx.config.source);
        return r.pass ? 0 : 1;
      }
      case 'check': {
        const r = await engine.check(ctx, issueArg(positionals, cmd), values.reviewer);
        out = r;
        print(cmd, out, json, ctx.config.source);
        return r.pass ? 0 : 1;
      }
      case 'started':
        out = engine.started(ctx, subjectArg(positionals, cmd), { session: values.session, reviewer: values.reviewer });
        break;
      case 'logs': {
        if (json) throw new UsageError('logs does not support --json');
        return await logs(ctx, subjectArg(positionals, cmd), { stage: values.stage, follow: values.follow ?? false });
      }
      case 'log': {
        const subject = positionals[1] === undefined ? undefined : subjectArg(positionals, cmd);
        const key = subject && subjectKey(subject);
        const from = values.since === undefined ? 0 : cutoffArg(values.since, ctx);
        const entries = ctx.journal.read().filter((e) => (key === undefined || subjectKey(entrySubject(e)) === key) && Date.parse(e.at) >= from);
        if (values.stats) {
          const done = entries.filter((e) => e.kind === 'transition' && e.to === 'done').map((e) => e.at).sort();
          let fixes: LaterFixes;
          try {
            fixes = { reverts: await ctx.git.reverts(), mentions: done[0] === undefined ? [] : await ctx.source.mentions(done[0]) };
          } catch (e) {
            fixes = { error: (e as Error).message };
          }
          const s = stats(entries, fixes);
          if (subject === undefined) {
            const routines = await engine.routineStats(ctx);
            if (routines.length) s.routines = routines;
          }
          if (json) console.log(JSON.stringify(s, null, 2));
          else console.log(describeStats(s, ctx.config.source));
          return 0;
        }
        out = entries;
        break;
      }
      case 'status':
        out = engine.status(ctx, values.all ?? false, values.since === undefined ? undefined : cutoffArg(values.since, ctx), await engine.localBase(ctx));
        break;
      case 'resume':
        out = await engine.resume(ctx, issueArg(positionals, cmd), values.answer);
        break;
      case 'approve':
        out = await engine.approve(ctx, issueArg(positionals, cmd));
        break;
      case 'reject':
        out = await engine.reject(ctx, issueArg(positionals, cmd), values.reason);
        break;
      case 'spec': {
        const usage = 'usage: werk spec edit <issue> [--file <path>]';
        const n = positionals[1] === 'edit' && positionals.length === 3 ? parseIssueRef(positionals[2]!) : null;
        if (n === null) throw new UsageError(usage);
        let text: string;
        if (values.file !== undefined) {
          try {
            text = readFileSync(values.file, 'utf8');
          } catch (e) {
            throw new Error(`cannot read ${values.file}: ${(e as Error).message}`);
          }
        } else {
          const dir = mkdtempSync(join(tmpdir(), 'werk-spec-'));
          try {
            const tmp = join(dir, 'spec.md');
            writeFileSync(tmp, engine.currentSpec(ctx, n));
            openEditor(tmp);
            text = readFileSync(tmp, 'utf8');
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }
        out = await engine.editSpec(ctx, n, text);
        break;
      }
      case 'drop':
        out = await engine.drop(ctx, issueArg(positionals, cmd), values['dry-run'] ?? false);
        break;
      default:
        throw new UsageError(`unknown command "${cmd}"\n\n${USAGE}`);
    }
    print(cmd, out, json, ctx.config.source);
    if (cmd === 'status' && !json) {
      const cap = ctx.config.limits.awaiting_review;
      const counted = engine.awaitingReview(ctx);
      if (cap !== undefined && counted.length >= cap) {
        console.log(`claiming paused: ${counted.length} PRs wait for a person (${counted.map((n) => `#${n}`).join(', ')}), limits.awaiting_review = ${cap}`);
      }
      const due = engine.dueRoutines(ctx);
      if (due.length) console.log(`routines: ${due.length} due (${due.join(', ')})`);
      const driver = readDriver(ctx.store);
      if (driver) console.log(`driver: ${describeDriver(driver, (n) => issueRef(ctx.config.source, n))}`);
    }
    return 0;
  } catch (e) {
    const usage = e instanceof UsageError || e instanceof ConfigError || e instanceof TransitionError || String((e as { code?: unknown }).code).startsWith('ERR_PARSE_ARGS');
    const message = (e as Error).message;
    if (json) console.log(JSON.stringify(e instanceof engine.EffectError ? { error: message, state_changed: e.stateChanged } : { error: message }));
    else console.error(`werk: ${message}`);
    return usage ? 2 : 1;
  }
}

/** `werk events`: the events so far, or (`--follow`, `--wait`) the ones that come. */
async function eventsCommand(ctx: engine.Ctx, opts: { follow: boolean; wait: boolean; needsYou: boolean; since?: number }, json: boolean): Promise<number> {
  if (opts.follow && opts.wait) throw new UsageError('--follow and --wait do not go together: --follow keeps printing, --wait prints the next and exits');
  const live = opts.follow || opts.wait;
  const reader = new EventReader(ctx.root, ctx.store, () => ({ config: ctx.config, job: (n) => ctx.store.get(n) }), live && opts.since === undefined);
  const pick = (e: WerkEvent) => (!opts.needsYou || e.needs_you) && (opts.since === undefined || Date.parse(e.at) > opts.since);
  if (!live) {
    const events = reader.read().filter(pick);
    if (json) console.log(JSON.stringify(events, null, 2));
    else for (const e of events) console.log(eventLine(e));
    return 0;
  }
  const show = (e: WerkEvent) => console.log(json ? JSON.stringify(e) : eventLine(e));
  const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (;;) {
    const events = reader.read().filter(pick);
    events.forEach(show);
    if (events.length && opts.wait) {
      // What lands together goes together.
      await nap(200);
      reader.read().filter(pick).forEach(show);
      return 0;
    }
    await nap(250);
  }
}

const DRIVER_USAGE = 'usage: werk driver status|claim [--force]|release|start [--only <issue>]|pause|resume|stop [--now]';

/** `werk driver start`: `werk run --watch` detached (or through `[run] launch`), then waits until it holds the driver lock. */
async function driverStart(ctx: engine.Ctx, only: number | undefined, json: boolean): Promise<number> {
  const ref = (n: number) => issueRef(ctx.config.source, n);
  const other = otherDriver(ctx.store);
  if (other) throw new UsageError(`${describeDriver(other, ref)} drives this project; run one driver per project at a time`);
  const began = Date.now();
  const argv = [process.execPath, process.argv[1]!, '-C', ctx.root, 'run', '--watch', ...(only !== undefined ? ['--only', String(only)] : [])];
  const command = argv.map(engine.shellQuote).join(' ');
  const { launch } = ctx.config.run;
  const log = join(ctx.store.dir, 'watch.log');
  let watcher: Detached | undefined;
  if (launch === undefined) {
    mkdirSync(ctx.store.dir, { recursive: true });
    try {
      watcher = await startDetached(argv, { cwd: ctx.root, log });
    } catch (err) {
      throw new Error(`could not start the watcher: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    const child = spawn('/bin/sh', ['-c', launch.replaceAll('{command}', () => command)], { cwd: ctx.root, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, WERK_COMMAND: command } });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    const status = await new Promise<string>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve(code === 0 ? '' : String(code ?? signal)));
    });
    if (status !== '') {
      // A launch that backgrounds a process holding stderr keeps the pipe open, so the wait for its end is bounded.
      await new Promise<void>((resolve) => {
        const { stderr: pipe } = child;
        if (pipe.readableEnded || pipe.destroyed) return resolve();
        const timer = setTimeout(resolve, 200);
        const done = () => { clearTimeout(timer); resolve(); };
        pipe.once('end', done);
        pipe.once('close', done);
      });
    }
    child.stderr.destroy();
    if (status !== '') throw new Error(`[run] launch exited ${status}${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
  }
  const wait = Number(process.env.WERK_TEST_START_WAIT_MS) > 0 ? Number(process.env.WERK_TEST_START_WAIT_MS) : 30_000;
  for (const deadline = Date.now() + wait; ; ) {
    const lock = readDriver(ctx.store);
    if (lock && lock.mode === 'watch' && driverLive(lock) && Date.parse(lock.started) >= began - 1000) {
      if (json) console.log(JSON.stringify({ driver: { ...lock, live: true } }, null, 2));
      else console.log(describeDriver(lock, ref));
      return 0;
    }
    const gone = watcher?.exited();
    if (gone !== undefined) throw new Error(`the watcher exited ${gone} before it took the driver lock; its output is in ${log}`);
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`the watcher did not take the driver lock within ${wait % 1000 === 0 ? `${wait / 1000} s` : `${wait} ms`}; its output is ${launch === undefined ? `in ${log}` : 'wherever [run] launch sends it'}`);
}

/** `werk driver status|claim|release|start|pause|resume|stop`. */
async function driverCommand(ctx: engine.Ctx, positionals: string[], opts: { force: boolean; now: boolean; only: number | undefined }, json: boolean): Promise<number> {
  const ref = (n: number) => issueRef(ctx.config.source, n);
  const { force, now } = opts;
  const sub = positionals[1];
  if (positionals.length > 2 || !['status', 'claim', 'release', 'start', 'pause', 'resume', 'stop'].includes(sub ?? '')) throw new UsageError(DRIVER_USAGE);
  if (force && sub !== 'claim') throw new UsageError('--force goes with werk driver claim');
  if (now && sub !== 'stop') throw new UsageError('--now goes with werk driver stop');
  if (sub === 'start') return await driverStart(ctx, opts.only, json);
  const say = (out: Record<string, unknown>, text: string) => console.log(json ? JSON.stringify(out, null, 2) : text);
  if (sub === 'pause' || sub === 'resume' || sub === 'stop') {
    const lock = readDriver(ctx.store);
    if (!lock || !driverLive(lock)) throw new UsageError(`no driver works this project${lock ? ` (${describeDriver(lock, ref)})` : ''}; nothing to ${sub}`);
    if (sub === 'stop') {
      if (lock.mode === 'session') throw new UsageError(`${describeDriver(lock, ref)} drives this project: a session driver stops in its session`);
      if (now) {
        process.kill(lock.pid!, 'SIGTERM');
        say({ stopped: 'now', pid: lock.pid }, `sent SIGTERM to ${describeDriver(lock, ref)}: it stops its agents and exits; a later run picks up`);
        return 0;
      }
      const after = await updateDriver(ctx.store, (l) => (l.pid === lock.pid ? { ...l, stopping: true } : undefined));
      if (!after) throw new UsageError('the driver changed meanwhile; see werk driver status');
      say({ stopping: true, pid: lock.pid }, `stopping ${describeDriver(lock, ref)}: it starts nothing more, waits for what runs, then exits`);
      return 0;
    }
    const pause = sub === 'pause';
    const after = await updateDriver(ctx.store, (l) => {
      if (l.started !== lock.started) return undefined;
      const { paused: _, ...rest } = l;
      return pause ? { ...rest, paused: true } : rest;
    });
    if (!after) throw new UsageError('the driver changed meanwhile; see werk driver status');
    const was = lock.paused === true;
    say(
      { paused: pause, changed: was !== pause },
      pause ? (was ? 'already paused' : `paused ${describeDriver(lock, ref)}: it claims no ready issue until werk driver resume; jobs in flight go on`) : was ? 'resumed: the driver claims ready issues again' : 'not paused',
    );
    return 0;
  }
  if (sub === 'status') {
    const lock = readDriver(ctx.store);
    // A killed driver's agents never reported: they only count as running while a driver is live.
    const running = !lock || !driverLive(lock) ? [] : [...runningActions(ctx.journal.read()).values()].map((e) => `${subjectLabel(entrySubject(e), ctx.config.source)} ${e.stage}${e.reviewer ? ` ${e.reviewer}` : ''}`);
    if (json) console.log(JSON.stringify({ driver: lock ? { ...lock, live: driverLive(lock) } : null, running }, null, 2));
    else {
      console.log(lock ? describeDriver(lock, ref) : 'no driver');
      if (running.length) console.log(`running: ${running.join(', ')}`);
    }
    return 0;
  }
  if (sub === 'claim') {
    const claim = await claimDriver(ctx.store, 'session', { force });
    if (!claim.ok) throw new UsageError(`${describeDriver(claim.holder, ref)} drives this project; run one driver per project at a time${claim.holder.mode === 'session' ? ' (--force replaces it, once that session has ended)' : ''}`);
    const out = { claimed: true, ...(claim.replaced ? { replaced: claim.replaced } : {}) };
    if (json) console.log(JSON.stringify(out, null, 2));
    else console.log(`driver lock claimed for this session${claim.replaced ? `; replaced ${describeDriver(claim.replaced, ref)}` : ''}`);
    return 0;
  }
  const released = await releaseDriver(ctx.store, 'session');
  if (json) console.log(JSON.stringify({ released }, null, 2));
  else console.log(released ? 'driver lock released' : 'no session holds the driver lock');
  return 0;
}

function print(cmd: string, out: unknown, json: boolean, source: { kind: string }): void {
  if (json) console.log(JSON.stringify(cmd === 'next' ? (out as engine.Action[]).map(wireAction) : out, null, 2));
  else printHuman(cmd, out, source);
}

process.exitCode = await main(process.argv.slice(2));
