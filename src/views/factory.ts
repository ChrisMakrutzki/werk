// werk factory: the pipeline drawn from the config, with the live state on top. The layout is computed in
// factory-layout.ts; this module only paints it. Read-only: its keys scroll and quit.

import { type Frame, type Key, runApp, setCell, type StyleInput, text } from 'tui';
import { loadConfig } from '../config.js';
import { makeCtx, resolveRunner } from '../engine.js';
import { Journal } from '../journal.js';
import { StateStore } from '../state.js';
import { type FactoryInput, layout, type Raster, rasterize, type Role, toText } from './factory-layout.js';
import { startLive } from './live.js';
import { ACTOR_STYLE, ANSI, NEON } from './theme.js';
import { busy, type Live, type Snapshot, SPIN_MS } from './model.js';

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
    default:
    case 'alert':
      return { ...ACTOR_STYLE.person, inverse: true };
    case 'issue':
      return { fg: ANSI.accent, bold: true };
      return {};
  }
}

export function factoryInput(snap: Snapshot, live: Live, runner: string, width: number, tick?: number): FactoryInput {
  return { config: snap.config, jobs: snap.jobs, entries: snap.entries, width, now: snap.now, runner, live, tick };
}

/** Paints a raster from `top`, leaving the last row for the keys. */
export function drawRaster(frame: Frame, r: Raster, top: number): void {
  const rows = frame.rect.rows - 1;
  const cache = new Map<string, number>();
  for (let y = 0; y < rows && top + y < r.height; y++) {
    const chars = r.chars[top + y]!;
    for (let x = 0; x < Math.min(r.width, frame.rect.columns); x++) {
      const role = r.roles[top + y]![x]!;
      const bold = r.bold[top + y]![x]!;
      const key = `${role}|${bold}`;
      let id = cache.get(key);
      if (id === undefined) {
        id = frame.styles.style({ ...roleStyle(role, r.profiles, frame), ...(bold ? { bold: true } : {}) });
        cache.set(key, id);
      }
      setCell(frame.cells, x, y, chars[x]!.codePointAt(0)!, id);
    }
  }
  const more = r.height > rows ? ` · ↑↓ scroll (${top + 1}–${Math.min(r.height, top + rows)} of ${r.height})` : '';
  text(frame, 1, rows, `q quit${more}`, frame.theme.muted);
}

export interface FactoryUi {
  top: number;
  /** The spinner's tick while agents run, live; undefined draws a dot. */
  tick?: number;
}

export function factoryKeys(key: Key, ui: FactoryUi, height: number, rows: number, quit: () => void): boolean {
  const max = Math.max(0, height - (rows - 1));
  if (key.name === 'char' && key.text === 'q' && !key.ctrl) {
    quit();
    return true;
  }
  const step = { up: -1, down: 1, pageup: -(rows - 2), pagedown: rows - 2, home: -Infinity, end: Infinity }[key.name as string];
  if (step === undefined) return false;
  ui.top = Math.min(max, Math.max(0, ui.top + step));
  return true;
}

export async function runFactory(root: string): Promise<number> {
  const ui: FactoryUi = { top: 0 };
  let app: ReturnType<typeof runApp> | undefined;
  const project = startLive(root, () => app?.redraw());
  let last: Raster | undefined;
  app = runApp({
    theme: NEON,
    view: (frame) => {
      last = rasterize(layout(factoryInput(project.snap, project.live, project.runner, frame.rect.columns)));
      drawRaster(frame, last, ui.top);
    },
    keys: (key, frame) =>
      factoryKeys(key, ui, last?.height ?? 0, frame.rect.rows, () => {
        project.stop();
        app!.stop();
      }),
    onSignal: project.stop,
  });
  const code = await app.done();
  project.stop();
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
