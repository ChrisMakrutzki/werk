// What the views show, computed from werk's state, journal and config. Pure and read-only: no tui here,
// nothing written, so tests build it from fixtures and the CLI stays independent of the terminal UI.

import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Config } from '../config.js';
import { type WaitingOn, waitingFor, waitingOn } from '../engine.js';
import { readFileNoFollow } from '../exec.js';
import type { JournalEntry } from '../journal.js';
import { describe } from '../journal.js';
import { stats, type Stats } from '../stats.js';
import { formatTokens } from '../usage.js';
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
      case 'abandoned':
        running.delete(key(e.issue, e.stage, e.reviewer));
        break;
      case 'gate':
        running.delete(key(e.issue, 'gate'));
        break;
      case 'check':
        running.delete(key(e.issue, 'review', e.reviewer));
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

/** The issue a pal agent label names as its build ("<space> / werk #N build"), else null. */
export function builderIssue(label: string): number | null {
  const m = /(?:^|\/ )werk #(\d+) build$/.exec(label);
  return m ? Number(m[1]) : null;
}

/** werk's builders among pal's agents, by issue: labelled "werk #N build" (pal puts "<space> / " before it), in the job's worktree. */
export function palBuilders(agents: PalAgent[], jobs: Job[]): Map<number, { id: string; status: string }> {
  const out = new Map<number, { id: string; status: string }>();
  for (const a of agents) {
    const issue = builderIssue(a.label);
    if (issue === null) continue;
    const job = jobs.find((j) => j.issue === issue);
    if (job?.worktree && a.dir && a.dir !== job.worktree) continue;
    out.set(issue, { id: a.id, status: a.needs_you ? 'needs you' : a.status });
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

/** The views take clicks and the wheel; pointer moves would only redraw. Shift (Option in iTerm2) still selects text. */
export const MOUSE = { motion: false } as const;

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
  // A link, FIFO or other non-regular file (a container can write these) shows its error, never the target's content.
  let text: string;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return null;
    text = readFileNoFollow(file);
  } catch (e) {
    return [(e as Error).message];
  }
  const all = text.replace(/\n$/, '').split('\n');
  return lines > 0 ? all.slice(-lines) : all;
}

export function gateLogFile(root: string, issue: number): string {
  return join(root, '.werk', 'state', String(issue), 'gate.log');
}

/** A part of a job's detail: plain lines, or Markdown (the spec), under an optional title. */
export interface DetailSection {
  title?: string;
  lines?: string[];
  markdown?: string;
}

/** The detail of one job: state, spec, findings, last gate log tail, sessions. */
export function detailSections(s: Snapshot, row: JobRow, live: Live): DetailSection[] {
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
  const used = tokensByStage(s.entries, j.issue);
  if (used.size) {
    const total = [...used.values()].reduce((a, b) => a + b, 0);
    out.push(`tokens ${formatTokens(total)}${used.size > 1 ? ` (${[...used].map(([st, n]) => `${st} ${formatTokens(n)}`).join(', ')})` : ''}`);
  }
  const sections: DetailSection[] = [{ lines: out }];

  const spec = readTail(join(s.root, '.werk', 'state', String(j.issue), 'spec.md'), 0);
  if (spec) sections.push({ title: 'spec', markdown: spec.join('\n') });
  if (j.feedback?.kind === 'review') {
    sections.push({ title: 'findings', lines: j.feedback.findings.map((f) => `[${f.severity}] ${f.file}:${f.line} (${f.reviewer}): ${f.summary}`) });
  }
  const gate = readTail(gateLogFile(s.root, j.issue), 20);
  if (gate) sections.push({ title: `gate log, last ${gate.length} lines (l: full log)`, lines: gate });
  return sections;
}

/** The tokens a job's agent runs reported, per stage, in the order they first came. */
function tokensByStage(entries: JournalEntry[], issue: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) if (e.issue === issue && e.kind === 'report' && e.usage) out.set(e.stage, (out.get(e.stage) ?? 0) + e.usage.tokens);
  return out;
}

const STATS = new WeakMap<JournalEntry[], Stats>();

/** The journal's stats, once per journal read. */
export function journalStats(entries: JournalEntry[]): Stats {
  let st = STATS.get(entries);
  if (!st) STATS.set(entries, (st = stats(entries)));
  return st;
}

/** The mean time of a finished stay in a stage: what an agent's run is measured against. */
export function usualTime(entries: JournalEntry[], stage: Stage): number | null {
  return journalStats(entries).stages.find((x) => x.stage === stage)?.mean_ms ?? null;
}

/** Transitions in each of `n` spans of `ms`, oldest first, the last ending at `now`. */
export function activity(entries: JournalEntry[], now: number, n: number, ms: number): number[] {
  const out = new Array<number>(n).fill(0);
  for (const e of entries) {
    if (e.kind !== 'transition') continue;
    const back = Math.floor((now - Date.parse(e.at)) / ms);
    if (back >= 0 && back < n) out[n - 1 - back]!++;
  }
  return out;
}

/** Jobs that reached done on each of the last `days` local days, oldest first. */
export function mergesPerDay(entries: JournalEntry[], now: number, days: number): number[] {
  const byDay = new Map(journalStats(entries).merges.map((m) => [m.day, m.by_person + m.by_werk]));
  const out: number[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now - i * 86_400_000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    out.push(byDay.get(key) ?? 0);
  }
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

// ── tiles ──────────────────────────────────────────────────────────────────

export type Tone = 'blue' | 'green' | 'gold' | 'cyan' | 'white';

/** One number for the tiles: big digits, a small unit after them, its change, and its recent history. */
export interface Kpi {
  title: string;
  unit: string;
  big: string;
  small: string;
  /** Against the period before; `good` says which way is better, null when neither is. */
  delta: { text: string; good: boolean | null } | null;
  series: number[];
  tone: Tone;
}

const DAY = 86_400_000;

function localDayStart(now: number, back: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - back);
  return d.getTime();
}

