// What the views show, computed from werk's state, journal and config. Pure and read-only: no tui here,
// nothing written, so tests build it from fixtures and the CLI stays independent of the terminal UI.

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Config } from '../config.js';
import { type WaitingOn, waitingFor, waitingOn } from '../engine.js';
import type { JournalEntry } from '../journal.js';
import { describe } from '../journal.js';
import { type Job, STAGE_KIND, type Stage } from '../types.js';

/** Who acts next on a job: its agent, werk itself (gate, slot, checks), a person, or nobody (finished). */
export type Actor = 'agent' | 'werk' | 'person' | 'none';

export function actorOf(w: WaitingOn): Actor {
  if (w === 'agent') return 'agent';
  if (w === 'person') return 'person';
  if (w === null) return 'none';
  return 'werk';
}

export interface Checks {
  state: 'passing' | 'pending' | 'failing';
  detail: string;
}

/** What only the slow timers know: PR checks by PR number, pal agents by issue (builders). */
export interface Live {
  checks: Map<number, Checks>;
  pal: Map<number, { id: string; status: string }>;
}

export function emptyLive(): Live {
  return { checks: new Map(), pal: new Map() };
}

export interface Snapshot {
  root: string;
  project: string;
  config: Config;
  jobs: Job[];
  entries: JournalEntry[];
  now: number;
}

export function snapshot(root: string, config: Config, jobs: Job[], entries: JournalEntry[], now = Date.now()): Snapshot {
  return { root, project: basename(root), config, jobs, entries, now };
}

export interface JobRow {
  issue: number;
  title: string;
  stage: Stage;
  /** When the job entered its stage, from the journal; null for jobs older than it. */
  since: string | null;
  gate: string;
  review: string;
  waitingOn: WaitingOn;
  actor: Actor;
  pr: { number: number; url: string } | null;
  checks: Checks | null;
  job: Job;
}

/** Titles come from the journal's claims, so no view asks the board. */
export function titles(entries: JournalEntry[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of entries) if (e.kind === 'claimed') out.set(e.issue, e.title);
  return out;
}

export function jobRows(s: Snapshot, live: Live, finished: boolean): JobRow[] {
  const names = titles(s.entries);
  const since = new Map<number, string>();
  for (const e of s.entries) if (e.kind === 'transition') since.set(e.issue, e.at);
  const { limits } = s.config;
  return s.jobs
    .filter((j) => finished || STAGE_KIND[j.stage] !== 'end')
    .map((j) => {
      const w = waitingOn(j, s.config);
      return {
        issue: j.issue,
        title: names.get(j.issue) ?? j.intake?.slug ?? '',
        stage: j.stage,
        since: since.get(j.issue) ?? null,
        gate: `${j.counters.gate_attempts}/${limits.gate_attempts}`,
        review: `${j.counters.review_rounds}/${limits.review_rounds}`,
        waitingOn: w,
        actor: actorOf(w),
        pr: j.pr ?? null,
        checks: j.pr ? (live.checks.get(j.pr.number) ?? null) : null,
        job: j,
      };
    });
}

/** The stages a job can sit in, in board order, for the board pane. */
export const BOARD_STAGES: Stage[] = ['intake', 'spec', 'spec-review', 'build', 'gate', 'review', 'ready-to-merge', 'needs-info', 'needs-human', 'done', 'rejected'];

export function boardCounts(jobs: Job[]): { stage: Stage; count: number }[] {
  return BOARD_STAGES.map((stage) => ({ stage, count: jobs.filter((j) => j.stage === stage).length }));
}

export interface RunningAgent {
  issue: number;
  stage: Stage;
  reviewer?: string;
  profile?: string;
  model?: string;
  command?: string;
  session?: string;
  started: string;
  /** From pal (builders it runs): working, idle, needs you; undefined without pal. */
  status?: string;
}

/**
 * Agents (and gate runs) started and not finished: a `started` line ends at a valid report for the same
 * issue, stage and reviewer (a review report without a reviewer ends the whole round), the gate's result,
 * the job's next transition, or a drop.
 */
export function runningAgents(entries: JournalEntry[], live?: Live): RunningAgent[] {
  const running = new Map<string, RunningAgent>();
  const key = (issue: number, stage: string, reviewer?: string) => `${issue}|${stage}|${reviewer ?? ''}`;
  const endIssue = (issue: number, stage?: string) => {
    for (const [k, a] of running) if (a.issue === issue && (stage === undefined || a.stage === stage)) running.delete(k);
  };
  for (const e of entries) {
    switch (e.kind) {
      case 'started': {
        const { at, issue, kind: _, ...rest } = e;
        running.set(key(issue, e.stage, e.reviewer), { ...rest, issue, started: at });
        break;
      }
      case 'report':
        if (!e.valid) break;
        if (e.stage === 'review' && !e.reviewer) endIssue(e.issue, 'review');
        else running.delete(key(e.issue, e.stage, e.reviewer));
        break;
      case 'gate':
        running.delete(key(e.issue, 'gate'));
        break;
      case 'transition':
      case 'dropped':
        endIssue(e.issue);
        break;
    }
  }
  const out = [...running.values()];
  for (const a of out) {
    const pal = a.stage === 'build' ? live?.pal.get(a.issue) : undefined;
    if (pal) a.status = pal.status;
  }
  return out;
}

