// werk factory: the pipeline drawn from the config, with the live state on top. The layout is computed in
// factory-layout.ts; this module paints it and moves on it: a job that changes stage travels along the
// connectors, boxes with an agent at work pulse, a click opens a job or a box, and a traced job lights its
// way through the pipeline. Read-only: nothing here changes a job.

import { easeInOut, type Frame, type Key, type Rect, runApp, setCell, type StyleInput, text } from 'tui';
import { loadConfig } from '../config.js';
import { makeCtx, resolveRunner } from '../engine.js';
import { isIssueEntry, Journal } from '../journal.js';
import { StateStore } from '../state.js';
import { duration } from '../stats.js';
import { issueRef, type Job, type Stage } from '../types.js';
import { formatTokens } from '../usage.js';
import { drawJobDetail, drawProjectHeader, drawScrollDialog, TILES_FROM } from './dashboard.js';
import { type Box, type Diagram, type FactoryInput, layout, type Link, type Raster, rasterize, type Role, toText } from './factory-layout.js';
import { type LiveProject, startLive } from './live.js';
import { busy, journalStats, kpis, type Live, MOUSE, runningAgents, type Snapshot, SPIN_MS } from './model.js';
import { drawTabBar, type MultiUi, tabKey } from './tabs.js';
import { ACTOR_STYLE, ANSI, NEON } from './theme.js';
import { drawTiles, TILE_CARD_ROWS } from './tiles.js';

/**
 * Colours for profiles, by their place in the legend: terminal palette entries, so they follow its theme. The
 * bright (in Hot Neon, pastel) tones, so they don't read as status, which keeps the full tones: green done, red
 * failed, gold pending, magenta you. No white: a white box would read as one that is lit.
 */
const PALETTE = [12, 14, 10, 13, 11, 9, 4, 6] as const;

/** Each palette colour's other tone, bright for normal and normal for bright: what a pulsing border swaps to. */
const OTHER_TONE: Record<number, number> = { 1: 9, 2: 10, 3: 11, 4: 12, 5: 13, 6: 14, 7: 15, 8: 7, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 6, 15: 7 };

export function roleStyle(role: Role, profiles: string[], frame: Frame): StyleInput {
  if (role.startsWith('p:')) {
    const i = profiles.indexOf(role.slice(2));
    return { fg: PALETTE[(i < 0 ? 0 : i) % PALETTE.length] };
  }
  switch (role) {
    case 'muted':
    case 'line':
      return frame.theme.muted;
    case 'title':
    case 'bold':
      return { bold: true };
    case 'lit':
      return { ...frame.theme.primary, bold: true };
    case 'ok':
      return frame.theme.success;
    case 'bad':
      return frame.theme.destructive;
    case 'warn':
      return { ...frame.theme.warning, bold: true };
    case 'you':
      return ACTOR_STYLE.person;
    case 'alert':
      return { ...ACTOR_STYLE.person, inverse: true };
    case 'issue':
      return { fg: ANSI.accent, bold: true };
    case 'werk':
      return ACTOR_STYLE.werk;
    default:
      return {};
  }
}

export function factoryInput(snap: Snapshot, live: Live, runner: string, width: number, tick?: number): FactoryInput {
  return { config: snap.config, jobs: snap.jobs, entries: snap.entries, width, now: snap.now, runner, live, tick };
}

/** Paints a raster from `top` into `area` (the screen by default), leaving its last row for the keys. */
export function drawRaster(frame: Frame, r: Raster, top: number, area: Rect = frame.rect, moreKeys: [string, string][] = []): void {
  const rows = area.rows - 1;
  const cache = new Map<string, number>();
  for (let y = 0; y < rows && top + y < r.height; y++) {
    const chars = r.chars[top + y]!;
    for (let x = 0; x < Math.min(r.width, area.columns); x++) {
      const role = r.roles[top + y]![x]!;
      const bold = r.bold[top + y]![x]!;
      const key = `${role}|${bold}`;
      let id = cache.get(key);
      if (id === undefined) {
        id = frame.styles.style({ ...roleStyle(role, r.profiles, frame), ...(bold ? { bold: true } : {}) });
        cache.set(key, id);
      }
      setCell(frame.cells, area.x + x, area.y + y, chars[x]!.codePointAt(0)!, id);
    }
  }
  const keys: [string, string][] = [...moreKeys, ['q', 'quit']];
  if (r.height > rows) keys.push(['↑↓', `scroll (${top + 1}–${Math.min(r.height, top + rows)} of ${r.height})`]);
  const y = area.y + rows;
  let x = area.x + 1;
  keys.forEach(([k, what], i) => {
    if (i) x = text(frame, x, y, ' · ', frame.theme.muted);
    x = text(frame, x, y, k, frame.theme.primary);
    x = text(frame, x, y, ` ${what}`, frame.theme.muted);
  });
}

