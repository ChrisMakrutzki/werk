// werk dashboard: jobs, board, running agents and the journal, live. Read-only: its keys move focus, show
// detail, open a PR in the browser or jump to a pal space; none changes a job.

import { spawn } from 'node:child_process';
import { type FSWatcher, watch } from 'node:fs';
import { join } from 'node:path';
import {
  center,
  Dialog,
  drawBox,
  type Frame,
  inset,
  type Key,
  type Rect,
  runApp,
  ScrollArea,
  split,
  type StyleInput,
  Table,
  type TableRow,
  text,
} from 'tui';
import { loadConfig } from '../config.js';
import { makeCtx } from '../engine.js';
import { run } from '../exec.js';
import { Journal } from '../journal.js';
import { StateStore } from '../state.js';
import {
  type Actor,
  age,
  boardCounts,
  detailLines,
  emptyLive,
  fullGateLog,
  type JobRow,
  jobRows,
  type Live,
  logLines,
  type PalAgent,
  palBuilders,
  palStatus,
  type RunningAgent,
  runningAgents,
  type Snapshot,
  snapshot,
  spin,
} from './model.js';
import { ACTOR_STYLE, NEON, STATUS_STYLE, stageStyle } from './theme.js';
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
  message: string;
  /** The spinner's tick while agents run, live; undefined draws no spinner. */
  tick?: number;
}

export function newUi(): DashUi {
  return { finished: false, pane: 'jobs', jobsIssue: null, agentKey: null, detail: null, gateLog: null, help: false, message: '' };
}

export { ACTOR_STYLE };

const ACTOR_WORD: Record<Actor, string> = { agent: 'agent', werk: 'werk', person: 'you', none: '' };

const HELP = [
  'Tab / Shift+Tab   move between jobs, agents and log',
  '↑ ↓ PgUp PgDn     move in the pane',
  'Enter             detail of the job',
  'o                 open the job\'s PR in the browser',
  'g                 jump to the job\'s pal space',
  'l                 the job\'s full gate log',
  'f                 show or hide finished jobs',
  '?                 this help',
  'Esc               close a dialog',
  'q                 quit',
  '',
  'Row colours: who acts next.',
  '  blue: an agent    cyan: werk (gate, slot, CI checks)    magenta: you',
  '',
  'The dashboard changes nothing; resume, drop and approvals stay CLI commands.',
];

function agentKey(a: RunningAgent): string {
  return `${a.issue}|${a.stage}|${a.reviewer ?? ''}`;
}