/** One agent as `pal agent list --json` reports it. */
export interface PalAgent {
  id: string;
  label: string;
  status: string;
  needs_you?: boolean;
  dir?: string;
}

/** werk's builders among pal's agents, by issue: labelled "werk #N build" (pal puts "<space> / " before it), in the job's worktree. */
export function palBuilders(agents: PalAgent[], jobs: Job[]): Map<number, { id: string; status: string }> {
  const out = new Map<number, { id: string; status: string }>();
  for (const a of agents) {
    const m = /(?:^|\/ )werk #(\d+) build$/.exec(a.label);
    if (!m) continue;
    const job = jobs.find((j) => j.issue === Number(m[1]));
    if (job?.worktree && a.dir && a.dir !== job.worktree) continue;
    out.set(Number(m[1]), { id: a.id, status: a.needs_you ? 'needs you' : a.status });
  }
  return out;
}

/** pal's word for an agent waiting on a prompt or question, shown as "needs you". */
export function palStatus(status: string): string {
  return /block|need|wait|prompt/i.test(status) ? 'needs you' : status;
}

/** A running agent's mark: a spinner frame per tick, or a dot where nothing animates (print, tests). */
export function spin(tick?: number): string {
  return tick === undefined ? '●' : '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[tick % 10]!;
}

/** How often a live view advances the spinner while an agent runs. */
export const SPIN_MS = 100;

/** Whether a project has an agent at work (not one waiting on a person): what the spinner turns for. */
export function busy(s: Snapshot, live: Live): boolean {
  return runningAgents(s.entries, live).some((a) => !(a.status && palStatus(a.status) === 'needs you'));
}

export function age(fromIso: string | null, now: number): string {
  if (!fromIso) return '';
  const s = Math.max(0, Math.floor((now - Date.parse(fromIso)) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d`;
}

/** The latest journal lines as text, oldest first. */
export function logLines(entries: JournalEntry[], n = 500): string[] {
  return entries.slice(-n).map(describe);
}

function readTail(file: string, lines: number): string[] | null {
  if (!existsSync(file)) return null;
  const all = readFileSync(file, 'utf8').replace(/\n$/, '').split('\n');
  return lines > 0 ? all.slice(-lines) : all;
}

export function gateLogFile(root: string, issue: number): string {
  return join(root, '.werk', 'state', String(issue), 'gate.log');
}

/** The detail of one job, as lines: state, spec, last gate log tail, findings, sessions. */
export function detailLines(s: Snapshot, row: JobRow, live: Live): string[] {
  const j = row.job;
  const out: string[] = [];
  out.push(`#${j.issue} ${row.title}`);
  out.push(`stage ${j.stage}${row.since ? ` for ${age(row.since, s.now)}` : ''} · gate ${row.gate} · review ${row.review}`);
  const why = waitingFor(j, s.config);
  if (why) out.push(`waiting for ${why}`);
  if (j.pr) out.push(`PR ${j.pr.url}${row.checks ? ` · checks ${row.checks.state}: ${row.checks.detail}` : ''}`);
  if (j.branch) out.push(`branch ${j.branch}`);
  if (j.worktree) out.push(`worktree ${j.worktree}`);
  if (j.space) out.push(`space ${j.space}`);
  const pal = live.pal.get(j.issue);
  if (pal) out.push(`pal builder ${pal.id} (${palStatus(pal.status)})`);
  const sessions = Object.entries(j.sessions);
  if (sessions.length) out.push(`sessions ${sessions.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  if (j.review.pending?.length) out.push(`reviewers this round: ${j.review.pending.join(', ')}`);

  const spec = readTail(join(s.root, '.werk', 'state', String(j.issue), 'spec.md'), 0);
  if (spec) out.push('', '── spec ──', ...spec);
  if (j.feedback?.kind === 'review') {
    out.push('', '── findings ──');
    for (const f of j.feedback.findings) out.push(`[${f.severity}] ${f.file}:${f.line} (${f.reviewer}): ${f.summary}`);
  }
  const gate = readTail(gateLogFile(s.root, j.issue), 20);
  if (gate) out.push('', `── gate log, last ${gate.length} lines (l: full log) ──`, ...gate);
  return out;
}

export function fullGateLog(root: string, issue: number): string[] {
  return readTail(gateLogFile(root, issue), 0) ?? ['(no gate log yet)'];
}

/** A tab's label: the project, its jobs in progress, and a mark when a person or a builder waits. */
export function tabLabel(model: { snap: Snapshot; live: Live }): string {
  const rows = jobRows(model.snap, model.live, false);
  const needs = runningAgents(model.snap.entries, model.live).some((a) => a.status && palStatus(a.status) === 'needs you');
  const person = rows.some((r) => r.actor === 'person');
  return `${model.snap.project} ${rows.length}${needs ? ' · needs you' : person ? ' · waiting on you' : ''}`;
}
