// werk factory: the pipeline drawn from the config, with the live state on top. The layout is computed in
// factory-layout.ts; this module only paints it. Read-only: its keys scroll and quit.

import { type Frame, type Key, type Rect, runApp, setCell, type StyleInput, text } from 'tui';
import { loadConfig } from '../config.js';
import { makeCtx, resolveRunner } from '../engine.js';
import { Journal } from '../journal.js';
import { StateStore } from '../state.js';
import { type FactoryInput, layout, type Raster, rasterize, type Role, toText } from './factory-layout.js';
import { type LiveProject, startLive } from './live.js';
import { drawTabBar, type MultiUi, tabKey } from './tabs.js';
import { ACTOR_STYLE, ANSI, NEON } from './theme.js';
import { busy, type Live, MOUSE, type Snapshot, SPIN_MS } from './model.js';

/**
 * Colours for profiles, by their place in the legend: terminal palette entries, so they follow its theme. The
 * bright (in Hot Neon, pastel) tones and bright white, so they don't read as status, which keeps the full tones:
 * green done, red failed, gold pending, magenta you.
 */
const PALETTE = [12, 14, 15, 13, 10, 11, 9, 4, 6] as const;

export function roleStyle(role: Role, profiles: string[], frame: Frame): StyleInput {
  if (role.startsWith('p:')) {
    const i = profiles.indexOf(role.slice(2));
    return { fg: PALETTE[(i < 0 ? 0 : i) % PALETTE.length] };
  }
  switch (role) {
    case 'muted':
    case 'line':
    case 'frame':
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
  let x = area.x + 1;
  keys.forEach(([k, what], i) => {
    if (i) x = text(frame, x, area.y + rows, ' · ', frame.theme.muted);
    x = text(frame, x, area.y + rows, k, frame.theme.primary);
    x = text(frame, x, area.y + rows, ` ${what}`, frame.theme.muted);
  });
}

export interface FactoryUi {
  top: number;
  /** The spinner's tick while agents run, live; undefined draws a dot. */
  tick?: number;
}

const WHEEL_ROWS = 3;

/** Keys for one project's view, and the wheel; `rows` is the height of its area. */
export function factoryKeys(key: Key, ui: FactoryUi, height: number, rows: number, quit: () => void): boolean {
  const max = Math.max(0, height - (rows - 1));
  if (key.name === 'char' && key.text === 'q' && !key.ctrl) {
    quit();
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
  /** The raster last drawn, for scrolling. */
  last?: Raster;
}

/** Draws the current project's factory, under a tab bar when there are several. Returns its area's height. */
export function drawFactories(frame: Frame, tabs: FactoryTab[], multi: MultiUi): number {
  const area = drawTabBar(frame, tabs.map((t) => t.project), multi);
  const t = tabs[multi.current]!;
  t.last = rasterize(layout(factoryInput(t.project.snap, t.project.live, t.project.runner, area.columns, t.ui.tick)));
  t.ui.top = Math.min(t.ui.top, Math.max(0, t.last.height - (area.rows - 1)));
  drawRaster(frame, t.last, t.ui.top, area, tabs.length > 1 ? [['[ ]', 'project']] : []);
  return area.rows;
}

export function factoriesKeys(key: Key, tabs: FactoryTab[], multi: MultiUi, rows: number, quit: () => void): boolean {
  if (tabKey(key, tabs.length, multi)) return true;
  const t = tabs[multi.current]!;
  return factoryKeys(key, t.ui, t.last?.height ?? 0, rows, quit);
}

/** Live factory views for one or more projects, a tab each. */
export async function runFactory(roots: string[]): Promise<number> {
  let app: ReturnType<typeof runApp> | undefined;
  const tabs: FactoryTab[] = roots.map((root) => ({ project: startLive(root, () => app?.redraw()), ui: { top: 0, tick: 0 } }));
  const multi: MultiUi = { current: 0 };
  // The spinner turns only while the open project has an agent at work.
  const spinner = setInterval(() => {
    const t = tabs[multi.current]!;
    if (!busy(t.project.snap, t.project.live)) return;
    t.ui.tick = (t.ui.tick ?? 0) + 1;
    app?.redraw();
  }, SPIN_MS);
  const stopAll = () => {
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
        stopAll();
        app!.stop();
      }),
    onSignal: stopAll,
  });
  const code = await app.done();
  stopAll();
  return code;
}

/** `werk factory --print`: the view once, as plain text, without a terminal. */
export function printFactory(root: string, width: number): string {
  const config = loadConfig(root);
  const ctx = makeCtx(root, config);
  const runner = ctx.runner === 'fixture' ? 'fixture' : resolveRunner(config, root).why;
  const input: FactoryInput = { config, jobs: new StateStore(root).all(), entries: new Journal(root).read(), width, now: Date.now(), runner };
  return toText(rasterize(layout(input)));
}
