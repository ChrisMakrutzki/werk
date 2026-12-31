// The factory view as data: (config, jobs, journal, width) → boxes and connectors, then a grid of characters
// with a role per cell. Pure: `werk factory --print` writes the characters, the tui view paints the roles,
// and tests read both without a terminal.

import { basename } from 'node:path';
import { type Config } from '../config.js';
import { firstWord } from '../exec.js';
import type { JournalEntry } from '../journal.js';
import { describe, isIssueEntry } from '../journal.js';
import { reviewerProfile, werkMerges } from '../routing.js';
import { issueRef, type Job, type Stage } from '../types.js';
import { age, type Live, type RunningAgent, runningAgents, spin, usualTime } from './model.js';

/** How a cell is drawn: `p:<profile>` in that profile's colour, `lit` for a reviewer of the current round. */
export type Role = '' | 'text' | 'muted' | 'line' | 'title' | 'lit' | 'ok' | 'bad' | 'warn' | 'you' | 'alert' | 'issue' | 'bold' | 'werk' | `p:${string}`;

export interface Span {
  text: string;
  role?: Role;
}

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  border: Role;
  /** Something is happening in it now: drawn bold. */
  lit: boolean;
  lines: Span[][];
  /** A section in a card, as on the dashboard: no border, the title in bold on its first row with `detail` after it and `right` against the right edge, the lines under it, `PAD` in. */
  card?: boolean;
  detail?: Span[];
  right?: Span[];
}

export interface Path {
  points: [number, number][];
  arrow: boolean;
}

export interface Label {
  x: number;
  y: number;
  spans: Span[];
}

/** A connector from one box to the next in the flow, as the cells a job travels: what the view animates and traces. */
export interface Link {
  from: string;
  to: string;
  points: [number, number][];
}

export interface Diagram {
  width: number;
  height: number;
  boxes: Box[];
  paths: Path[];
  links: Link[];
  labels: Label[];
  /** Profiles in legend order; a profile's colour is its index here. */
  profiles: string[];
  /** The grid's columns, as the left edge and width of the boxes in them: what the tiles above line up with. */
  columns: { x: number; w: number }[];
}

export interface FactoryInput {
  config: Config;
  jobs: Job[];
  entries: JournalEntry[];
  width: number;
  now: number;
  /** How werk makes worktrees here, e.g. "auto → plain, wt on PATH": resolved by the caller. */
  runner: string;
  live?: Live;
  /** Journal lines in the log strip. */
  logLines?: number;
  /** The live view's spinner tick; without it running agents show a dot. */
  tick?: number;
}

// ── content ────────────────────────────────────────────────────────────────

function profileWhat(config: Config, name: string): string {
  const p = config.agents[name];
  if (!p) return name;
  return p.model ?? basename(firstWord(p.command ?? ''));
}

/** A command line with its program's directory left out: `/long/path/gate.sh --x` → `gate.sh --x`. */
function shortCommand(command: string): string {
  const word = firstWord(command);
  return word.includes('/') ? command.replace(word, basename(word)).replace(/^\s*['"]?([^'"\s]+)['"]?/, '$1') : command;
}

function profileSpan(config: Config, name: string, narrow = false): Span {
  return { text: narrow ? profileWhat(config, name) : `${name} · ${profileWhat(config, name)}`, role: `p:${name}` };
}

/** Profiles in the order the pipeline uses them, then the rest of the config's. */
export function legendProfiles(config: Config): string[] {
  const used = [config.stages.intake.agent, config.stages.spec.agent, config.stages.build.agent];
  for (const r of config.reviewers) if (r.agent !== undefined) used.push(r.agent, ...(r.agent_high_risk ? [r.agent_high_risk] : []));
  return [...new Set([...used, ...Object.keys(config.agents)])];
}

const MAX_MARKERS = 3;

function capped(lines: Span[][]): Span[][] {
  return lines.length > MAX_MARKERS ? [...lines.slice(0, MAX_MARKERS - 1), [{ text: `+${lines.length - MAX_MARKERS + 1} more`, role: 'muted' }]] : lines;
}

const EIGHTHS = ' ▏▎▍▌▋▊▉';