function agentName(a: RunningAgent): string {
  return a.reviewer ? `review ${a.reviewer}` : a.stage;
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
 * Re-styles the rows a Table drew. The current row of a focused table keeps the table's own look; in a table
 * without the focus it is underlined, so it shows where Tab comes back to.
 */
function tintRows(frame: Frame, body: Rect, offset: number, values: string[], current: string, focused: boolean, styleOf: (v: string) => StyleInput): void {
  const visible = body.rows - 1;
  for (let i = 0; i < visible && offset + i < values.length; i++) {
    const v = values[offset + i]!;
    if (v === current && focused) continue;
    const id = frame.styles.style(v === current ? { ...styleOf(v), underline: true } : styleOf(v));
    const y = body.y + 1 + i;
    for (let x = body.x; x < body.x + body.columns; x++) frame.cells.styles[y * frame.cells.columns + x] = id;
  }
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
function drawKeys(frame: Frame, rect: Rect, hints: string): void {
  let x = rect.x + 1;
  hints.split(' · ').forEach((h, i) => {
    if (i) x = text(frame, x, rect.y, ' · ', frame.theme.muted, rect);
    const at = h.lastIndexOf(' ');
    x = text(frame, x, rect.y, h.slice(0, at), frame.theme.primary, rect);
    x = text(frame, x, rect.y, h.slice(at), frame.theme.muted, rect);
  });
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

function box(frame: Frame, rect: Rect, title: string, focused: boolean): void {
  drawBox(frame.cells, rect, {
    border: 'rounded',
    style: frame.styles.style(focused ? frame.theme.focusBorder : frame.theme.muted),
    title: ` ${title} `,
    titleStyle: frame.styles.style(focused ? frame.theme.focusBorder : frame.theme.heading),
  });
}

function checksWord(r: JobRow): string {
  if (r.actor === 'none') return '';
  return r.checks ? { passing: '✓ pass', pending: '◌ wait', failing: '✗ fail' }[r.checks.state] : r.pr ? '…' : '';
}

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
  if (lx > x + 2) for (const [a, s] of legend) lx = text(frame, lx, rect.y, s, ACTOR_STYLE[a]) + 2;
}

const SHORT_STAGE: Partial<Record<string, string>> = {
  'spec-review': 'approve',
  'ready-to-merge': 'merge',
  'needs-info': 'info',
  'needs-human': 'human',
  rejected: 'rej',
};

/** The flow, then the side tracks and the ends, each group set off from the last. */
const SIDE: Partial<Record<string, string>> = { 'needs-info': '  ┊  ', 'needs-human': '   ', done: '  ┊  ', rejected: '   ' };

interface BoardItem {
  stage: Stage;
  name: string;
  count: number;
  sep: string;
}

/** The board's stages in lines that fit `columns`: shortened names first, then more lines. */
function boardLines(model: DashModel, columns: number): BoardItem[][] {
  const all = boardCounts(model.snap.jobs).map((c, i) => ({ stage: c.stage, name: c.stage as string, count: c.count, sep: i === 0 ? '' : (SIDE[c.stage] ?? ' › ') }));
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
  box(frame, rect, 'Board', false);
  const inner = inset(rect, [1, 2]);
  lines.forEach((line, i) => {
    let x = inner.x;
    line.forEach(({ stage, name, count, sep }, j) => {
      if (j) x = text(frame, x, inner.y + i, sep, frame.theme.muted, inner);
      x = text(frame, x, inner.y + i, `${name} `, count ? {} : frame.theme.muted, inner);
      x = text(frame, x, inner.y + i, String(count), count ? { ...stageStyle(stage), bold: true } : frame.theme.muted, inner);
    });
  });
}

function drawJobs(frame: Frame, rect: Rect, model: DashModel, ui: DashUi, rows: JobRow[]): void {
  const body = inset(rect, 1);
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
      tintRows(frame, body, root.state.offset, tableRows.map((r) => r.value), current, root.focusWithin, (v) => ACTOR_STYLE[byValue.get(v)!.actor]);
      for (let i = 0; i < body.rows - 1 && root.state.offset + i < tableRows.length; i++) {
        if (tableRows[root.state.offset + i]!.value !== current || !root.focusWithin) accent(frame, body, body.y + 1 + i, ROW_ACCENTS);
      }
    },
  );
  if (!rows.length) text(frame, body.x + 1, body.y + 1, ui.finished ? 'no jobs' : 'no jobs in progress (f shows finished ones)', frame.theme.muted);
  box(frame, rect, `${ui.finished ? 'Jobs (with finished)' : 'Jobs'} ${rows.length}`, focused);
}

