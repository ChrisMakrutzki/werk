// werk dashboard: jobs, board, running agents and the journal, live. Read-only: its keys move focus, show
// detail, open a PR in the browser or jump to a pal space; none changes a job.

import { spawn } from 'node:child_process';
import {
  center,
  createChart,
  createKeymap,
  createMarkdown,
  Dialog,
  drawBox,
  drawLines,
  drawMeter,
  drawSparkline,
  findMatch,
  type Frame,
  Input,
  inset,
  type Key,
  type Line,
  type Rect,
  runApp,
  ScrollArea,
  split,
  type Styles,
  type StyleInput,
  Table,
  type TableRow,
  text,
} from 'tui';
import type { Config } from '../config.js';
import { gitEnv } from '../git.js';
import { duration } from '../stats.js';
import { drawTiles, TILE_ROWS } from './tiles.js';
import { formatTokens } from '../usage.js';
import { startLive } from './live.js';
import { drawTabBar, type MultiUi, tabKey } from './tabs.js';
import {
  type Actor,
  age,
  activity,
  boardCounts,
  type DetailSection,
  detailSections,
  fullGateLog,
  journalStats,
  kpis,
  type JobRow,
  jobRows,
  type Live,
  logLines,
  mergesPerDay,
  MOUSE,
  palStatus,
  type RunningAgent,
  runningAgents,
  type Snapshot,
  busy,
  SPIN_MS,
  spin,
  tabLabel,
  usualTime,
} from './model.js';
import { ACTOR_STYLE, ANSI, NEON, STAGE_ACTOR, STATUS_STYLE, stageStyle } from './theme.js';
import type { Stage } from '../types.js';

export interface DashModel {
  snap: Snapshot;
  live: Live;
}

/** What the keys do outside the view: injected, so tests see them without a browser or pal. */
export interface DashActions {
  quit(): void;
  openUrl(url: string): void;
  goSpace(target: string): void;
}

export interface DashUi {
  finished: boolean;
  /** The pane with the focus. */
  pane: 'jobs' | 'agents' | 'log';
  /** Highlighted issue per table. */
  jobsIssue: number | null;
  agentKey: string | null;
  detail: number | null;
  gateLog: number | null;
  help: boolean;
  stats: boolean;
  message: string;
  /** The filter on jobs and log lines; `filtering` while it is typed. */
  filter: string;
  filtering: boolean;
  /** Each job's stage when last drawn, to flash the rows that moved; null before the first draw. */
  seen: Map<number, Stage> | null;
  /** Rows flashing, by issue: until when, on `clock`. */
  flash: Map<number, number>;
  clock: () => number;
  /** The spinner's tick while agents run, live; undefined draws no spinner. */
  tick?: number;
}

export function newUi(): DashUi {
  return {
    finished: false,
    pane: 'jobs',
    jobsIssue: null,
    agentKey: null,
    detail: null,
    gateLog: null,
    help: false,
    stats: false,
    message: '',
    filter: '',
    filtering: false,
    seen: null,
    flash: new Map(),
    clock: Date.now,
  };
}

/** The terminal height from which the dashboard shows its tiles. */
export const TILES_FROM = 40;

/** How long a row that changed stage stays lit. */
export const FLASH_MS = 1500;

export { ACTOR_STYLE, type MultiUi, tabLabel };

const ACTOR_WORD: Record<Actor, string> = { agent: 'agent', werk: 'werk', person: 'you', none: '' };

type Action = 'pane' | 'detail' | 'pr' | 'space' | 'gatelog' | 'filter' | 'stats' | 'finished' | 'help' | 'quit';

/** Every key the dashboard binds, once: the footer, the help and the key handling all read it. */
const BINDINGS: { keys: string; action: Action; description: string; long: string; footer: 1 | 2 }[] = [
  { keys: 'tab', action: 'pane', description: 'pane', long: 'move between jobs, agents and log (Shift+Tab back)', footer: 1 },
  { keys: 'enter', action: 'detail', description: 'detail', long: 'detail of the job', footer: 1 },
  { keys: 'o', action: 'pr', description: 'PR', long: "open the job's PR in the browser", footer: 1 },
  { keys: 'g', action: 'space', description: 'space', long: "jump to the job's pal space", footer: 2 },
  { keys: 'l', action: 'gatelog', description: 'log', long: "the job's full gate log", footer: 2 },
  { keys: '/', action: 'filter', description: 'filter', long: 'filter jobs and log; Enter keeps it, Esc clears it', footer: 1 },
  { keys: 's', action: 'stats', description: 'stats', long: 'time per stage, activity and merges', footer: 1 },
  { keys: 'f', action: 'finished', description: 'finished', long: 'show or hide finished jobs', footer: 2 },
  { keys: '?', action: 'help', description: 'help', long: 'this help', footer: 1 },
  { keys: 'q', action: 'quit', description: 'quit', long: 'quit', footer: 1 },
];

const KEYMAP = createKeymap(BINDINGS);

const HELP = [
  ...BINDINGS.map((b) => `${b.keys.padEnd(18)}${b.long}`),
  `${'↑ ↓ PgUp PgDn'.padEnd(18)}move in the pane`,
  `${'esc'.padEnd(18)}close a dialog, or clear the filter`,
  `${'click'.padEnd(18)}a row: its detail; a tab: that project`,
  `${'wheel'.padEnd(18)}scroll the pane under the pointer`,
  '',
  'Row colours: who acts next.',
  '  blue: an agent    cyan: werk (gate, slot, CI checks)    magenta: you',
  'A row lights up for a moment when its job changes stage.',
  'The bars after the counts: jobs moving between stages, two hours a bar, over the last 24h.',
  '',
  'The dashboard changes nothing; resume, drop and approvals stay CLI commands.',
];

