// The factory view as data: (config, jobs, journal, width) → boxes and connectors, then a grid of characters
// with a role per cell. Pure: `werk factory --print` writes the characters, the tui view paints the roles,
// and tests read both without a terminal.

import { basename } from 'node:path';
import { type Config, type Reviewer } from '../config.js';
import { firstWord } from '../exec.js';
import type { JournalEntry } from '../journal.js';
import { describe } from '../journal.js';
import { reviewerProfile } from '../routing.js';
import type { Job, Stage } from '../types.js';
import { age, type Live, palStatus, type RunningAgent, runningAgents, spin, usualTime } from './model.js';

/** How a cell is drawn: `p:<profile>` in that profile's colour, `lit` for a reviewer of the current round. */
export type Role = '' | 'text' | 'muted' | 'line' | 'frame' | 'title' | 'lit' | 'ok' | 'bad' | 'warn' | 'you' | 'alert' | 'issue' | 'bold' | 'werk' | `p:${string}`;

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
}

export interface FactoryInput {
  config: Config;
  jobs: Job[];
  entries: JournalEntry[];
  width: number;
  now: number;
  /** How werk runs agents here, e.g. "pal in rex": resolved by the caller, which may ask pal. */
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

function routing(r: Reviewer): string {
  if (r.name === 'code' || r.always) return 'always';
  const parts = [
    ...(r.risk ? [`risk ${r.risk}`] : []),
    ...(r.flags.length ? [`flags ${r.flags.map((f) => f.name).join(', ')}`] : []),
    ...(r.paths.length ? [`paths ${r.paths.join(', ')}`] : []),
    ...(r.labels.length ? [`labels ${r.labels.join(', ')}`] : []),
    ...(r.min_diff_lines !== undefined ? [`diff ≥ ${r.min_diff_lines} lines`] : []),
  ];
  return parts.length ? parts.join(' · ') : 'never (no triggers)';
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

function agentMarker(job: Job, a: RunningAgent | undefined, now: number, profile: string, narrow: boolean, tick?: number, usual?: number | null, as?: Role): Span[] {
  const tone: Role = as ?? `p:${profile}`;
  if (!a) return [{ text: `#${job.issue}`, role: 'bold' }, { text: ' ◌ queued', role: 'muted' }];
  const status = a.status ? palStatus(a.status) : 'running';
  // A builder waiting on a person must read in full, so it goes without its age.
  if (status === 'needs you') return [{ text: `#${job.issue}`, role: 'bold' }, { text: narrow ? ' needs you' : ' ◆ needs you', role: 'you' }];
  if (narrow) return [{ text: `#${job.issue}`, role: 'bold' }, { text: ` ${age(a.started, now)} ${status === 'running' ? '' : status}`.trimEnd(), role: tone }];
  if (usual) {
    // Its run against the stage's usual time, full at twice that: past it gold, past twice it red.
    const ratio = (now - Date.parse(a.started)) / usual;
    return [
      { text: `#${job.issue}`, role: 'bold' },
      { text: ` ${spin(tick)} `, role: tone },
      { text: `${age(a.started, now)} ` },
      { text: textMeter(ratio / 2, 6), role: ratio < 1 ? tone : ratio < 2 ? 'warn' : 'bad' },
    ];
  }
  return [
    { text: `#${job.issue}`, role: 'bold' },
    { text: ` ${age(a.started, now)} ` },
    { text: `${spin(tick)} ${status}`, role: tone },
  ];
}

interface Ctx {
  input: FactoryInput;
  running: RunningAgent[];
  byStage: (s: Stage) => Job[];
  bw: number;
  /** Narrow boxes: models without their profile (the border's colour and the legend say it), shorter markers. */
  narrow: boolean;
}

function box(id: string, title: string, border: Role, lines: Span[][], w: number, lit = false): Box {
  return { id, x: 0, y: 0, w, h: Math.max(lines.length, 1) + 2, title, border, lit, lines };
}

function agentStageBox(c: Ctx, stage: 'intake' | 'spec' | 'build'): Box {
  const { config, now } = c.input;
  const profile = config.stages[stage].agent;
  const jobs = c.byStage(stage);
  const usual = usualTime(c.input.entries, stage);
  const markers = jobs.map((j) => agentMarker(j, c.running.find((a) => a.issue === j.issue && a.stage === stage), now, profile, c.narrow, c.input.tick, usual));
  return box(stage, stage, `p:${profile}`, [[profileSpan(config, profile, c.narrow)], ...capped(markers)], c.bw, markers.length > 0);
}

function personMarkers(jobs: Job[], now: number, since: Map<number, string>): Span[][] {
  return jobs.map((j) => [
    { text: `#${j.issue}`, role: 'bold' as Role },
    { text: ` ${age(since.get(j.issue) ?? null, now)}`, role: 'muted' as Role },
  ]);
}

/** A job waiting in the side lane: what unblocks it first, so a long reason is what gets cut. */
function waitMarker(j: Job): Span[] {
  const unblock = j.stage === 'needs-info' ? 'answer, card to ready' : `werk resume ${j.issue}`;
  return [{ text: `#${j.issue}`, role: 'bold' }, { text: ` ${unblock}`, role: 'text' }, ...(j.reason ? [{ text: ` · ${j.reason}`, role: 'muted' as Role }] : [])];
}

const GATE_MARKS = 6;

function gateBox(c: Ctx): Box {
  const { config, entries, now } = c.input;
  const runs = entries.filter((e) => e.kind === 'gate');
  const pass = runs.filter((e) => e.kind === 'gate' && e.pass).length;
  const jobs = c.byStage('gate');
  const markers = jobs.map((j): Span[] => {
    const a = c.running.find((x) => x.issue === j.issue && x.stage === 'gate');
    return a ? [{ text: `#${j.issue}`, role: 'bold' }, { text: ` ${spin(c.input.tick)} running ${age(a.started, now)}`, role: 'text' }] : [{ text: `#${j.issue}`, role: 'bold' }, { text: ' ◌ queued', role: 'muted' }];
  });
  return box(
    'gate',
    'gate',
    'muted',
    [
      [{ text: shortCommand(config.gate.command), role: 'muted' }],
      runs.length
        ? [
            // The last runs, oldest first, then the totals.
            ...runs.slice(-GATE_MARKS).map((e): Span => (e.kind === 'gate' && e.pass ? { text: '✓', role: 'ok' } : { text: '✗', role: 'bad' })),
            { text: ` ${pass}/${runs.length} passed`, role: 'muted' },
          ]
        : [{ text: 'no runs yet', role: 'muted' }],
      ...capped(markers),
    ],
    c.bw,
    markers.length > 0,
  );
}

function reviewerBoxes(c: Ctx): Box[] {
  const { config, now } = c.input;
  const inReview = c.byStage('review');
  return config.reviewers.map((r) => {
    const markers: Span[][] = [];
    for (const j of inReview) {
      const pending = (j.review.pending ?? []).includes(r.name);
      if (!pending) continue;
      const a = c.running.find((x) => x.issue === j.issue && x.stage === 'review' && x.reviewer === r.name);
      if (a) {
        markers.push(agentMarker(j, a, now, a.profile ?? r.agent ?? '', c.narrow, c.input.tick, null, r.check !== undefined ? 'werk' : undefined));
        continue;
      }
      // Reported in this round: a valid report since the job entered review.
      const entered = c.input.entries.findLast((e) => e.issue === j.issue && e.kind === 'transition')?.at ?? '';
      const reported = c.input.entries.some((e) => e.issue === j.issue && e.kind === 'report' && e.valid && e.reviewer === r.name && e.at >= entered);
      const failed = (j.review.failed ?? []).includes(r.name);
      markers.push([{ text: `#${j.issue}`, role: 'bold' }, failed ? { text: ' ✗ failed', role: 'bad' } : reported ? { text: ' ✓ reported', role: 'ok' } : { text: ' ◌ queued', role: 'muted' }]);
    }
    if (r.check !== undefined) return box(`review:${r.name}`, c.narrow ? r.name : `review ${r.name}`, 'werk', [[{ text: shortCommand(r.check), role: 'werk' }], [{ text: routing(r), role: 'muted' }], ...(r.mode === 'advisory' ? [[{ text: 'advisory', role: 'muted' as Role }]] : []), ...capped(markers)], c.bw, markers.length > 0);
    const high = r.agent_high_risk ? [[{ text: `${c.narrow ? 'high: ' : 'high risk: '}${c.narrow ? profileWhat(config, r.agent_high_risk) : r.agent_high_risk}`, role: `p:${r.agent_high_risk}` as Role }]] : [];
    // A high-risk job runs the reviewer on its other profile: colour the box by the profile of the round.
    const profile = inReview.find((j) => (j.review.pending ?? []).includes(r.name));
    const border = `p:${profile ? reviewerProfile(r, profile.intake) : r.agent}` as Role;
    return box(`review:${r.name}`, c.narrow ? r.name : `review ${r.name}`, border, [[profileSpan(config, r.agent!, c.narrow)], ...high, [{ text: routing(r), role: 'muted' }], ...(r.mode === 'advisory' ? [[{ text: 'advisory', role: 'muted' as Role }]] : []), ...capped(markers)], c.bw, markers.length > 0);
  });
}

function mergeBox(c: Ctx): Box {
  const { config, entries, now } = c.input;
  const policy = { never: 'a person merges', 'low-risk': 'werk: low risk', always: 'werk merges' }[config.merge.auto];
  const sub = config.merge.auto === 'never' ? 'werk waits' : config.merge.auto === 'low-risk' ? 'else a person' : 'once checks pass';
  const since = new Map<number, string>();
  for (const e of entries) if (e.kind === 'transition') since.set(e.issue, e.at);
  const markers = c.byStage('ready-to-merge').map((j): Span[] => {
    const checks = entries.findLast((e) => e.issue === j.issue && e.kind === 'checks');
    const state = checks?.kind === 'checks' ? checks.state : null;
    return [
      { text: `#${j.issue}`, role: 'bold' },
      { text: ` ${age(since.get(j.issue) ?? null, now)}`, role: 'muted' },
      ...(state ? [{ text: ` ${{ passing: '✓', failing: '✗', pending: '◌' }[state]} checks`, role: (state === 'passing' ? 'ok' : state === 'failing' ? 'bad' : 'warn') as Role }] : []),
    ];
  });
  return box('merge', 'merge', 'muted', [[{ text: policy }], [{ text: sub, role: 'muted' }], ...capped(markers)], c.bw, markers.length > 0);
}

function boardBox(c: Ctx): Box {
  const s = c.input.config.source;
  const lines: Span[][] =
    s.kind === 'github-project'
      ? [[{ text: `${s.owner}/#${s.number}` }], [{ text: `"${s.status.ready}" → claimed`, role: 'muted' }]]
      : [[{ text: `fixture ${s.dir}` }], [{ text: 'ready → claimed', role: 'muted' }]];
  return box('board', 'board', 'muted', lines, c.bw);
}

// ── layout ─────────────────────────────────────────────────────────────────

/** `row`: starts a new row (the build lane under the intake lane). */
type FlowNode = ({ kind: 'box'; box: Box } | { kind: 'group'; boxes: Box[]; x: number; y: number; w: number; h: number }) & { row?: boolean };

const GAP = 3; // "──▶"

function nodeWidth(n: FlowNode): number {
  return n.kind === 'box' ? n.box.w : n.w;
}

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
  const c: Ctx = { input, running, byStage: (s) => jobs.filter((j) => j.stage === s), bw, narrow: bw < 20 };
  const since = new Map<number, string>();
  for (const e of entries) if (e.kind === 'transition') since.set(e.issue, e.at);

  const nodes: FlowNode[] = [{ kind: 'box', box: boardBox(c) }, { kind: 'box', box: agentStageBox(c, 'intake') }, { kind: 'box', box: agentStageBox(c, 'spec') }];
  if (config.spec.approval === 'human') {
    const m = personMarkers(c.byStage('spec-review'), now, since);
    nodes.push({ kind: 'box', box: box('spec-review', 'spec review', m.length ? 'you' : 'muted', [[{ text: 'a person approves' }], ...capped(m)], bw, m.length > 0) });
  }
  nodes.push({ kind: 'box', box: agentStageBox(c, 'build'), row: true }, { kind: 'box', box: gateBox(c) });
  const reviewers = reviewerBoxes(c);
  nodes.push({ kind: 'group', boxes: reviewers, x: 0, y: 0, w: bw + 4, h: reviewers.reduce((n, b) => n + b.h, 0) });
  nodes.push({ kind: 'box', box: mergeBox(c) });
  const done = c.byStage('done').length;
  const rejected = c.byStage('rejected').length;
  nodes.push({ kind: 'box', box: box('done', 'done', 'muted', [[{ text: `done ${done}`, role: done ? 'ok' : 'muted' }], [{ text: `rejected ${rejected}`, role: 'muted' }]], 14) });

  // Inside the frame: its border, then a column of padding.
  const left = 2;
  const right = W - 2;
  const paths: Path[] = [];
  const links: Link[] = [];
  /** A link for every box of `from` to every box of `to`, through the connector `via`. */
  const link = (from: FlowNode, to: FlowNode, via: [number, number][]) => {
    for (const a of nodeBoxes(from)) for (const b of nodeBoxes(to)) links.push({ from: a.id, to: b.id, points: [...exitPoints(from, a, via[0]!), ...via, ...entryPoints(to, b, via.at(-1)!)] });
  };
  let x = left;
  let y = 2;
  let row: FlowNode[] = [];
  let rowBottom = y;
  let prev: FlowNode | null = null;
  for (const n of nodes) {
    const nw = nodeWidth(n);
    if (row.length && !n.row && x + GAP + nw > right && n === nodes.at(-1) && prev?.kind === 'box' && prev.box.w >= nw) {
      // The last box (done) that does not fit beside merge goes under it, not onto a row of its own.
      const p = prev.box;
      place(n, p.x, p.y + p.h + 2);
      paths.push({ points: [[p.x + 2, p.y + p.h], [p.x + 2, p.y + p.h + 1]], arrow: true });
      link(prev, n, [[p.x + 2, p.y + p.h], [p.x + 2, p.y + p.h + 1]]);
      rowBottom = Math.max(rowBottom, p.y + p.h + 1 + nodeHeight(n));
    } else if (row.length && (n.row || x + GAP + nw > right)) {
      // Wrap: down from the last node, left along a gap row, down into the next.
      const nextY = rowBottom + 4;
      place(n, left, nextY);
      const from = ports(prev!).bottom;
      const to = ports(n).top;
      paths.push({ points: [from, [from[0], rowBottom + 2], [to[0], rowBottom + 2], to], arrow: ports(n).topArrow });
      link(prev!, n, [from, [from[0], rowBottom + 2], [to[0], rowBottom + 2], to]);
      x = left + nw;
      y = nextY;
      row = [n];
      rowBottom = y + nodeHeight(n) - 1;
    } else {
      const nx = row.length ? x + GAP : x;
      place(n, nx, y);
      if (prev && row.length) {
        const p = ports(n);
        paths.push({ points: [ports(prev).outRight, p.inLeft], arrow: p.inArrow });
        link(prev, n, [ports(prev).outRight, p.inLeft]);
      }
      x = nx + nw;
      row.push(n);
      rowBottom = Math.max(rowBottom, y + nodeHeight(n) - 1);
    }
    if (n.kind === 'group') paths.push(...groupPaths(n));
    prev = n;
  }

  // The side lane: where a job waits for a person, outside the flow. A question goes back to ready once
  // answered on the issue; anything else stuck waits for a fix and `werk resume`.
  const labels: Label[] = [];
  let sy = rowBottom + 2;
  labels.push({ x: left, y: sy, spans: [{ text: 'side lane, a person acts:', role: 'muted' }] });
  sy += 1;
  const waiting = [...c.byStage('needs-info'), ...c.byStage('needs-human')];
  const sideW = Math.min(right - left, 2 * Math.min(Math.max(bw, Math.floor((right - left - GAP) / 2)), 44) + GAP);
  const you = box(
    'needs-you',
    'waiting on you',
    waiting.length ? 'you' : 'muted',
    [[{ text: 'a question to answer, or a fix then werk resume', role: 'muted' }], ...capped(waiting.map(waitMarker))],
    sideW,
    waiting.length > 0,
  );
  you.x = left;
  you.y = sy;
  const contentBottom = you.y + you.h;

  const boxes: Box[] = [];
  for (const n of nodes) boxes.push(...(n.kind === 'box' ? [n.box] : n.boxes));
  boxes.push(you);

  // The frame: the driver and runner around the pipeline.
  const frameH = contentBottom + 1;
  const frame = box('frame', `driver /werk · runner ${input.runner} · concurrency ${config.concurrency}`, 'frame', [], W);
  frame.h = frameH;

  // Under the frame: legend, status line, log strip.
  const profiles = legendProfiles(config);
  let ly = frameH;
  const legend: Span[] = [];
  for (const p of profiles) legend.push({ text: `■ ${p} `, role: `p:${p}` }, { text: `${profileWhat(config, p)}   `, role: 'muted' });
  labels.push({ x: 1, y: ly, spans: legend });
  ly += 1;
  const builders = running.filter((a) => a.stage === 'build').length;
  const reviewing = running.filter((a) => a.stage === 'review').length;
  const checks = jobs.filter((j) => j.stage === 'ready-to-merge' && config.merge.auto !== 'never').length;
  const needsYou = running.filter((a) => a.status && palStatus(a.status) === 'needs you').length;
  const status: [string, number | string, Role][] = [
    ['builders', `${builders}/${config.concurrency}`, builders ? `p:${config.stages.build.agent}` : 'muted'],
    ['reviewers', reviewing, reviewing ? 'lit' : 'muted'],
    ['gate', running.filter((a) => a.stage === 'gate').length, 'muted'],
    ['waiting on checks', checks, checks ? 'warn' : 'muted'],
  ];
  labels.push({
    x: 1,
    y: ly,
    spans: [
      ...status.flatMap(([k, v, role]): Span[] => [{ text: `${k} `, role: 'muted' }, { text: `[${v}]`, role }, { text: '  ' }]),
      needsYou ? { text: ` needs you [${needsYou}] `, role: 'alert' } : { text: 'needs you [0]', role: 'muted' },
    ],
  });
  ly += 1;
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
  const log = box('log', 'log', 'muted', tail.length ? tail.map((e) => logSpans(describe(e).slice(11), profileOf(e))) : [[{ text: 'no journal entries yet', role: 'muted' }]], W);
  log.x = 0;
  log.y = ly;

  return { width: W, height: log.y + log.h, boxes: [frame, ...boxes, log], paths, links, labels, profiles };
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
  const drawBox = (b: Box) => {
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
    for (const ch of shown) put(tx++, b.y, ch, b.lit ? (b.border === 'muted' || b.border === 'frame' ? 'lit' : b.border) : 'title', true);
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
  // The frame first (it clears its inside), then connectors, then the boxes over them.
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