function drawAgents(frame: Frame, rect: Rect, model: DashModel, ui: DashUi, agents: RunningAgent[]): void {
  const body = inset(rect, 1);
  const withStatus = agents.some((a) => a.status);
  // Narrow: the model alone, without its profile, and pal's status as its mark only.
  const wide = rect.columns >= 60;
  const blocked = (a: RunningAgent) => a.status !== undefined && palStatus(a.status) === 'needs you';
  let focused = false;
  Table.Root(
    frame,
    {
      id: 'agents',
      label: 'Agents',
      columns: [
        { label: '#', width: 4 },
        { label: 'Agent', width: 15 },
        { label: wide ? 'Profile' : 'Model' },
        { label: 'Running', width: 7, align: 'right' },
        // Only pal says how an agent is doing.
        ...(withStatus ? [wide ? { label: 'Status', width: 11 } : { label: '', width: 1 }] : []),
      ],
      rows: agents.map((a) => ({
        value: agentKey(a),
        cells: [
          `#${a.issue}`,
          agentName(a),
          wide ? agentWho(a) : (a.model ?? a.command ?? ''),
          ui.tick === undefined || blocked(a) ? age(a.started, model.snap.now) : `${spin(ui.tick)} ${age(a.started, model.snap.now)}`,
          ...(withStatus ? [a.status ? (wide ? statusWord(palStatus(a.status)) : statusWord(palStatus(a.status)).slice(0, 1)) : ''] : []),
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
      tintRows(frame, body, root.state.offset, agents.map(agentKey), root.api.current(), root.focusWithin, (v) => (needs.has(v) ? ACTOR_STYLE.person : ACTOR_STYLE.agent));
    },
  );
  if (!agents.length) text(frame, body.x + 1, body.y + 1, 'no agent running', frame.theme.muted);
  box(frame, rect, `Agents ${agents.length}`, focused);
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
  const body = inset(rect, 1);
  let focused = false;
  // One column for the scrollbar.
  const lines = logLines(model.snap.entries).flatMap((l) => wrapLogLine(l.slice(11), body.columns - 1));
  ScrollArea.Root(frame, { id: 'log', label: 'Log', lines, stickToEnd: true, onFocus: () => (ui.pane = 'log') }, (area) => {
    ScrollArea.Viewport(area, body);
    focused = area.focusWithin;
  });
  for (let y = body.y; y < body.y + body.rows; y++) accent(frame, body, y, LOG_ACCENTS);
  box(frame, rect, 'Log', focused);
}

function drawScrollDialog(frame: Frame, id: string, title: string, open: boolean, lines: string[], onClose: () => void, keys?: (key: Key) => boolean, fit = false): void {
  const columns = fit ? Math.min(frame.rect.columns - 4, Math.max(...lines.map((l) => l.length)) + 4) : frame.rect.columns - 6;
  const rows = fit ? Math.min(frame.rect.rows - 2, lines.length + 2) : frame.rect.rows - 4;
  Dialog.Root(
    frame,
    { id, title: ` ${title} `, open, keys, onOpenChange: (o) => !o && onClose() },
    (root) =>
      Dialog.Content(root, center(frame.rect, Math.max(20, columns), Math.max(6, rows)), (content) =>
        ScrollArea.Root(frame, { id: `${id}-scroll`, label: title, lines, autoFocus: true }, (area) => ScrollArea.Viewport(area, inset(content.rect, [0, 1]))),
      ),
  );
}

export function drawDashboard(frame: Frame, model: DashModel, ui: DashUi, actions: DashActions): void {
  const rows = jobRows(model.snap, model.live, ui.finished);
  const agents = runningAgents(model.snap.entries, model.live);
  const bottom = Math.min(12, Math.max(5, Math.floor((frame.rect.rows - 5) / 2)));
  const board = boardLines(model, frame.rect.columns - 6);
  const [header, boardRect, jobs, lower, footer] = split(frame.rect, 'rows', [1, 2 + board.length, -1, bottom, 1]);
  drawHeader(frame, header!, model, rows, agents);
  drawBoard(frame, boardRect!, board);
  drawJobs(frame, jobs!, model, ui, rows);
  const [left, right] = split(lower!, 'columns', [{ percent: 55 }, -1]);
  drawAgents(frame, left!, model, ui, agents);
  drawLog(frame, right!, model, ui);
  text(frame, footer!.x + 1, footer!.y, ui.message || 'tab pane · enter detail · o PR · g space · l log · f finished · ? help · q quit', ui.message ? frame.theme.warning : frame.theme.muted, footer);

  const detailRow = ui.detail === null ? undefined : jobRows(model.snap, model.live, true).find((r) => r.issue === ui.detail);
  drawScrollDialog(
    frame,
    'detail',
    detailRow ? `#${detailRow.issue}` : '',
    detailRow !== undefined && ui.gateLog === null,
    detailRow ? detailLines(model.snap, detailRow, model.live) : [],
    () => (ui.detail = null),
    (key) => commandKey(key, model, ui, actions),
  );
  drawScrollDialog(frame, 'gatelog', ui.gateLog === null ? '' : `#${ui.gateLog} gate log`, ui.gateLog !== null, ui.gateLog === null ? [] : fullGateLog(model.snap.root, ui.gateLog), () => (ui.gateLog = null));
  drawScrollDialog(frame, 'help', 'keys', ui.help, HELP, () => (ui.help = false), undefined, true);
}

/** o, g and l, on the current job: also inside the detail dialog. */
function commandKey(key: Key, model: DashModel, ui: DashUi, actions: DashActions): boolean {
  if (key.name !== 'char' || key.ctrl || key.alt) return false;
  const issue = currentIssue(model, ui);
  const job = issue === null ? undefined : model.snap.jobs.find((j) => j.issue === issue);
  switch (key.text) {
    case 'o':
      if (job?.pr) actions.openUrl(job.pr.url);
      else ui.message = issue === null ? 'no job selected' : `#${issue} has no PR yet`;
      return true;
    case 'g': {
      const target = (issue !== null && model.live.pal.get(issue)?.id) || job?.space;
      if (target) actions.goSpace(target);
      else ui.message = issue === null ? 'no job selected' : `#${issue} has no pal space`;
      return true;
    }
    case 'l':
      if (issue !== null) ui.gateLog = issue;
      return true;
  }
  return false;
}

export function dashboardKeys(key: Key, model: DashModel, ui: DashUi, actions: DashActions): boolean {
  ui.message = '';
  if (key.name !== 'char' || key.ctrl || key.alt) return false;
  switch (key.text) {
    case 'q':
      actions.quit();
      return true;
    case 'f':
      ui.finished = !ui.finished;
      return true;
    case '?':
      ui.help = true;
      return true;
  }
  return commandKey(key, model, ui, actions);
}

// ── live ───────────────────────────────────────────────────────────────────

const CHECKS_EVERY = 30_000;
const PAL_EVERY = 5_000;

function opener(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { detached: true, stdio: 'ignore' }).unref();
}

export async function runDashboard(root: string): Promise<number> {
  const config = loadConfig(root);
  const ctx = makeCtx(root, config);
  const store = new StateStore(root);
  const journal = new Journal(root);
  const load = () => snapshot(root, config, store.all(), journal.read());
  const model: DashModel = { snap: load(), live: emptyLive() };
  const ui = newUi();

  const timers: NodeJS.Timeout[] = [];
  let watcher: FSWatcher | undefined;
  let app: ReturnType<typeof runApp>;
  const stopAll = () => {
    for (const t of timers) clearInterval(t);
    watcher?.close();
  };
  const actions: DashActions = {
    quit: () => {
      stopAll();
      app.stop();
    },
    openUrl: (url) => {
      opener(url);
      ui.message = `opened ${url}`;
    },
    goSpace: (target) => {
      spawn('pal', ['-C', root, 'go', target], { detached: true, stdio: 'ignore' }).unref();
      ui.message = `pal go ${target}`;
    },
  };

  app = runApp({
    view: (frame) => drawDashboard(frame, model, ui, actions),
    keys: (key) => dashboardKeys(key, model, ui, actions),
    onSignal: stopAll,
  });

  // State and journal changes redraw within a moment; the clock ticks once a second for the ages.
  let pending: NodeJS.Timeout | undefined;
  const reload = () => {
    clearTimeout(pending);
    pending = setTimeout(() => {
      model.snap = load();
      app.redraw();
    }, 150);
  };
  try {
    watcher = watch(join(root, '.werk'), { recursive: true }, reload);
  } catch {
    timers.push(setInterval(reload, 2000));
  }
  timers.push(
    setInterval(() => {
      model.snap = { ...model.snap, now: Date.now() };
      app.redraw();
    }, 1000),
  );

  // GitHub and pal on slow timers, never per frame.
  const refreshChecks = async () => {
    for (const j of model.snap.jobs) {
      if (!j.pr || j.stage === 'done' || j.stage === 'rejected') continue;
      try {
        model.live.checks.set(j.pr.number, await ctx.forge.checks(j.pr.number));
      } catch {
        // offline or gh missing: keep the last known
      }
    }
    app.redraw();
  };
  const refreshPal = async () => {
    try {
      const out = JSON.parse(await run('pal', ['-C', root, 'agent', 'list', '--json'])) as { result: PalAgent[] };
      const pal = palBuilders(out.result, model.snap.jobs);
      model.live.pal = pal;
      app.redraw();
    } catch {
      // pal gone or too old: no agent status
    }
  };
  void refreshChecks();
  timers.push(setInterval(() => void refreshChecks(), CHECKS_EVERY));
  if (ctx.runner === 'pal') {
    void refreshPal();
    timers.push(setInterval(() => void refreshPal(), PAL_EVERY));
  }

  const code = await app.done();
  stopAll();
  return code;
}