function agentKey(a: RunningAgent): string {
  return `${a.issue}|${a.stage}|${a.reviewer ?? ''}`;
}

function agentName(a: RunningAgent, config: Config): string {
  if (!a.reviewer) return a.stage;
  return config.reviewers.find((r) => r.name === a.reviewer)?.mode === 'advisory' ? `review ${a.reviewer} (advisory)` : `review ${a.reviewer}`;
}

function statusWord(status: string): string {
  return status === 'needs you' ? '◆ needs you' : status === 'working' ? '● working' : status;
}

function agentWho(a: RunningAgent): string {
  const what = a.model ?? a.command ?? '';
  return a.profile ? `${a.profile} · ${what}` : what;
}

/** The issue the keys act on: the highlighted row of the focused table. */
export function currentIssue(model: DashModel, ui: DashUi): number | null {
  if (ui.detail !== null) return ui.detail;
  if (ui.pane === 'agents') {
    const agents = runningAgents(model.snap.entries, model.live);
    const a = agents.find((x) => agentKey(x) === ui.agentKey) ?? agents[0];
    return a?.issue ?? null;
  }
  const rows = jobRows(model.snap, model.live, ui.finished);
  return (rows.find((r) => r.issue === ui.jobsIssue) ?? rows[0])?.issue ?? null;
}

/**
 * Re-styles the rows a Table drew. The current row of a focused table keeps the table's own look. In a table
 * without the focus it is drawn like the others; returns its screen row, for `markRow`, so it shows where Tab
 * comes back to.
 */
function tintRows(
  frame: Frame,
  body: Rect,
  offset: number,
  values: string[],
  current: string,
  focused: boolean,
  styleOf: (v: string) => StyleInput,
  lit: (v: string) => boolean = () => false,
): number | null {
  const visible = body.rows - 1;
  let mark: number | null = null;
  for (let i = 0; i < visible && offset + i < values.length; i++) {
    const v = values[offset + i]!;
    if (v === current && focused) continue;
    const y = body.y + 1 + i;
    if (v === current) mark = y;
    const id = frame.styles.style(lit(v) ? { ...styleOf(v), inverse: true } : styleOf(v));
    for (let x = body.x; x < body.x + body.columns; x++) frame.cells.styles[y * frame.cells.columns + x] = id;
  }
  return mark;
}

/** A ▸ in a pane's left margin at row `y`: its current row while another pane has the focus. */
function markRow(frame: Frame, rect: Rect, y: number | null): void {
  if (y !== null) text(frame, rect.x + 1, y, '▸', frame.theme.primary);
}

/** Paints `n` cells of a row in a style, over what's drawn there. */
function paint(frame: Frame, x: number, y: number, n: number, style: StyleInput): void {
  const id = frame.styles.style(style);
  for (let i = 0; i < n; i++) frame.cells.styles[y * frame.cells.columns + x + i] = id;
}

/** Restyles what matches in a drawn row of `rect`: each rule's matches, in order, in its style. */
function accent(frame: Frame, rect: Rect, y: number, rules: [RegExp, StyleInput][]): void {
  let row = '';
  for (let x = rect.x; x < rect.x + rect.columns; x++) row += String.fromCodePoint(frame.cells.chars[y * frame.cells.columns + x] || 32);
  for (const [re, style] of rules) for (const m of row.matchAll(re)) paint(frame, rect.x + m.index, y, [...m[0]].length, style);
}

/** Key hints, "key what · key what": keys in the accent, the rest muted. */
function drawKeys(frame: Frame, rect: Rect, hints: [string, string][]): void {
  let x = rect.x + 1;
  hints.forEach(([k, what], i) => {
    if (i) x = text(frame, x, rect.y, ' · ', frame.theme.muted, rect);
    x = text(frame, x, rect.y, k, frame.theme.primary, rect);
    x = text(frame, x, rect.y, ` ${what}`, frame.theme.muted, rect);
  });
}

/** The footer's hints from the keymap: the second rank goes first when the line is short. */
function footerHints(columns: number, more: [string, string][]): [string, string][] {
  const width = (hs: [string, string][]) => hs.reduce((n, [k, w], i) => n + k.length + 1 + w.length + (i ? 3 : 0), 1);
  const all = (rank: number) => [...more, ...BINDINGS.filter((b) => b.footer <= rank).map((b) => [b.keys, b.description] as [string, string])];
  return width(all(2)) <= columns ? all(2) : all(1);
}

/** Restyles each match of `query` in a drawn row of `rect`, as `findMatch` finds them. */
function markMatches(frame: Frame, rect: Rect, y: number, query: string): void {
  if (!query) return;
  let row = '';
  for (let x = rect.x; x < rect.x + rect.columns; x++) row += String.fromCodePoint(frame.cells.chars[y * frame.cells.columns + x] || 32);
  for (let at = findMatch(row, query); at >= 0; at = findMatch(row, query, at + query.length)) paint(frame, rect.x + at, y, query.length, frame.theme.match);
}

function matches(value: string, query: string): boolean {
  return !query || findMatch(value, query) >= 0;
}

/** A counter as pips, ●●○ for 2 of 3; as 2/5 when there are more than fit. */
function pips(text: string): string {
  const [used, limit] = text.split('/').map(Number) as [number, number];
  return limit <= 4 ? '●'.repeat(Math.min(used, limit)) + '○'.repeat(Math.max(0, limit - used)) : text;
}