/** A job on its way from one box to another: along `cells` when the flow connects them, else a flash of `box`. */
export interface Move {
  issue: number;
  cells: [number, number][] | null;
  box: string | null;
  start: number;
}

export interface FactoryUi {
  top: number;
  /** The spinner's tick while agents run, live; undefined draws a dot. */
  tick?: number;
  /** Open dialogs: a job's detail, or a box's. */
  detail?: number | null;
  box?: string | null;
  /** The job whose way through the pipeline is lit. */
  trace?: number | null;
  /** The box the keyboard is on: tab moves it, enter opens it. */
  focus?: string | null;
  /** The keys and colours dialog. */
  help?: boolean;
  /** Each job's stage when last drawn, to see it move; unset before the first draw. */
  seen?: Map<number, Stage>;
  moves?: Move[];
}

/** How long a moving job takes from box to box, and how long a busy box keeps each tone of its pulse. */
export const MOVE_MS = 1200;
export const PULSE_MS = 700;

const WHEEL_ROWS = 3;

/** Keys for one project's view, and the wheel; `rows` is the height of its area. */
export function factoryKeys(key: Key, ui: FactoryUi, height: number, rows: number, quit: () => void): boolean {
  const max = Math.max(0, height - (rows - 1));
  if (key.name === 'char' && key.text === 'q' && !key.ctrl) {
    quit();
    return true;
  }
  if (key.name === 'char' && key.text === '?') {
    ui.help = true;
    return true;
  }
  if (key.name === 'escape' && (ui.trace != null || ui.focus != null)) {
    if (ui.trace != null) ui.trace = null;
    else ui.focus = null;
    return true;
  }
  const wheel = key.mouse?.action === 'scroll-up' ? -WHEEL_ROWS : key.mouse?.action === 'scroll-down' ? WHEEL_ROWS : undefined;
  const step = key.name === 'mouse' ? wheel : { up: -1, down: 1, pageup: -(rows - 2), pagedown: rows - 2, home: -Infinity, end: Infinity }[key.name as string];
  if (step === undefined) return false;
  ui.top = Math.min(max, Math.max(0, ui.top + step));
  return true;
}

export interface FactoryTab {
  project: LiveProject;
  ui: FactoryUi;
  /** What was drawn last, and where: for scrolling and clicks. */
  last?: Raster;
  diagram?: Diagram;
  area?: Rect;
}

// ── where jobs are ─────────────────────────────────────────────────────────

/** The box a job in `stage` sits in, if the diagram has one: a review sits with its first reviewer of the round. */
export function boxOf(d: Diagram, stage: Stage, job?: Job): string | null {
  const has = (id: string) => d.boxes.some((b) => b.id === id);
  const reviewer = job?.review.pending?.find((r) => has(`review:${r}`));
  const id: Partial<Record<Stage, string>> = {
    ready: 'board',
    intake: 'intake',
    spec: 'spec',
    'spec-review': 'spec-review',
    build: 'build',
    gate: 'gate',
    review: reviewer ? `review:${reviewer}` : (d.boxes.find((b) => b.id.startsWith('review:'))?.id ?? ''),
    'ready-to-merge': 'merge',
    done: 'done',
    rejected: 'done',
    'needs-info': 'needs-you',
    'needs-human': 'needs-you',
  };
  const b = id[stage];
  return b && has(b) ? b : null;
}