/** A bar `n` cells wide filled to `value` (0–1) in eighths, with a dotted track: text, so `--print` shows it too. */
export function textMeter(value: number, n: number): string {
  const fill = Math.round(Math.max(0, Math.min(1, value)) * n * 8);
  const full = Math.floor(fill / 8);
  const part = fill % 8;
  return ('█'.repeat(full) + (part ? EIGHTHS[part] : '')).padEnd(n, '░');
}

function agentMarker(job: Job, a: RunningAgent | undefined, now: number, profile: string, narrow: boolean, tick?: number, usual?: number | null, as?: Role, ref: (n: number) => string = (n) => `#${n}`): Span[] {
  const tone: Role = as ?? `p:${profile}`;
  if (!a) return [{ text: ref(job.issue), role: 'bold' }, { text: ' ◌ queued', role: 'muted' }];
  if (narrow) return [{ text: ref(job.issue), role: 'bold' }, { text: ` ${age(a.started, now)}`, role: tone }];
  if (usual) {
    // Its run against the stage's usual time, full at twice that: past it gold, past twice it red, and a ▲
    // after the bar once it is past, so it reads without colour too.
    const ratio = (now - Date.parse(a.started)) / usual;
    const role: Role = ratio < 1 ? tone : ratio < 2 ? 'warn' : 'bad';
    return [
      { text: ref(job.issue), role: 'bold' },
      { text: ` ${spin(tick)} `, role: tone },
      { text: `${age(a.started, now)} ` },
      { text: textMeter(ratio / 2, 5), role },
      { text: ratio < 1 ? ' ' : '▲', role },
    ];
  }
  return [
    { text: ref(job.issue), role: 'bold' },
    { text: ` ${age(a.started, now)} ` },
    { text: `${spin(tick)} running`, role: tone },
  ];
}

interface Ctx {
  input: FactoryInput;
  running: RunningAgent[];
  byStage: (s: Stage) => Job[];
  bw: number;
  /** An issue number as the project's source shows it: `W-12` or `#12`. */
  ref: (n: number) => string;
  /** Narrow boxes: models without their profile (the border's colour and the legend say it), shorter markers. */
  narrow: boolean;
}

/** A box: in its colour while a job is in it (`lit`), grey while it is idle, so the eye goes to where work is. */
function box(id: string, title: string, border: Role, lines: Span[][], w: number, lit = false): Box {
  return { id, x: 0, y: 0, w, h: Math.max(lines.length, 1) + 2, title, border: lit ? border : 'muted', lit, lines };
}

function agentStageBox(c: Ctx, stage: 'intake' | 'spec' | 'build'): Box {
  const { config, now } = c.input;
  const profile = config.stages[stage].agent;
  const jobs = c.byStage(stage);
  const usual = usualTime(c.input.entries, stage);
  const markers = jobs.map((j) => agentMarker(j, c.running.find((a) => a.issue === j.issue && a.stage === stage), now, profile, c.narrow, c.input.tick, usual, undefined, c.ref));
  return box(stage, stage, `p:${profile}`, [[profileSpan(config, profile, c.narrow)], ...capped(markers)], c.bw, markers.length > 0);
}

function personMarkers(jobs: Job[], now: number, since: Map<number, string>, ref: (n: number) => string): Span[][] {
  return jobs.map((j) => [
    { text: ref(j.issue), role: 'bold' as Role },
    { text: ` ${age(since.get(j.issue) ?? null, now)}`, role: 'muted' as Role },
  ]);
}

/** A job waiting in the side lane: what unblocks it first, so a long reason is what gets cut. */
function waitMarker(j: Job, ref: (n: number) => string): Span[] {
  const unblock = j.stage === 'needs-info' ? 'answer, card to ready' : `werk resume ${j.issue}`;
  return [{ text: ref(j.issue), role: 'bold' }, { text: ` ${unblock}`, role: 'text' }, ...(j.reason ? [{ text: ` · ${j.reason}`, role: 'muted' as Role }] : [])];
}