const ROW_ACCENTS: [RegExp, StyleInput][] = [
  [/○+/g, { fg: 8 }],
  [/✓ pass/g, STATUS_STYLE.ok],
  [/◌ wait/g, STATUS_STYLE.pending],
  [/✗ fail/g, STATUS_STYLE.bad],
];

/**
 * A section without a box: its title in bold (the accent while it has the focus), what it counts in muted
 * text after it, and a blank row below as the gap to the next. Returns the body: under the title, two
 * columns in from the left (the first for `markRow`), one from the right.
 */
function section(frame: Frame, rect: Rect, title: string, detail: string, focused: boolean): Rect {
  const x = text(frame, rect.x + 2, rect.y, title, focused ? frame.theme.primary : { bold: true }, rect);
  if (detail) text(frame, x + 1, rect.y, detail, frame.theme.muted, rect);
  return paneBody(rect);
}

function paneBody(rect: Rect): Rect {
  return { x: rect.x + 2, y: rect.y + 1, columns: Math.max(0, rect.columns - 3), rows: Math.max(0, rect.rows - 2) };
}

function checksWord(r: JobRow): string {
  if (r.actor === 'none') return '';
  return r.checks ? { passing: '✓ pass', pending: '◌ wait', failing: '✗ fail' }[r.checks.state] : r.pr ? '…' : '';
}

const SPARK = 12;

function drawHeader(frame: Frame, rect: Rect, model: DashModel, rows: JobRow[], agents: RunningAgent[]): void {
  let x = text(frame, rect.x, rect.y, ' werk ', { ...frame.theme.primary, inverse: true });
  x = text(frame, x + 1, rect.y, model.snap.project, { bold: true });
  const needsYou = agents.filter((a) => a.status && palStatus(a.status) === 'needs you').length;
  const narrow = rect.columns < 100;
  const counts: [number, string][] = [
    [rows.filter((r) => r.actor !== 'none').length, 'jobs'],
    [agents.length, 'agents'],
    ...(narrow ? [] : [[rows.filter((r) => r.waitingOn === 'checks').length, 'on checks'] as [number, string]]),
    [rows.filter((r) => r.actor === 'person').length, 'on you'],
  ];
  x += 2;
  for (const [n, word] of counts) {
    x = text(frame, x + 1, rect.y, String(n), n ? { bold: true } : frame.theme.muted, rect);
    x = text(frame, x, rect.y, ` ${word} `, frame.theme.muted, rect);
  }
  const needs = ` ${needsYou} needs you `;
  x = text(frame, x + 1, rect.y, needs, needsYou ? { ...ACTOR_STYLE.person, inverse: true } : frame.theme.muted, rect);
  const legend: [Actor, string][] = [['agent', '● agent'], ['werk', '● werk'], ['person', '● you']];
  const width = legend.reduce((n, [, s]) => n + s.length + 2, 0);
  let lx = rect.x + rect.columns - width;
  // Moves in each two hours of the last day, between the counts and the legend when both fit.
  const label = '24h ';
  const sx = lx - label.length - SPARK - 2;
  if (sx > x + 2) {
    text(frame, sx, rect.y, label, frame.theme.muted);
    drawSparkline(frame, { x: sx + label.length, y: rect.y, columns: SPARK, rows: 1 }, activity(model.snap.entries, model.snap.now, SPARK, 2 * 3_600_000), { style: frame.theme.primary });
  }
  if (lx > x + 2) for (const [a, s] of legend) lx = text(frame, lx, rect.y, s, ACTOR_STYLE[a]) + 2;
}


const SHORT_STAGE: Partial<Record<string, string>> = {
  'spec-review': 'approve',
  'ready-to-merge': 'merge',
  'waiting on you': 'you',
  rejected: 'rej',
};

/** The flow, then the side tracks and the ends, each group set off from the last. */
const SIDE: Partial<Record<string, string>> = { 'needs-human': '  ┊  ', done: '  ┊  ', rejected: '   ' };

interface BoardItem {
  stage: Stage;
  name: string;
  count: number;
  sep: string;
}

/** The board's stages in lines that fit `columns`: shortened names first, then more lines. */
function boardLines(model: DashModel, columns: number): BoardItem[][] {
  // needs-info and needs-human are one lane: both wait on a person.
  const counts = boardCounts(model.snap.jobs);
  const info = counts.find((c) => c.stage === 'needs-info')!.count;
  const all = counts
    .filter((c) => c.stage !== 'needs-info')
    .map((c, i) => ({
      stage: c.stage,
      name: c.stage === 'needs-human' ? 'waiting on you' : (c.stage as string),
      count: c.stage === 'needs-human' ? c.count + info : c.count,
      sep: i === 0 ? '' : (SIDE[c.stage] ?? ' › '),
    }));
  const width = (cs: BoardItem[]) => cs.reduce((n, c, i) => n + `${c.name} ${c.count}`.length + (i ? c.sep.length : 0), 0);
  let items = all;
  if (width(items) > columns) items = all.map((c) => ({ ...c, name: SHORT_STAGE[c.name] ?? c.name }));
  const lines: BoardItem[][] = [[]];
  for (const c of items) {
    if (lines.at(-1)!.length && width([...lines.at(-1)!, c]) > columns) lines.push([]);
    lines.at(-1)!.push(c);
  }
  return lines;
}