/** The cells from box `from` to box `to` along the flow's links, or null when the flow doesn't lead there. */
export function route(d: Diagram, from: string, to: string): [number, number][] | null {
  if (from === to) return null;
  const prev = new Map<string, Link>();
  const queue = [from];
  const seen = new Set([from]);
  while (queue.length) {
    const id = queue.shift()!;
    if (id === to) break;
    for (const l of d.links) {
      if (l.from !== id || seen.has(l.to)) continue;
      seen.add(l.to);
      prev.set(l.to, l);
      queue.push(l.to);
    }
  }
  if (!prev.has(to)) return null;
  const chain: Link[] = [];
  for (let id = to; id !== from; id = prev.get(id)!.from) chain.unshift(prev.get(id)!);
  const cells: [number, number][] = [];
  for (const l of chain) {
    for (let i = 1; i < l.points.length; i++) {
      const [x1, y1] = l.points[i - 1]!;
      const [x2, y2] = l.points[i]!;
      const n = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1));
      for (let k = 0; k <= n; k++) {
        const cell: [number, number] = [x1 + Math.sign(x2 - x1) * k, y1 + Math.sign(y2 - y1) * k];
        const last = cells.at(-1);
        if (!last || last[0] !== cell[0] || last[1] !== cell[1]) cells.push(cell);
      }
    }
  }
  return cells;
}

/** Starts a move for each job whose stage changed since the last draw. */
function noteMoves(frame: Frame, ui: FactoryUi, jobs: Job[], d: Diagram): void {
  ui.moves = (ui.moves ?? []).filter((m) => frame.time - m.start < MOVE_MS);
  const first = !ui.seen;
  ui.seen ??= new Map();
  for (const j of jobs) {
    const before = ui.seen.get(j.issue);
    ui.seen.set(j.issue, j.stage);
    if (first || before === j.stage) continue;
    const from = before ? boxOf(d, before, j) : 'board';
    const to = boxOf(d, j.stage, j);
    const cells = from && to ? route(d, from, to) : null;
    if (cells || to) ui.moves.push({ issue: j.issue, cells, box: cells ? null : to, start: frame.time });
  }
}

// ── painting on the raster ─────────────────────────────────────────────────

/** Where a raster cell lands on screen, or null when it is scrolled out of `area`. */
function onScreen(area: Rect, top: number, x: number, y: number): [number, number] | null {
  const sy = y - top;
  return x >= 0 && x < area.columns && sy >= 0 && sy < area.rows - 1 ? [area.x + x, area.y + sy] : null;
}

const BORDER = new Set([...'─│╭╮╰╯']);

/** Restyles the border of a box, its title left as it is. */
function paintBorder(frame: Frame, area: Rect, top: number, b: Box, style: StyleInput): void {
  const id = frame.styles.style(style);
  const { columns, chars, styles } = frame.cells;
  const cell = (x: number, y: number) => {
    const at = onScreen(area, top, x, y);
    if (!at) return;
    const i = at[1] * columns + at[0];
    if (BORDER.has(String.fromCodePoint(chars[i] || 32))) styles[i] = id;
  };
  for (let x = b.x; x < b.x + b.w; x++) {
    cell(x, b.y);
    cell(x, b.y + b.h - 1);
  }
  for (let y = b.y + 1; y < b.y + b.h - 1; y++) {
    cell(b.x, y);
    cell(b.x + b.w - 1, y);
  }
}

/** The colour a box's border is drawn in. */
function borderColour(b: Box, profiles: string[]): number {
  if (b.border.startsWith('p:')) {
    const i = profiles.indexOf(b.border.slice(2));
    return PALETTE[(i < 0 ? 0 : i) % PALETTE.length]!;
  }
  if (b.border === 'werk') return ANSI.cyan;
  return b.border === 'you' ? ANSI.magenta : ANSI.grey;
}

/** Boxes with an agent at work: they pulse between the two tones of their colour. */
function drawPulse(frame: Frame, t: FactoryTab, area: Rect, top: number): void {
  if (Math.floor(frame.time / PULSE_MS) % 2 === 0) return;
  const d = t.diagram!;
  const ids = new Set<string>();
  for (const a of runningAgents(t.project.snap.entries, t.project.live)) {
    ids.add(a.stage === 'review' && a.reviewer ? `review:${a.reviewer}` : a.stage);
  }
  for (const b of d.boxes) if (ids.has(b.id)) paintBorder(frame, area, top, b, { fg: OTHER_TONE[borderColour(b, d.profiles)], bold: true });
}