function gateBox(c: Ctx): Box {
  const { entries, now } = c.input;
  const runs = entries.filter((e) => e.kind === 'gate');
  const pass = runs.filter((e) => e.kind === 'gate' && e.pass).length;
  const jobs = c.byStage('gate');
  const markers = jobs.map((j): Span[] => {
    const a = c.running.find((x) => x.issue === j.issue && x.stage === 'gate');
    return a ? [{ text: c.ref(j.issue), role: 'bold' }, { text: ` ${spin(c.input.tick)} running ${age(a.started, now)}`, role: 'text' }] : [{ text: c.ref(j.issue), role: 'bold' }, { text: ' ◌ queued', role: 'muted' }];
  });
  // The last runs, oldest first, as many as fit beside the totals; the command is in the box's dialog.
  const totals = c.narrow ? ` ${pass}/${runs.length}` : ` ${pass}/${runs.length} passed`;
  const marks = runs.slice(-Math.max(1, c.bw - 4 - totals.length)).map((e): Span => (e.kind === 'gate' && e.pass ? { text: '✓', role: 'ok' } : { text: '✗', role: 'bad' }));
  // werk runs the gate: cyan while a job is in it, as werk's rows are on the dashboard.
  return box('gate', 'gate', 'werk', [runs.length ? [...marks, { text: totals, role: 'muted' }] : [{ text: 'no runs yet', role: 'muted' }], ...capped(markers)], c.bw, markers.length > 0);
}

function reviewerBoxes(c: Ctx): Box[] {
  const { config, now } = c.input;
  const inReview = c.byStage('review');
  const usual = usualTime(c.input.entries, 'review');
  return config.reviewers.map((r) => {
    const markers: Span[][] = [];
    for (const j of inReview) {
      const pending = (j.review.pending ?? []).includes(r.name);
      if (!pending) continue;
      const a = c.running.find((x) => x.issue === j.issue && x.stage === 'review' && x.reviewer === r.name);
      if (a) {
        markers.push(agentMarker(j, a, now, a.profile ?? r.agent ?? '', c.narrow, c.input.tick, usual, r.check !== undefined ? 'werk' : undefined, c.ref));
        continue;
      }
      // Reported in this round: a valid report since the job entered review.
      const entered = c.input.entries.findLast((e) => e.issue === j.issue && e.kind === 'transition')?.at ?? '';
      const reported = c.input.entries.some((e) => e.issue === j.issue && e.kind === 'report' && e.valid && e.reviewer === r.name && e.at >= entered);
      const failed = (j.review.failed ?? []).includes(r.name);
      markers.push([{ text: c.ref(j.issue), role: 'bold' }, failed ? { text: ' ✗ failed', role: 'bad' } : reported ? { text: ' ✓ reported', role: 'ok' } : { text: ' ◌ queued', role: 'muted' }]);
    }
    // What runs it and, for an advisory one, that it never blocks; when it runs is in the box's dialog.
    const advisory = r.mode === 'advisory' ? [[{ text: 'advisory', role: 'muted' as Role }]] : [];
    if (r.check !== undefined) return box(`review:${r.name}`, c.narrow ? r.name : `review ${r.name}`, 'werk', [[{ text: shortCommand(r.check), role: 'werk' }], ...advisory, ...capped(markers)], c.bw, markers.length > 0);
    // A high-risk job runs the reviewer on its other profile: name and colour the box by the profile of the round.
    const job = inReview.find((j) => (j.review.pending ?? []).includes(r.name));
    const profile = job ? reviewerProfile(r, job.intake) : r.agent!;
    return box(`review:${r.name}`, c.narrow ? r.name : `review ${r.name}`, `p:${profile}`, [[profileSpan(config, profile, c.narrow)], ...advisory, ...capped(markers)], c.bw, markers.length > 0);
  });
}