function drawBoard(frame: Frame, rect: Rect, lines: BoardItem[][]): void {
  const inner = section(frame, rect, 'Board', '', false);
  lines.forEach((line, i) => {
    let x = inner.x;
    line.forEach(({ stage, name, count, sep }, j) => {
      if (j) x = text(frame, x, inner.y + i, sep, frame.theme.muted, inner);
      x = text(frame, x, inner.y + i, `${name} `, count ? {} : frame.theme.muted, inner);
      x = text(frame, x, inner.y + i, String(count), count ? { ...stageStyle(stage), bold: true } : frame.theme.muted, inner);
    });
  });
}

function drawJobs(frame: Frame, rect: Rect, model: DashModel, ui: DashUi, rows: JobRow[], of: number): void {
  const body = paneBody(rect);
  // Narrow: gate and review counters move to the detail.
  const wide = rect.columns >= 100;
  const tableRows: TableRow[] = rows.map((r) => ({
    value: String(r.issue),
    cells: [
      `#${r.issue}`,
      r.title,
      r.stage,
      age(r.since, model.snap.now),
      ...(wide ? [pips(r.gate), pips(r.review)] : []),
      ACTOR_WORD[r.actor] && `${ACTOR_WORD[r.actor]}${r.waitingOn && r.waitingOn !== 'agent' && r.waitingOn !== 'person' ? ` (${r.waitingOn})` : ''}`,
      r.pr ? `#${r.pr.number}` : '',
      checksWord(r),
    ],
  }));
  const byValue = new Map(rows.map((r) => [String(r.issue), r]));
  let focused = false;
  let mark: number | null = null;
  Table.Root(
    frame,
    {
      id: 'jobs',
      label: 'Jobs',
      autoFocus: true,
      columns: [
        { label: '#', width: 5 },
        { label: 'Title' },
        { label: 'Stage', width: 14 },
        { label: 'In stage', width: 8, align: 'right' },
        ...(wide ? [{ label: 'Gate', width: 4 }, { label: 'Rev', width: 4 }] : []),
        { label: 'Next', width: 13 },
        { label: 'PR', width: 6 },
        { label: 'Checks', width: 7 },
      ],
      rows: tableRows,
      value: '',
      onValueChange: (v) => (ui.detail = Number(v)),
      onHighlight: (v) => (ui.jobsIssue = Number(v)),
      onFocus: () => (ui.pane = 'jobs'),
    },
    (root) => {
      Table.Content(root, body);
      focused = root.focusWithin;
      const current = root.api.current();
      const now = ui.clock();
      const lit = (v: string) => (ui.flash.get(Number(v)) ?? 0) > now;
      mark = tintRows(frame, body, root.state.offset, tableRows.map((r) => r.value), current, root.focusWithin, (v) => ACTOR_STYLE[byValue.get(v)!.actor], lit);
      for (let i = 0; i < body.rows - 1 && root.state.offset + i < tableRows.length; i++) {
        const v = tableRows[root.state.offset + i]!.value;
        if ((v !== current || !root.focusWithin) && !lit(v)) accent(frame, body, body.y + 1 + i, ROW_ACCENTS);
        markMatches(frame, body, body.y + 1 + i, ui.filter);
      }
    },
  );
  const none = ui.filter ? `no job matches /${ui.filter}` : ui.finished ? 'no jobs' : 'no jobs in progress (f shows finished ones)';
  if (!rows.length) text(frame, body.x + 1, body.y + 1, none, frame.theme.muted);
  const count = ui.filter ? `${rows.length} of ${of} · /${ui.filter}` : String(rows.length);
  section(frame, rect, ui.finished ? 'Jobs (with finished)' : 'Jobs', count, focused);
  markRow(frame, rect, mark);
}

function drawAgents(frame: Frame, rect: Rect, model: DashModel, ui: DashUi, agents: RunningAgent[]): void {
  const body = paneBody(rect);
  const withStatus = agents.some((a) => a.status);
  // Narrow: the model alone, without its profile, and pal's status as its mark only.
  const wide = rect.columns >= 60;
  const blocked = (a: RunningAgent) => a.status !== undefined && palStatus(a.status) === 'needs you';
  // How long each has run against the stage's usual time, when the journal knows one.
  const usual = agents.map((a) => usualTime(model.snap.entries, a.stage));
  const meters = wide && usual.some((u) => u !== null);
  let focused = false;
  let mark: number | null = null;
  Table.Root(
    frame,
    {
      id: 'agents',
      label: 'Agents',
      columns: [
        { label: '#', width: 4 },
        { label: 'Agent', width: Math.max(15, ...agents.map((a) => agentName(a, model.snap.config).length)) },
        { label: wide ? 'Profile' : 'Model' },
        { label: 'Running', width: 7, align: 'right' },
        // Only pal says how an agent is doing.
        ...(withStatus ? [wide ? { label: 'Status', width: 11 } : { label: '', width: 1 }] : []),
        ...(meters ? [{ label: USUAL, width: USUAL.length }] : []),
      ],
      rows: agents.map((a) => ({
        value: agentKey(a),
        cells: [
          `#${a.issue}`,
          agentName(a, model.snap.config),
          wide ? agentWho(a) : (a.model ?? a.command ?? ''),
          ui.tick === undefined || blocked(a) ? age(a.started, model.snap.now) : `${spin(ui.tick)} ${age(a.started, model.snap.now)}`,
          ...(withStatus ? [a.status ? (wide ? statusWord(palStatus(a.status)) : statusWord(palStatus(a.status)).slice(0, 1)) : ''] : []),
          ...(meters ? [''] : []),
        ],
      })),
      value: '',
      onValueChange: (v) => (ui.detail = Number(v.split('|')[0])),
      onHighlight: (v) => (ui.agentKey = v),
      onFocus: () => (ui.pane = 'agents'),
    },
    (root) => {
      Table.Content(root, body);
      focused = root.focusWithin;
      const needs = new Set(agents.filter((a) => a.status && palStatus(a.status) === 'needs you').map(agentKey));
      mark = tintRows(frame, body, root.state.offset, agents.map(agentKey), root.api.current(), root.focusWithin, (v) => (needs.has(v) ? ACTOR_STYLE.person : ACTOR_STYLE.agent));
      if (meters) drawRunMeters(frame, body, root.state.offset, agents, usual, model.snap.now);
    },
  );
  if (!agents.length) text(frame, body.x + 1, body.y + 1, 'no agent running', frame.theme.muted);
  section(frame, rect, 'Agents', String(agents.length), focused);
  markRow(frame, rect, mark);
}