/** Moving jobs: a dot with a short trail along the connectors, or a flash of the box when the flow doesn't lead there. */
function drawMoves(frame: Frame, t: FactoryTab, area: Rect, top: number): void {
  const moves = t.ui.moves ?? [];
  if (!moves.length) return;
  frame.animate();
  const d = t.diagram!;
  const trail = ['●', '•', '·'];
  for (const m of moves) {
    const p = easeInOut(Math.min(1, (frame.time - m.start) / MOVE_MS));
    if (m.cells) {
      const head = Math.round(p * (m.cells.length - 1));
      trail.forEach((ch, k) => {
        const c = m.cells![head - k];
        const at = c && onScreen(area, top, c[0], c[1]);
        if (at) setCell(frame.cells, at[0], at[1], ch.codePointAt(0)!, frame.styles.style({ fg: ANSI.accent, bold: k === 0 }));
      });
    } else if (m.box) {
      const b = d.boxes.find((x) => x.id === m.box);
      if (b && Math.floor((frame.time - m.start) / 200) % 2 === 0) paintBorder(frame, area, top, b, { fg: ANSI.accent, bold: true, inverse: true });
    }
  }
}

interface Stay {
  stage: Stage;
  from: number;
  to: number;
}

/** A job's stays, oldest first, from its transitions: where it went and how long it stayed. */
export function stays(s: Snapshot, issue: number): Stay[] {
  const out: Stay[] = [];
  for (const e of s.entries) {
    if (e.issue !== issue || e.kind !== 'transition') continue;
    const at = Date.parse(e.at);
    if (out.length) out.at(-1)!.to = at;
    out.push({ stage: e.to, from: at, to: s.now });
  }
  return out;
}

/** The traced job: the boxes it stayed in and the connectors between them lit, time and visits on each box. */
function drawTrace(frame: Frame, t: FactoryTab, area: Rect, top: number): void {
  const issue = t.ui.trace;
  if (issue == null) return;
  const d = t.diagram!;
  const s = t.project.snap;
  const job = s.jobs.find((j) => j.issue === issue);
  const ss = stays(s, issue);
  const lit = { fg: ANSI.accent, bold: true };
  const id = frame.styles.style(lit);
  const visits = new Map<string, { n: number; ms: number }>();
  let prevBox = 'board';
  for (const st of ss) {
    const b = boxOf(d, st.stage, job);
    if (!b) continue;
    const v = visits.get(b) ?? { n: 0, ms: 0 };
    v.n++;
    v.ms += st.to - st.from;
    visits.set(b, v);
    for (const [x, y] of route(d, prevBox, b) ?? []) {
      const at = onScreen(area, top, x, y);
      if (at) frame.cells.styles[at[1] * frame.cells.columns + at[0]] = id;
    }
    prevBox = b;
  }
  for (const b of d.boxes) {
    const v = visits.get(b.id);
    if (!v) continue;
    paintBorder(frame, area, top, b, lit);
    const label = ` ${v.n > 1 ? `×${v.n} ` : ''}${duration(v.ms)} `;
    const at = onScreen(area, top, b.x + b.w - 2 - label.length, b.y + b.h - 1);
    if (at && b.w > label.length + 4) text(frame, at[0], at[1], label, lit);
  }
  // The way in one line, over the keys.
  const y = area.y + area.rows - 1;
  const row: Rect = { x: area.x, y, columns: area.columns, rows: 1 };
  const blank = frame.styles.style({});
  for (let x = area.x; x < area.x + area.columns; x++) setCell(frame.cells, x, y, 32, blank);
  const hint = 'esc clear trace';
  const end = area.x + area.columns - hint.length - 2;
  const way: Rect = { ...row, columns: end - area.x - 1 };
  let x = text(frame, area.x + 1, y, issueRef(s.config.source, issue), lit, way);
  ss.forEach((st, i) => {
    x = text(frame, x, y, i ? ' › ' : '  ', frame.theme.muted, way);
    x = text(frame, x, y, st.stage, {}, way);
    x = text(frame, x, y, ` ${duration(st.to - st.from)}`, frame.theme.muted, way);
  });
  const hx = text(frame, end, y, 'esc', frame.theme.primary, row);
  text(frame, hx, y, ' clear trace', frame.theme.muted, row);
}