/** Jobs claimed and not yet ended at time `t`, from the journal's transitions. */
function activeAt(entries: JournalEntry[], t: number): number {
  const last = new Map<number, Stage>();
  for (const e of entries) {
    if (Date.parse(e.at) > t) break;
    if (e.kind === 'transition') last.set(e.issue, e.to);
    if (e.kind === 'dropped') last.delete(e.issue);
  }
  return [...last.values()].filter((st) => STAGE_KIND[st] !== 'end').length;
}

/** Finished jobs: when each reached done, and how long it took from its claim. */
function leadTimes(entries: JournalEntry[]): { at: number; ms: number }[] {
  const claimed = new Map<number, number>();
  const out: { at: number; ms: number }[] = [];
  for (const e of entries) {
    if (e.kind === 'claimed') claimed.set(e.issue, Date.parse(e.at));
    if (e.kind === 'transition' && e.to === 'done' && claimed.has(e.issue)) out.push({ at: Date.parse(e.at), ms: Date.parse(e.at) - claimed.get(e.issue)! });
  }
  return out;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function countDelta(now: number, before: number | null, upIsGood: boolean | null): Kpi['delta'] {
  if (before === null) return null;
  const d = now - before;
  return { text: d === 0 ? '= 0' : `${d > 0 ? '▲' : '▼'} ${Math.abs(d)}`, good: d === 0 || upIsGood === null ? null : d > 0 === upIsGood };
}

function percentDelta(now: number | null, before: number | null, upIsGood: boolean): Kpi['delta'] {
  if (now === null || !before) return null;
  const pct = Math.round(((now - before) / before) * 100);
  return { text: pct === 0 ? '= 0%' : `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%`, good: pct === 0 ? null : pct > 0 === upIsGood };
}

/** A duration as a big number and its unit: 55 m, 2.5 h, 1.5 d. */
function coarse(ms: number): [string, string] {
  const m = ms / 60e3;
  if (m < 60) return [String(Math.round(m)), 'm'];
  if (m < 48 * 60) return [String(+(m / 60).toFixed(1)), 'h'];
  return [String(+(m / 1440).toFixed(1)), 'd'];
}

/** The tiles' numbers, most telling first. */
export function kpis(s: Snapshot): Kpi[] {
  const { entries, now } = s;
  const inProgress = s.jobs.filter((j) => STAGE_KIND[j.stage] !== 'end').length;
  const hourly = Array.from({ length: 24 }, (_, i) => activeAt(entries, now - (23 - i) * 3_600_000));
  const merges = mergesPerDay(entries, now, 14);

  const lead = leadTimes(entries);
  const lastWeek = mean(lead.filter((x) => x.at > now - 7 * DAY).map((x) => x.ms));
  const weekBefore = mean(lead.filter((x) => x.at <= now - 7 * DAY && x.at > now - 14 * DAY).map((x) => x.ms));
  const [leadBig, leadUnit] = lastWeek === null ? ['–', ''] : coarse(lastWeek);

  const perDay = (days: number, value: (from: number, to: number) => number) =>
    Array.from({ length: days }, (_, i) => value(localDayStart(now, days - 1 - i), localDayStart(now, days - 2 - i)));
  const tokensIn = (from: number, to: number) =>
    entries.reduce((n, e) => (e.kind === 'report' && e.usage && Date.parse(e.at) >= from && Date.parse(e.at) < to ? n + e.usage.tokens : n), 0);
  const tokenDays = perDay(14, tokensIn);
  const today = tokenDays.at(-1)!;
  const [tokBig, tokUnit] = (() => {
    const f = formatTokens(today);
    const m = /^([\d.]+)([kM]?)$/.exec(f);
    return m ? [m[1]!, m[2]!] : [f, ''];
  })();

  const gates = (from: number, to: number) => entries.filter((e) => e.kind === 'gate' && Date.parse(e.at) >= from && Date.parse(e.at) < to) as Extract<JournalEntry, { kind: 'gate' }>[];
  const rate = (gs: { pass: boolean }[]) => (gs.length ? Math.round((gs.filter((g) => g.pass).length / gs.length) * 100) : null);
  const rateNow = rate(gates(now - 7 * DAY, now + 1));
  const rateBefore = rate(gates(now - 14 * DAY, now - 7 * DAY));

  return [
    { title: 'In progress', unit: 'jobs', big: String(inProgress), small: '', delta: countDelta(inProgress, hourly[0]!, null), series: hourly, tone: 'blue' },
    { title: 'Merged', unit: 'today', big: String(merges.at(-1)), small: '', delta: countDelta(merges.at(-1)!, merges.at(-2)!, true), series: merges, tone: 'green' },
    { title: 'Lead time', unit: '7 days', big: leadBig, small: leadUnit, delta: percentDelta(lastWeek, weekBefore, false), series: lead.slice(-14).map((x) => x.ms), tone: 'gold' },
    { title: 'Tokens', unit: 'today', big: tokBig, small: tokUnit, delta: percentDelta(today, tokenDays.at(-2)!, false), series: tokenDays, tone: 'white' },
    {
      title: 'Gate pass',
      unit: '7 days',
      big: rateNow === null ? '–' : String(rateNow),
      small: rateNow === null ? '' : '%',
      delta: rateNow === null || rateBefore === null ? null : countDelta(rateNow, rateBefore, true),
      series: perDay(14, (from, to) => rate(gates(from, to)) ?? 0),
      tone: 'cyan',
    },
  ];
}