function mergeBox(c: Ctx): Box {
  const { config, entries, now } = c.input;
  const policy = { never: 'a person merges', 'low-risk': 'werk: low risk', always: 'werk merges' }[config.merge.auto];
  const since = new Map<number, string>();
  for (const e of entries.filter(isIssueEntry)) if (e.kind === 'transition') since.set(e.issue, e.at);
  const markers = c.byStage('ready-to-merge').map((j): Span[] => {
    const checks = entries.findLast((e) => e.issue === j.issue && e.kind === 'checks');
    const state = checks?.kind === 'checks' ? checks.state : null;
    // What it waits on, then for how long, in the dashboard's words: its CI checks while werk may merge it, else you.
    const waits: Span = !werkMerges(j, config) ? { text: ' ◌ you', role: 'you' } : { text: ` ${{ passing: '✓ pass', failing: '✗ fail', pending: '◌ wait' }[state ?? 'pending']}`, role: state === 'passing' ? 'ok' : state === 'failing' ? 'bad' : 'warn' };
    return [{ text: c.ref(j.issue), role: 'bold' }, waits, ...(c.narrow ? [] : [{ text: ` ${age(since.get(j.issue) ?? null, now)}`, role: 'muted' as Role }])];
  });
  // Cyan while werk is to merge a PR here, magenta while one waits on you, as on the dashboard.
  const here = c.byStage('ready-to-merge');
  return box('merge', 'merge', here.some((j) => !werkMerges(j, config)) ? 'you' : 'werk', [[{ text: policy }], ...capped(markers)], c.bw, markers.length > 0);
}

function boardBox(c: Ctx): Box {
  const s = c.input.config.source;
  return box('board', 'board', 'muted', [[{ text: s.kind === 'github-project' ? `${s.owner}/#${s.number}` : s.kind === 'files' ? 'files .werk/issues' : `fixture ${s.dir}` }]], c.bw);
}

// ── layout ─────────────────────────────────────────────────────────────────

/** A node of the flow: a stage box, or the reviewers stacked between two rails. */
type FlowNode = { kind: 'box'; box: Box } | { kind: 'group'; boxes: Box[]; x: number; y: number; w: number; h: number };

const GAP = 3; // "──▶"
/** Columns from a card's edge to its title and content; card.ts draws the dashboard's cards with it. */
export const PAD = 3;
/** The grid's first box: a column further in than the card's text, so a reviewer group's rail keeps off the title's column. */
const GRID_X = PAD + 1;

function nodeHeight(n: FlowNode): number {
  return n.kind === 'box' ? n.box.h : n.h;
}

function place(n: FlowNode, x: number, y: number): void {
  if (n.kind === 'box') {
    n.box.x = x;
    n.box.y = y;
    return;
  }
  n.x = x;
  n.y = y;
  let ry = y;
  for (const b of n.boxes) {
    b.x = x + 2;
    b.y = ry;
    ry += b.h;
  }
}

/** Where arrows leave and enter a node. */
function ports(n: FlowNode) {
  if (n.kind === 'box') {
    const b = n.box;
    return { outRight: [b.x + b.w, b.y + 1] as [number, number], inLeft: [b.x - 1, b.y + 1] as [number, number], inArrow: true, bottom: [b.x + Math.floor(b.w / 2), b.y + b.h] as [number, number], top: [b.x + 2, b.y - 1] as [number, number], topArrow: true };
  }
  const outX = n.x + n.w - 1;
  const first = n.boxes[0]!;
  const last = n.boxes.at(-1)!;
  return {
    outRight: [outX, first.y + 1] as [number, number],
    inLeft: [n.x, first.y + 1] as [number, number],
    inArrow: false,
    bottom: [outX, last.y + 1] as [number, number],
    top: [n.x, first.y + 1] as [number, number],
    topArrow: false,
  };
}

function nodeBoxes(n: FlowNode): Box[] {
  return n.kind === 'box' ? [n.box] : n.boxes;
}

/** From a box of a node to the node's port `to`: nothing for a box, along the group's right rail for a group. */
function exitPoints(n: FlowNode, b: Box, to: [number, number]): [number, number][] {
  if (n.kind === 'box') return [];
  const outX = n.x + n.w - 1;
  return [[b.x + b.w, b.y + 1], [outX, b.y + 1], [outX, to[1]]];
}

/** From the node's port `from` into a box of it: nothing for a box, down the group's left rail for a group. */
function entryPoints(n: FlowNode, b: Box, from: [number, number]): [number, number][] {
  if (n.kind === 'box') return [];
  return [[n.x, from[1]], [n.x, b.y + 1], [b.x - 1, b.y + 1]];
}