/** What a click on box `id` shows: how it is set up, how it has done, and who is in it. */
export function boxLines(s: Snapshot, d: Diagram, id: string, runner?: string): string[] {
  const c = s.config;
  const st = journalStats(s.entries);
  const out: string[] = [];
  const profile = (name: string) => {
    const p = c.agents[name];
    return `profile ${name} · ${p?.model ? `model ${p.model}` : `command ${p?.command ?? '?'}`}`;
  };
  const timing = (stage: Stage, what = 'usual time') => {
    const time = st.stages.find((x) => x.stage === stage);
    const tok = st.tokens.stages.find((x) => x.key === stage);
    if (time) out.push(`${what} ${duration(time.mean_ms)} (longest ${duration(time.max_ms)}, ${time.stays} stays)`);
    if (tok) out.push(`tokens ${formatTokens(Math.round(tok.tokens / tok.runs))} a run (${formatTokens(tok.tokens)} over ${tok.runs} runs)`);
  };
  if (id === 'intake' || id === 'spec' || id === 'build') {
    out.push(profile(c.stages[id].agent));
    const skills = c.stages[id].skills ?? [];
    if (skills.length) out.push(`skills ${skills.join(', ')}`);
    timing(id);
  } else if (id.startsWith('review:')) {
    const r = c.reviewers.find((x) => `review:${x.name}` === id)!;
    if (r.check !== undefined) out.push(`check ${r.check}`, `timeout ${duration(r.timeout ?? c.gate.timeout)}`);
    else out.push(profile(r.agent!));
    if (r.agent_high_risk) out.push(`high risk: ${profile(r.agent_high_risk)}`);
    const when = [
      ...(r.risk ? [`on risk ${r.risk}`] : []),
      ...(r.flags.length ? [`on flags ${r.flags.map((f) => f.name).join(', ')}`] : []),
      ...(r.paths.length ? [`on paths ${r.paths.join(', ')}`] : []),
      ...(r.labels.length ? [`on labels ${r.labels.join(', ')}`] : []),
      ...(r.min_diff_lines !== undefined ? [`on diffs of ${r.min_diff_lines}+ lines`] : []),
    ].join(', ');
    out.push(`runs ${r.name === 'code' || r.always ? 'always' : when || 'never'}`);
    if (r.skills?.length) out.push(`skills ${r.skills.join(', ')}`);
    timing('review');
  } else if (id === 'gate') {
    const runs = s.entries.filter((e) => e.kind === 'gate');
    const passed = runs.filter((e) => e.kind === 'gate' && e.pass).length;
    out.push(`command ${c.gate.command}`, `timeout ${duration(c.gate.timeout)}, ${c.limits.gate_attempts} attempts before a person`);
    out.push(runs.length ? `${runs.length} runs, ${passed} passed` : 'no runs yet');
    timing('gate');
  } else if (id === 'merge') {
    out.push(`merge.auto = ${c.merge.auto}, checks wait up to ${duration(c.merge.checks_timeout)}`);
    timing('ready-to-merge');
    for (const j of s.jobs) if (j.stage === 'ready-to-merge' && j.mergeHolds?.length) out.push(`${issueRef(c.source, j.issue)} holds: ${j.mergeHolds.join(', ')}`);
  } else if (id === 'board') {
    const src = c.source;
    out.push(src.kind === 'github-project' ? `${src.owner}, project ${src.number}, "${src.status.ready}" is ready` : src.kind === 'files' ? 'files .werk/issues: one Markdown file per issue' : `fixture ${src.dir}`, `${c.concurrency} jobs at once`);
    if (runner) out.push(`worktrees: runner ${runner}`);
  } else if (id === 'done') {
    out.push(`${st.merges.reduce((n, m) => n + m.by_person + m.by_werk, 0)} merged (${st.merges.reduce((n, m) => n + m.by_werk, 0)} by werk)`);
  } else if (id === 'spec-review') timing(id);
  else if (id === 'needs-you') {
    out.push('a question: answer it on the issue and move the card back to ready', 'stuck (blocked, limits, failed checks): fix it, then werk resume <issue>');
    timing('needs-info', 'a question waits');
    timing('needs-human', 'a fix waits');
  }
  const here = s.jobs.filter((j) => j.stage !== 'done' && j.stage !== 'rejected' && boxOf(d, j.stage, j) === id);
  if (here.length) {
    const titles = new Map<number, string>();
    for (const e of s.entries.filter(isIssueEntry)) if (e.kind === 'claimed') titles.set(e.issue, e.title);
    out.push('', 'here now (click a job in the diagram for its detail):');
    for (const j of here) out.push(`  ${issueRef(c.source, j.issue)} ${titles.get(j.issue) ?? ''}${j.reason ? ` · ${j.reason}` : ''}`);
  }
  return out;
}