const USUAL = 'vs usual';

/**
 * A bar per agent in the last column: its run so far against the stage's usual (mean) time, full at twice
 * that. Blue while within the usual time, gold past it, red past twice it.
 */
function drawRunMeters(frame: Frame, body: Rect, offset: number, agents: RunningAgent[], usual: (number | null)[], now: number): void {
  const x = body.x + body.columns - USUAL.length;
  for (let i = 0; i < body.rows - 1 && offset + i < agents.length; i++) {
    const u = usual[offset + i];
    if (!u) continue;
    const ratio = (now - Date.parse(agents[offset + i]!.started)) / u;
    const style = ratio < 1 ? { fg: ANSI.accent } : ratio < 2 ? STATUS_STYLE.pending : STATUS_STYLE.bad;
    drawMeter(frame, { x, y: body.y + 1 + i, columns: USUAL.length, rows: 1 }, Math.min(1, ratio / 2), { style, track: frame.theme.muted });
  }
}

const LOG_ACCENTS: [RegExp, StyleInput][] = [
  [/^\d\d:\d\d:\d\d/g, { fg: 8 }],
  [/#\d+/g, { fg: 12, bold: true }],
  [/→ done\b|\bpass(ed)?\b|auto-merge/g, STATUS_STYLE.ok],
  [/\bfail(ed|ing)?\b|\binvalid\b|→ rejected/g, STATUS_STYLE.bad],
  [/→ (needs-\w+|spec-review|ready-to-merge)/g, ACTOR_STYLE.person],
];

/** A log line wrapped to `width` at spaces, its continuation lines indented under the text after the issue. */
export function wrapLogLine(line: string, width: number): string[] {
  if (width < 20 || [...line].length <= width) return [line];
  const indent = ' '.repeat(/^\S+\s+#\d+\s+/.exec(line)?.[0].length ?? 2);
  const out: string[] = [];
  let rest = line;
  while ([...rest].length > width) {
    const chars = [...rest];
    const room = chars.slice(0, width + 1).join('');
    let cut = room.lastIndexOf(' ');
    if (cut <= indent.length) cut = width;
    out.push(chars.slice(0, cut).join('').trimEnd());
    rest = indent + chars.slice(cut).join('').trimStart();
  }
  out.push(rest);
  return out;
}

function drawLog(frame: Frame, rect: Rect, model: DashModel, ui: DashUi): void {
  const body = paneBody(rect);
  let focused = false;
  // One column for the scrollbar.
  const all = logLines(model.snap.entries);
  const shown = all.filter((l) => matches(l.slice(11), ui.filter));
  const lines = shown.flatMap((l) => wrapLogLine(l.slice(11), body.columns - 1));
  ScrollArea.Root(frame, { id: 'log', label: 'Log', lines, stickToEnd: true, onFocus: () => (ui.pane = 'log') }, (area) => {
    ScrollArea.Viewport(area, body);
    focused = area.focusWithin;
  });
  for (let y = body.y; y < body.y + body.rows; y++) {
    accent(frame, body, y, LOG_ACCENTS);
    markMatches(frame, body, y, ui.filter);
  }
  section(frame, rect, 'Log', ui.filter ? `${shown.length} of ${all.length}` : '', focused);
}

const MARKDOWN = new WeakMap<Styles, ReturnType<typeof createMarkdown>>();

/** Plain text as one styled line. */
function plain(frame: Frame, line: string, style: StyleInput = {}): Line {
  return [{ text: line, style: frame.styles.style(style) }];
}

/** A job's detail laid out `columns` wide: titled sections, the spec as Markdown. */
function detailView(frame: Frame, sections: DetailSection[], columns: number): Line[] {
  let md = MARKDOWN.get(frame.styles);
  if (!md) MARKDOWN.set(frame.styles, (md = createMarkdown(frame.styles, frame.theme)));
  const out: Line[] = [];
  for (const sec of sections) {
    if (sec.title) out.push([], plain(frame, `── ${sec.title} ──`, frame.theme.muted));
    for (const l of sec.lines ?? []) out.push(plain(frame, l));
    if (sec.markdown) out.push(...md.lines(sec.markdown, columns));
  }
  return out;
}

/** A job's detail in a dialog, while `issue` is set and `open`: also what the factory view shows on a click. */
export function drawJobDetail(frame: Frame, model: DashModel, issue: number | null, onClose: () => void, keys?: (key: Key) => boolean, open = true): void {
  const row = issue === null ? undefined : jobRows(model.snap, model.live, true).find((r) => r.issue === issue);
  drawScrollDialog(
    frame,
    'detail',
    row ? `#${row.issue}` : '',
    row !== undefined && open,
    row ? (columns) => detailView(frame, detailSections(model.snap, row, model.live), columns) : [],
    onClose,
    keys,
  );
}

/** A dialog with scrolling lines: plain text, or styled lines laid out to the dialog's width. */
export function drawScrollDialog(
  frame: Frame,
  id: string,
  title: string,
  open: boolean,
  content: string[] | ((columns: number) => Line[]),
  onClose: () => void,
  keys?: (key: Key) => boolean,
  fit = false,
): void {
  const strings = typeof content === 'function' ? null : content;
  const columns = fit && strings ? Math.min(frame.rect.columns - 4, Math.max(...strings.map((l) => l.length)) + 4) : frame.rect.columns - 6;
  const rows = fit && strings ? Math.min(frame.rect.rows - 2, strings.length + 2) : frame.rect.rows - 4;
  Dialog.Root(
    frame,
    { id, title: ` ${title} `, open, keys, onOpenChange: (o) => !o && onClose() },
    (root) =>
      Dialog.Content(root, center(frame.rect, Math.max(20, columns), Math.max(6, rows)), (dialog) => {
        const rect = inset(dialog.rect, [0, 1]);
        // One column for the scrollbar.
        const lines = strings ? strings.map((l) => plain(frame, l)) : (content as (c: number) => Line[])(rect.columns - 1);
        ScrollArea.Root(frame, { id: `${id}-scroll`, label: title, total: lines.length, autoFocus: true }, (area) =>
          ScrollArea.Viewport(area, rect, (view) => drawLines(frame, view.rect, lines, view.api.offset())),
        );
      }),
  );
}

const CHART = createChart();

/** The stages the stats know anything about, time or tokens, in the board's order. */
function statStages(model: DashModel): Stage[] {
  const st = journalStats(model.snap.entries);
  const known = new Set<Stage>([...st.stages.map((x) => x.stage), ...st.tokens.stages.map((t) => t.key as Stage)]);
  return (Object.keys(STAGE_ACTOR) as Stage[]).filter((x) => known.has(x));
}

/**
 * `s`: the journal's numbers as pictures. Time and tokens per stage as bars, activity as a chart, merges per
 * day, tokens per model.
 */
function drawStats(frame: Frame, model: DashModel, open: boolean, onClose: () => void): void {
  const columns = Math.min(frame.rect.columns - 4, 110);
  const stages = Math.max(1, statStages(model).length);
  // Stages, the chart's eight rows, merges, models and jobs, the headings and gaps between them, and the border.
  const rows = Math.min(frame.rect.rows - 2, TILE_ROWS + 1 + stages + 8 + 2 + 5 + 2);
  Dialog.Root(frame, { id: 'stats', title: ' stats ', open, onOpenChange: (o) => !o && onClose() }, (root) =>
    Dialog.Content(root, center(frame.rect, columns, rows), (dialog) => {
      const r = inset(dialog.rect, [0, 1]);
      const st = journalStats(model.snap.entries);
      const heading = { ...frame.theme.heading };
      drawTiles(frame, { x: r.x, y: r.y, columns: r.columns, rows: TILE_ROWS }, kpis(model.snap));
      let y = r.y + TILE_ROWS + 1;
      // Two bars a stage: its mean time, and its tokens per run.
      const bar = Math.max(8, Math.floor((r.columns - 18 - 18 - 14) / 2));
      const tx = r.x + 18 + bar + 18;
      text(frame, r.x, y, 'Time per stage', heading, r);
      text(frame, r.x + 18, y, 'mean of finished stays', frame.theme.muted, r);
      text(frame, tx, y++, `Tokens per run${st.tokens.stages.length ? '' : '  none reported yet'}`, heading, r);
      const slowest = Math.max(1, ...st.stages.map((x) => x.mean_ms));
      const perRun = (t: { tokens: number; runs: number }) => t.tokens / t.runs;
      const most = Math.max(1, ...st.tokens.stages.map(perRun));
      for (const stage of statStages(model)) {
        if (y >= r.y + r.rows) break;
        const time = st.stages.find((x) => x.stage === stage);
        const tok = st.tokens.stages.find((t) => t.key === stage);
        const meter = { style: stageStyle(stage), track: frame.theme.muted };
        text(frame, r.x + 2, y, stage, stageStyle(stage), r);
        if (time) {
          drawMeter(frame, { x: r.x + 18, y, columns: bar, rows: 1 }, time.mean_ms / slowest, meter);
          text(frame, r.x + 19 + bar, y, `${duration(time.mean_ms).padStart(6)} · ${time.stays}`, frame.theme.muted, r);
        }
        if (tok) {
          drawMeter(frame, { x: tx, y, columns: bar, rows: 1 }, perRun(tok) / most, meter);
          text(frame, tx + bar + 1, y, `${formatTokens(Math.round(perRun(tok))).padStart(5)} · ${tok.runs}`, frame.theme.muted, r);
        }
        y++;
      }
      if (!statStages(model).length) text(frame, r.x + 2, y++, 'no finished stays yet', frame.theme.muted, r);
      y++;
      const days = 7;
      text(frame, r.x, y++, 'Activity', heading, r);
      text(frame, r.x + 8, y - 1, `  transitions per 4 hours, last ${days} days`, frame.theme.muted, r);
      const chartRows = Math.min(8, r.y + r.rows - y - 4);
      if (chartRows >= 3) {
        CHART.draw(frame, { x: r.x + 2, y, columns: r.columns - 2, rows: chartRows }, {
          series: [{ values: activity(model.snap.entries, model.snap.now, days * 6, 4 * 3_600_000), style: frame.theme.primary }],
          min: 0,
          format: (v) => String(Math.round(v)),
        });
        y += chartRows + 1;
      }
      const merges = mergesPerDay(model.snap.entries, model.snap.now, 14);
      const byWerk = st.merges.reduce((n, m) => n + m.by_werk, 0);
      const done = st.jobs.filter((j) => j.lead_ms !== null);
      if (y < r.y + r.rows) {
        const mx = text(frame, r.x, y, 'Merges', heading, r);
        const sx = text(frame, mx + 2, y, '14 days ', frame.theme.muted, r);
        drawSparkline(frame, { x: sx, y, columns: merges.length, rows: 1 }, merges, { style: STATUS_STYLE.ok });
        text(frame, sx + merges.length + 2, y++, `${merges.reduce((a, b) => a + b, 0)} merged, ${byWerk} by werk`, frame.theme.muted, r);
      }
      if (y < r.y + r.rows && st.tokens.models.length) {
        const total = st.tokens.models.reduce((n, t) => n + t.tokens, 0);
        const cost = st.tokens.models.reduce((n, t) => (t.cost_usd === null ? n : (n ?? 0) + t.cost_usd), null as number | null);
        let x = text(frame, r.x, y, 'Tokens', heading, r);
        x = text(frame, x + 2, y, `${formatTokens(total)}${cost === null ? '' : ` ($${cost.toFixed(2)} where known)`}`, { bold: true }, r);
        for (const t of st.tokens.models) x = text(frame, x, y, ` · ${t.key} ${formatTokens(t.tokens)}`, frame.theme.muted, r);
        y++;
      }
      if (y < r.y + r.rows) {
        const gate = st.jobs.reduce((n, j) => n + j.gate_runs, 0);
        const failed = st.jobs.reduce((n, j) => n + j.gate_failures, 0);
        const rounds = st.jobs.reduce((n, j) => n + j.review_rounds, 0);
        const lead = done.length ? duration(Math.round(done.reduce((n, j) => n + j.lead_ms!, 0) / done.length)) : '–';
        const x = text(frame, r.x, y, 'Jobs', heading, r);
        text(frame, x + 2, y, `${done.length} done, claim to done ${lead} on average · ${gate} gate runs, ${failed} failed · ${rounds} review rounds`, frame.theme.muted, r);
      }
    }),
  );
}

/** Draws one project's dashboard in `area` (the whole screen by default); dialogs cover the screen. */
export function drawDashboard(frame: Frame, model: DashModel, ui: DashUi, actions: DashActions, area: Rect = frame.rect, moreKeys: [string, string][] = []): void {
  noteMoves(model, ui);
  const all = jobRows(model.snap, model.live, ui.finished);
  const rows = all.filter((r) => matches(`#${r.issue} ${r.title} ${r.stage}`, ui.filter));
  const agents = runningAgents(model.snap.entries, model.live);
  // The tiles only where they leave the tables room.
  const tiles = area.rows >= TILES_FROM ? TILE_ROWS + 2 : 0;
  const bottom = Math.min(12, Math.max(5, Math.floor((area.rows - 5 - tiles) / 2)));
  const board = boardLines(model, area.columns - 6);
  const [header, tileRect, boardRect, jobs, lower, footer] = split(area, 'rows', [1, tiles, 2 + board.length, -1, bottom, 1]);
  drawHeader(frame, header!, model, rows, agents);
  // A blank row above and below the strip.
  if (tiles) drawTiles(frame, { ...inset(tileRect!, [0, 2]), y: tileRect!.y + 1, rows: TILE_ROWS }, kpis(model.snap));
  drawBoard(frame, boardRect!, board);
  drawJobs(frame, jobs!, model, ui, rows, all.length);
  const [left, right] = split(lower!, 'columns', [{ percent: 55 }, -1]);
  drawAgents(frame, left!, model, ui, agents);
  drawLog(frame, right!, model, ui);
  if (ui.filtering) drawFilter(frame, footer!, ui);
  else if (ui.message) text(frame, footer!.x + 1, footer!.y, ui.message, frame.theme.warning, footer);
  else drawKeys(frame, footer!, ui.filter ? [['esc', `clear /${ui.filter}`], ...footerHints(footer!.columns - 20, moreKeys)] : footerHints(footer!.columns, moreKeys));

  drawJobDetail(frame, model, ui.detail, () => (ui.detail = null), (key) => commandKey(action(key), model, ui, actions), ui.gateLog === null);
  drawScrollDialog(frame, 'gatelog', ui.gateLog === null ? '' : `#${ui.gateLog} gate log`, ui.gateLog !== null, ui.gateLog === null ? [] : fullGateLog(model.snap.root, ui.gateLog), () => (ui.gateLog = null));
  drawScrollDialog(frame, 'help', 'keys', ui.help, HELP, () => (ui.help = false), undefined, true);
  drawStats(frame, model, ui.stats, () => (ui.stats = false));
}

/** Lights the rows of jobs that changed stage (or arrived) since the last draw. */
function noteMoves(model: DashModel, ui: DashUi): void {
  const now = ui.clock();
  for (const [issue, until] of ui.flash) if (until <= now) ui.flash.delete(issue);
  const first = ui.seen === null;
  ui.seen ??= new Map();
  for (const j of model.snap.jobs) {
    if (!first && ui.seen.get(j.issue) !== j.stage) ui.flash.set(j.issue, now + FLASH_MS);
    ui.seen.set(j.issue, j.stage);
  }
}

/** The filter being typed, in the footer. */
function drawFilter(frame: Frame, rect: Rect, ui: DashUi): void {
  const x = text(frame, rect.x + 1, rect.y, '/', frame.theme.primary);
  const hint = 'enter keep · esc clear';
  Input.Root(
    frame,
    {
      id: 'filter',
      label: 'Filter',
      value: ui.filter,
      placeholder: 'jobs and log lines',
      onValueChange: (v) => (ui.filter = v),
      onSubmit: () => (ui.filtering = false),
    },
    (root) => Input.Field(root, { x, y: rect.y, columns: Math.max(10, rect.columns - x - hint.length - 2), rows: 1 }),
  );
  // Typing goes to the filter for as long as it is open.
  if (!frame.focused.startsWith('filter/')) frame.focus('filter');
  text(frame, rect.x + rect.columns - hint.length - 1, rect.y, hint, frame.theme.muted);
}

/** o, g and l, on the current job: also inside the detail dialog. */
function commandKey(action: Action | null, model: DashModel, ui: DashUi, actions: DashActions): boolean {
  const issue = currentIssue(model, ui);
  const job = issue === null ? undefined : model.snap.jobs.find((j) => j.issue === issue);
  switch (action) {
    case 'pr':
      if (job?.pr) actions.openUrl(job.pr.url);
      else ui.message = issue === null ? 'no job selected' : `#${issue} has no PR yet`;
      return true;
    case 'space': {
      const target = (issue !== null && model.live.pal.get(issue)?.id) || job?.space;
      if (target) actions.goSpace(target);
      else ui.message = issue === null ? 'no job selected' : `#${issue} has no pal space`;
      return true;
    }
    case 'gatelog':
      if (issue !== null) ui.gateLog = issue;
      return true;
  }
  return false;
}

function action(key: Key): Action | null {
  return KEYMAP.handle(key) as Action | null;
}

export function dashboardKeys(key: Key, model: DashModel, ui: DashUi, actions: DashActions): boolean {
  ui.message = '';
  if (key.name === 'escape' && (ui.filtering || ui.filter)) {
    ui.filter = '';
    ui.filtering = false;
    return true;
  }
  if (ui.filtering) return false;
  const a = action(key);
  switch (a) {
    case 'quit':
      actions.quit();
      return true;
    case 'finished':
      ui.finished = !ui.finished;
      return true;
    case 'help':
      ui.help = true;
      return true;
    case 'stats':
      ui.stats = true;
      return true;
    case 'filter':
      ui.filtering = true;
      return true;
  }
  return commandKey(a, model, ui, actions);
}

// ── live ───────────────────────────────────────────────────────────────────

function opener(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { detached: true, stdio: 'ignore' }).unref();
}

// ── several projects ───────────────────────────────────────────────────────

export interface ProjectTab {
  model: DashModel;
  ui: DashUi;
  actions: DashActions;
}

export function drawProjects(frame: Frame, tabs: ProjectTab[], multi: MultiUi): void {
  const area = drawTabBar(frame, tabs.map((t) => t.model), multi);
  const t = tabs[multi.current]!;
  drawDashboard(frame, t.model, t.ui, t.actions, area, tabs.length > 1 ? [['[ ]', 'project']] : []);
}

export function projectsKeys(key: Key, tabs: ProjectTab[], multi: MultiUi): boolean {
  if (tabKey(key, tabs.length, multi)) return true;
  const t = tabs[multi.current]!;
  return dashboardKeys(key, t.model, t.ui, t.actions);
}

/** Live dashboards for one or more projects, a tab each. */
export async function runDashboard(roots: string[]): Promise<number> {
  let app: ReturnType<typeof runApp> | undefined;
  const projects = roots.map((root) => startLive(root, () => app?.redraw()));
  const multi: MultiUi = { current: 0 };
  // The spinner turns only while the open project has an agent at work.
  const spinner = setInterval(() => {
    const t = tabs[multi.current]!;
    const turning = busy(t.model.snap, t.model.live);
    // Also while a row is lit, so it goes out on time.
    if (!turning && !t.ui.flash.size) return;
    if (turning) for (const x of tabs) x.ui.tick = (x.ui.tick ?? 0) + 1;
    app?.redraw();
  }, SPIN_MS);
  const stopAll = () => {
    clearInterval(spinner);
    projects.forEach((p) => p.stop());
  };
  const tabs: ProjectTab[] = projects.map((project, i) => {
    const ui: DashUi = { ...newUi(), tick: 0 };
    const root = roots[i]!;
    return {
      model: project,
      ui,
      actions: {
        quit: () => {
          stopAll();
          app!.stop();
        },
        openUrl: (url) => {
          opener(url);
          ui.message = `opened ${url}`;
        },
        goSpace: (target) => {
          spawn('pal', ['-C', root, 'go', target], { detached: true, stdio: 'ignore', env: gitEnv() }).unref();
          ui.message = `pal go ${target}`;
        },
      },
    };
  });
  app = runApp({
    theme: NEON,
    mouse: MOUSE,
    view: (frame) => drawProjects(frame, tabs, multi),
    keys: (key) => projectsKeys(key, tabs, multi),
    onSignal: stopAll,
  });
  const code = await app.done();
  stopAll();
  return code;
}