function groupPaths(n: Extract<FlowNode, { kind: 'group' }>): Path[] {
  const paths: Path[] = [];
  const first = n.boxes[0]!;
  const last = n.boxes.at(-1)!;
  const inX = n.x;
  const outX = n.x + n.w - 1;
  if (n.boxes.length > 1) {
    paths.push({ points: [[inX, first.y + 1], [inX, last.y + 1]], arrow: false });
    paths.push({ points: [[outX, first.y + 1], [outX, last.y + 1]], arrow: false });
  }
  for (const b of n.boxes) {
    paths.push({ points: [[inX, b.y + 1], [b.x - 1, b.y + 1]], arrow: true });
    paths.push({ points: [[b.x + b.w, b.y + 1], [outX, b.y + 1]], arrow: false });
  }
  return paths;
}

export function layout(input: FactoryInput): Diagram {
  const { config, jobs, entries, width, now } = input;
  const W = Math.max(60, width);
  const bw = W >= 118 ? 21 : W >= 100 ? 20 : 18;
  const running = runningAgents(entries, input.live);
  const c: Ctx = { input, running, byStage: (s) => jobs.filter((j) => j.stage === s), bw, narrow: bw < 20, ref: (n) => issueRef(config.source, n) };
  const since = new Map<number, string>();
  for (const e of entries.filter(isIssueEntry)) if (e.kind === 'transition') since.set(e.issue, e.at);

  const nodes: FlowNode[] = [{ kind: 'box', box: boardBox(c) }, { kind: 'box', box: agentStageBox(c, 'intake') }, { kind: 'box', box: agentStageBox(c, 'spec') }];
  if (config.spec.approval === 'human') {
    const m = personMarkers(c.byStage('spec-review'), now, since, c.ref);
    nodes.push({ kind: 'box', box: box('spec-review', 'spec review', m.length ? 'you' : 'muted', [[{ text: 'a person approves' }], ...capped(m)], bw, m.length > 0) });
  }
  nodes.push({ kind: 'box', box: agentStageBox(c, 'build') }, { kind: 'box', box: gateBox(c) });
  const reviewers = reviewerBoxes(c);
  nodes.push({ kind: 'group', boxes: reviewers, x: 0, y: 0, w: bw + 4, h: reviewers.reduce((n, b) => n + b.h, 0) });
  nodes.push({ kind: 'box', box: mergeBox(c) });
  const done = c.byStage('done').length;
  const rejected = c.byStage('rejected').length;
  nodes.push({ kind: 'box', box: box('done', 'done', 'muted', [[{ text: `done ${done}`, role: done ? 'ok' : 'muted' }], [{ text: `rejected ${rejected}`, role: 'muted' }]], bw) });

  // A grid, as CI pipeline graphs draw stages: the nodes split evenly over the rows, every node in a column
  // cell bw + 4 wide (a box two in, the reviewer group's rails on the cell's edges), the columns spread so
  // the first box starts at GRID_X and the last row's last box ends as far from the right edge. So the
  // columns line up from row to row, the connectors between them are all one length, and the rows end level.
  const cellW = bw + 4;
  const minPitch = cellW + GAP - 2;
  const span = W - 2 * GRID_X - bw; // from the first box's left edge to the last box's, as far in from each border
  let perRow = Math.max(1, Math.min(nodes.length, Math.floor(span / minPitch) + 1));
  perRow = Math.ceil(nodes.length / Math.ceil(nodes.length / perRow));
  const pitch = perRow > 1 ? Math.min(Math.floor(span / (perRow - 1)), minPitch + 8) : 0;
  const paths: Path[] = [];
  const links: Link[] = [];
  /** A link for every box of `from` to every box of `to`, through the connector `via`. */
  const link = (from: FlowNode, to: FlowNode, via: [number, number][]) => {
    for (const a of nodeBoxes(from)) for (const b of nodeBoxes(to)) links.push({ from: a.id, to: b.id, points: [...exitPoints(from, a, via[0]!), ...via, ...entryPoints(to, b, via.at(-1)!)] });
  };
  let y = 3; // under the card's blank top row, its title and a blank row
  let rowBottom = y;
  let prev: FlowNode | null = null;
  nodes.forEach((n, i) => {
    const col = i % perRow;
    const cx = col * pitch;
    const nx = n.kind === 'box' ? cx + GRID_X : cx + GRID_X - 2;
    if (i > 0 && col === 0) {
      // Wrap: down from the last node, left along a gap row, down into the next.
      const nextY = rowBottom + 4;
      place(n, nx, nextY);
      const from = ports(prev!).bottom;
      const to = ports(n).top;
      paths.push({ points: [from, [from[0], rowBottom + 2], [to[0], rowBottom + 2], to], arrow: ports(n).topArrow });
      link(prev!, n, [from, [from[0], rowBottom + 2], [to[0], rowBottom + 2], to]);
      y = nextY;
      rowBottom = y + nodeHeight(n) - 1;
    } else {
      place(n, nx, y);
      if (prev) {
        const p = ports(n);
        paths.push({ points: [ports(prev).outRight, p.inLeft], arrow: p.inArrow });
        link(prev, n, [ports(prev).outRight, p.inLeft]);
      }
      rowBottom = Math.max(rowBottom, y + nodeHeight(n) - 1);
    }
    if (n.kind === 'group') paths.push(...groupPaths(n));
    prev = n;
  });
  const left = GRID_X;

  // The side lane: where a job waits for a person, outside the flow, as wide as the grid. Each job says what
  // unblocks it; how to answer is in the box's dialog. With nobody waiting, one quiet line.
  const labels: Label[] = [];
  const sy = rowBottom + 2;
  const waiting = [...c.byStage('needs-info'), ...c.byStage('needs-human')];
  const boxes: Box[] = [];
  for (const n of nodes) boxes.push(...(n.kind === 'box' ? [n.box] : n.boxes));
  let contentBottom: number;
  if (waiting.length) {
    const you = box('needs-you', 'waiting on you', 'you', capped(waiting.map((j) => waitMarker(j, c.ref))), (perRow - 1) * pitch + bw, true);
    you.x = left;
    you.y = sy;
    boxes.push(you);
    contentBottom = you.y + you.h;
  } else {
    labels.push({ x: left, y: sy, spans: [{ text: 'nothing waits on you', role: 'muted' }] });
    contentBottom = sy + 1;
  }

  // The pipeline's card: its title says the driver and how many jobs run at once, the legend of profile
  // colours sits against the right edge. It ends with its content.
  const frameH = contentBottom;
  const frame = box('frame', 'Pipeline', 'muted', [], W);
  frame.card = true;
  const profiles = legendProfiles(config);
  frame.detail = [{ text: `/werk · concurrency ${config.concurrency}`, role: 'muted' }];
  // Where the legend with models does not fit beside the title, it names the profiles only: the boxes name the models.
  const legendW = (models: boolean) => profiles.reduce((n, p) => n + 5 + p.length + (models ? 1 + profileWhat(config, p).length : 0), 0) - 2;
  const withModels = 'Pipeline '.length + frame.detail[0]!.text.length + 2 + legendW(true) <= W - 2 * PAD;
  frame.right = profiles.flatMap((p, i): Span[] => [{ text: `${i ? '   ' : ' '}■ `, role: `p:${p}` }, { text: p, role: `p:${p}` }, ...(withModels ? [{ text: ` ${profileWhat(config, p)}`, role: 'muted' as Role }] : [])]);
  frame.h = frameH;

  // Under the pipeline: the log's card, its blank top row between them.
  const ly = frameH;
  const n = input.logLines ?? 5;
  const tail = entries.slice(-n);
  const profileOf = (e: JournalEntry): Role => {
    if (e.kind === 'check' || (e.kind === 'started' && e.stage === 'review' && config.reviewers.find((r) => r.name === e.reviewer)?.check !== undefined)) return 'werk';
    if (e.kind === 'started' && e.profile) return `p:${e.profile}`;
    if (e.kind === 'report') {
      const s = entries.findLast((x) => x.kind === 'started' && x.issue === e.issue && x.stage === e.stage && x.reviewer === e.reviewer);
      return s?.kind === 'started' && s.profile ? `p:${s.profile}` : 'text';
    }
    return e.kind === 'transition' ? 'text' : 'muted';
  };
  const log = box('log', 'Log', 'muted', tail.length ? tail.map((e) => logSpans(describe(e, config.source).slice(11), profileOf(e))) : [[{ text: 'no journal entries yet', role: 'muted' }]], W);
  log.x = 0;
  log.y = ly;
  log.card = true;
  log.h = log.lines.length + 2;

  const columns = Array.from({ length: perRow }, (_, i) => ({ x: i * pitch + GRID_X, w: bw }));
  return { width: W, height: log.y + log.h, boxes: [frame, ...boxes, log], paths, links, labels, profiles, columns };
}