const HELP = [
  `${'tab shift+tab'.padEnd(18)}move between the boxes`,
  `${'enter'.padEnd(18)}the focused box's detail: its setup, record and who is in it`,
  `${'click'.padEnd(18)}a job: its detail; a box: its detail; a tab: that project`,
  `${'t'.padEnd(18)}in a job's detail: trace its way through the pipeline`,
  `${'↑ ↓ PgUp PgDn'.padEnd(18)}scroll`,
  `${'[ ] 1-9'.padEnd(18)}switch project`,
  `${'esc'.padEnd(18)}close a dialog, clear the trace, drop the focus`,
  `${'q'.padEnd(18)}quit`,
  '',
  'Box colours: a profile\'s while an agent has a job in it, cyan where werk acts (the gate, a merge werk',
  'makes, a check reviewer), magenta where a job waits on you; grey while idle.',
  'A bar is a run against its stage\'s usual time, full at twice it; ▲ once past it.',
  '',
  'The factory changes nothing; resume, drop and approvals stay CLI commands.',
];

/** The boxes tab moves through, in the flow's order. */
function focusable(d: Diagram): Box[] {
  return d.boxes.filter((b) => !b.card);
}

/** The focused box: its border in the accent and a ▸ before its title, so it shows without colour too. */
function drawFocus(frame: Frame, t: FactoryTab, area: Rect, top: number): void {
  const b = t.ui.focus ? t.diagram!.boxes.find((x) => x.id === t.ui.focus) : undefined;
  if (!b) return;
  const style = { fg: ANSI.accent, bold: true };
  paintBorder(frame, area, top, b, style);
  const at = onScreen(area, top, b.x + 1, b.y);
  if (at) setCell(frame.cells, at[0], at[1], '▸'.codePointAt(0)!, frame.styles.style(style));
}

/** Draws the current project's factory, under a tab bar when there are several. Returns its area's height. */
export function drawFactories(frame: Frame, tabs: FactoryTab[], multi: MultiUi): number {
  const below = drawTabBar(frame, tabs.map((t) => t.project), multi);
  const t = tabs[multi.current]!;
  const ui = t.ui;
  // The dashboard's header row: the project, its counts, the last day and who acts in which colour.
  drawProjectHeader(frame, { ...below, rows: 1 }, { snap: t.project.snap, live: t.project.live });
  const whole: Rect = { ...below, y: below.y + 1, rows: below.rows - 1 };
  // The tiles on top where the terminal is tall enough, as on the dashboard, one over each column of the grid.
  let area = whole;
  const d = layout(factoryInput(t.project.snap, t.project.live, t.project.runner, area.columns, ui.tick));
  if (below.rows >= TILES_FROM) {
    drawTiles(frame, { x: whole.x, y: whole.y, columns: whole.columns, rows: TILE_CARD_ROWS }, kpis(t.project.snap), d.columns);
    area = { ...whole, y: whole.y + TILE_CARD_ROWS, rows: whole.rows - TILE_CARD_ROWS };
  }
  t.diagram = d;
  t.last = rasterize(d);
  t.area = area;
  noteMoves(frame, ui, t.project.snap.jobs, d);
  ui.top = Math.min(ui.top, Math.max(0, t.last.height - (area.rows - 1)));
  if (ui.focus && !d.boxes.some((b) => b.id === ui.focus)) ui.focus = null;
  drawRaster(frame, t.last, ui.top, area, [...(tabs.length > 1 ? [['[ ]', 'project'] as [string, string]] : []), ['tab', 'box'], ['enter', 'detail'], ['click', 'job or box'], ['?', 'help']]);
  drawPulse(frame, t, area, ui.top);
  drawFocus(frame, t, area, ui.top);
  drawTrace(frame, t, area, ui.top);
  drawMoves(frame, t, area, ui.top);

  // A job's detail, where t traces it; a box's setup and record.
  const model = { snap: t.project.snap, live: t.project.live };
  drawJobDetail(frame, model, ui.detail ?? null, () => (ui.detail = null), (key) => {
    if (key.name !== 'char' || key.text !== 't') return false;
    ui.trace = ui.detail ?? null;
    ui.detail = null;
    return true;
  });
  const box = ui.box ? d.boxes.find((b) => b.id === ui.box) : undefined;
  drawScrollDialog(frame, 'box', box?.title ?? '', box !== undefined, box ? boxLines(t.project.snap, d, box.id, t.project.runner) : [], () => (ui.box = null), undefined, true);
  drawScrollDialog(frame, 'help', 'keys', ui.help === true, HELP, () => (ui.help = false), undefined, true);
  return area.rows;
}

/** A click on the diagram: a job's number opens its detail, anywhere else in a box opens the box's. */
function click(t: FactoryTab, key: Key): boolean {
  const m = key.mouse;
  if (!m || m.action !== 'press' || m.button !== 'left' || !t.last || !t.diagram || !t.area) return false;
  const { area, last, diagram } = t;
  const x = m.x - area.x;
  const y = m.y - area.y + t.ui.top;
  if (m.y < area.y || m.y >= area.y + area.rows - 1 || x < 0 || y >= last.height) return false;
  const row = last.chars[y]!.join('');
  for (const hit of row.matchAll(/#(\d+)/g)) {
    if (x < hit.index || x >= hit.index + hit[0].length) continue;
    const issue = Number(hit[1]);
    if (t.project.snap.jobs.some((j) => j.issue === issue)) {
      t.ui.detail = issue;
      return true;
    }
  }
  const b = diagram.boxes.find((bx) => !bx.card && x >= bx.x && x < bx.x + bx.w && y >= bx.y && y < bx.y + bx.h);
  if (!b) return false;
  t.ui.box = b.id;
  t.ui.focus = b.id;
  return true;
}

/** Tab and shift+tab move the focus through the boxes in the flow's order; enter opens the focused box. */
function focusKeys(t: FactoryTab, key: Key): boolean {
  if (!t.diagram) return false;
  if (key.name === 'tab') {
    const list = focusable(t.diagram);
    if (!list.length) return true;
    const at = list.findIndex((b) => b.id === t.ui.focus);
    const next = at < 0 ? (key.shift ? list.length - 1 : 0) : (at + (key.shift ? -1 : 1) + list.length) % list.length;
    t.ui.focus = list[next]!.id;
    return true;
  }
  if (key.name === 'enter' && t.ui.focus) {
    t.ui.box = t.ui.focus;
    return true;
  }
  return false;
}

export function factoriesKeys(key: Key, tabs: FactoryTab[], multi: MultiUi, rows: number, quit: () => void): boolean {
  if (tabKey(key, tabs.length, multi)) return true;
  const t = tabs[multi.current]!;
  if (click(t, key) || focusKeys(t, key)) return true;
  return factoryKeys(key, t.ui, t.last?.height ?? 0, rows, quit);
}

/** Live factory views for one or more projects, a tab each. */
export async function runFactory(roots: string[]): Promise<number> {
  let app: ReturnType<typeof runApp> | undefined;
  const tabs: FactoryTab[] = roots.map((root) => ({ project: startLive(root, () => app?.redraw()), ui: { top: 0, tick: 0 } }));
  const multi: MultiUi = { current: 0 };
  // The spinner turns, and busy boxes pulse, only while the open project has an agent at work.
  const spinner = setInterval(() => {
    const t = tabs[multi.current]!;
    if (!busy(t.project.snap, t.project.live)) return;
    t.ui.tick = (t.ui.tick ?? 0) + 1;
    app?.redraw();
  }, SPIN_MS);
  const stopView = () => {
    clearInterval(spinner);
    tabs.forEach((t) => t.project.stop());
  };
  let rows = 0;
  app = runApp({
    theme: NEON,
    mouse: MOUSE,
    view: (frame) => {
      rows = drawFactories(frame, tabs, multi);
    },
    keys: (key) =>
      factoriesKeys(key, tabs, multi, rows, () => {
        stopView();
        app!.stop();
      }),
    onSignal: stopView,
  });
  const code = await app.done();
  stopView();
  return code;
}

/** `werk factory --print`: the view once, as plain text, without a terminal. */
export function printFactory(root: string, width: number): string {
  const config = loadConfig(root);
  const ctx = makeCtx(root, config);
  const runner = ctx.runner === 'fixture' ? 'fixture' : resolveRunner(config).why;
  const input: FactoryInput = { config, jobs: new StateStore(root).all(), entries: new Journal(root).read(), width, now: Date.now(), runner };
  return toText(rasterize(layout(input)));
}