/** A log line as spans: the time muted, the issue in the accent, the profile's name in its colour, outcomes in theirs. */
export function logSpans(line: string, profile: Role): Span[] {
  const m = /^(\S+)(\s+)(#\d+)(\s+)(.*)$/.exec(line);
  if (!m) return [{ text: line }];
  const [, time, gap1, issue, gap2, rest] = m as unknown as string[];
  const spans: Span[] = [{ text: time!, role: 'muted' }, { text: gap1! }, { text: issue!, role: 'issue' }, { text: gap2! }];
  const outcome = /→ done\b|\bpass(ed)?\b|auto-merge|\bfail(ed|ing)?\b|\binvalid\b|→ rejected|→ (needs-\w+|spec-review|ready-to-merge)|\bprofile \S+?(?=,|$)/g;
  let at = 0;
  for (const o of rest!.matchAll(outcome)) {
    if (o.index > at) spans.push({ text: rest!.slice(at, o.index), ...(profile === 'werk' ? { role: profile } : {}) });
    const t = o[0];
    const role: Role = t.startsWith('profile') ? profile : /fail|invalid|rejected/.test(t) ? 'bad' : /^→ (needs|spec|ready)/.test(t) ? 'you' : 'ok';
    spans.push({ text: t, role });
    at = o.index + t.length;
  }
  if (at < rest!.length) spans.push({ text: rest!.slice(at), ...(profile === 'werk' ? { role: profile } : {}) });
  return spans;
}

// ── raster ─────────────────────────────────────────────────────────────────

export interface Raster {
  width: number;
  height: number;
  chars: string[][];
  roles: Role[][];
  /** Cells drawn bold: the borders and titles of lit boxes. */
  bold: boolean[][];
  profiles: string[];
}

const N = 1;
const E = 2;
const S = 4;
const Wb = 8;
const LINE: Record<number, string> = {
  [E]: '─', [Wb]: '─', [E | Wb]: '─', [N]: '│', [S]: '│', [N | S]: '│',
  [E | S]: '┌', [Wb | S]: '┐', [N | E]: '└', [N | Wb]: '┘',
  [N | S | E]: '├', [N | S | Wb]: '┤', [E | Wb | S]: '┬', [E | Wb | N]: '┴', [N | E | S | Wb]: '┼',
};

function charWidth(s: string): number {
  return [...s].length;
}

export function rasterize(d: Diagram): Raster {
  const chars = Array.from({ length: d.height }, () => Array<string>(d.width).fill(' '));
  const roles = Array.from({ length: d.height }, () => Array<Role>(d.width).fill(''));
  const bold = Array.from({ length: d.height }, () => Array<boolean>(d.width).fill(false));
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < d.width && y < d.height;
  const put = (x: number, y: number, ch: string, role: Role, b = false) => {
    if (!inside(x, y)) return;
    chars[y]![x] = ch;
    roles[y]![x] = role;
    bold[y]![x] = b;
  };
  const write = (x: number, y: number, spans: Span[], max: number) => {
    let at = x;
    for (const s of spans) {
      for (const ch of s.text) {
        if (at >= x + max) return;
        put(at++, y, ch, s.role ?? 'text');
      }
    }
  };

  // Connectors: direction bits per cell, so crossings and junctions draw as one character.
  const mask = Array.from({ length: d.height }, () => Array<number>(d.width).fill(0));
  const heads: [number, number, string][] = [];
  for (const p of d.paths) {
    for (let i = 1; i < p.points.length; i++) {
      const [x1, y1] = p.points[i - 1]!;
      const [x2, y2] = p.points[i]!;
      if (y1 === y2) {
        const [a, b] = x1 < x2 ? [x1, x2] : [x2, x1];
        for (let x = a; x <= b; x++) if (inside(x, y1)) mask[y1]![x]! |= (x > a ? Wb : 0) | (x < b ? E : 0);
      } else {
        const [a, b] = y1 < y2 ? [y1, y2] : [y2, y1];
        for (let y = a; y <= b; y++) if (inside(x1, y)) mask[y]![x1]! |= (y > a ? N : 0) | (y < b ? S : 0);
      }
    }
    if (p.arrow && p.points.length > 1) {
      const [x1, y1] = p.points.at(-2)!;
      const [x2, y2] = p.points.at(-1)!;
      heads.push([x2, y2, x2 > x1 ? '▶' : x2 < x1 ? '◀' : y2 > y1 ? '▼' : '▲']);
    }
  }
  const drawCard = (b: Box) => {
    const inner = b.w - 2 * PAD;
    let tx = b.x + PAD;
    for (const ch of b.title) put(tx++, b.y + 1, ch, b.lit ? 'lit' : 'title', true);
    if (b.detail) write(tx + 1, b.y + 1, b.detail, inner - (tx + 1 - b.x - PAD));
    if (b.right) {
      const w = b.right.reduce((n, s) => n + charWidth(s.text), 0);
      write(b.x + b.w - PAD - w, b.y + 1, b.right, w);
    }
    b.lines.forEach((spans, i) => write(b.x + PAD, b.y + 2 + i, spans, inner));
  };
  const drawBox = (b: Box) => {
    if (b.card) return drawCard(b);
    const r = b.x + b.w - 1;
    const btm = b.y + b.h - 1;
    put(b.x, b.y, '╭', b.border, b.lit);
    put(r, b.y, '╮', b.border, b.lit);
    put(b.x, btm, '╰', b.border, b.lit);
    put(r, btm, '╯', b.border, b.lit);
    for (let x = b.x + 1; x < r; x++) {
      put(x, b.y, '─', b.border, b.lit);
      put(x, btm, '─', b.border, b.lit);
    }
    for (let y = b.y + 1; y < btm; y++) {
      put(b.x, y, '│', b.border, b.lit);
      put(r, y, '│', b.border, b.lit);
      for (let x = b.x + 1; x < r; x++) put(x, y, ' ', '');
    }
    const title = ` ${b.title} `;
    const room = b.w - 4;
    const shown = charWidth(title) > room ? `${[...title].slice(0, room - 2).join('')}… ` : title;
    let tx = b.x + 2;
    for (const ch of shown) put(tx++, b.y, ch, b.lit ? (b.border === 'muted' ? 'lit' : b.border) : 'title', true);
    b.lines.forEach((spans, i) => {
      if (b.y + 1 + i >= btm) return;
      const text = spans.map((s) => s.text).join('');
      const max = b.w - 4;
      if (charWidth(text) > max) {
        // Cut the last span that overflows, with an ellipsis.
        const cut: Span[] = [];
        let left = max - 1;
        for (const s of spans) {
          if (left <= 0) break;
          const part = [...s.text].slice(0, left).join('');
          cut.push({ ...s, text: part });
          left -= charWidth(part);
        }
        cut.push({ text: '…', role: 'muted' });
        write(b.x + 2, b.y + 1 + i, cut, max);
      } else write(b.x + 2, b.y + 1 + i, spans, max);
    });
  };
  // The pipeline section first, then connectors, then the boxes over them.
  d.boxes.filter((b) => b.id === 'frame').forEach(drawBox);
  for (let y = 0; y < d.height; y++) for (let x = 0; x < d.width; x++) if (mask[y]![x]) put(x, y, LINE[mask[y]![x]!] ?? '┼', 'line');
  for (const [x, y, ch] of heads) put(x, y, ch, 'line');
  d.boxes.filter((b) => b.id !== 'frame').forEach(drawBox);
  for (const l of d.labels) write(l.x, l.y, l.spans, d.width - l.x - 1);
  return { width: d.width, height: d.height, chars, roles, bold, profiles: d.profiles };
}

export function toText(r: Raster): string {
  return r.chars.map((row) => row.join('').trimEnd()).join('\n');
}
