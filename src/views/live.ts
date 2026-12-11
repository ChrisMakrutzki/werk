// Keeps a project's snapshot current for a live view: werk's state and journal on change, the clock every
// second, PR checks and pal's agent status on slow timers (never per frame). Read-only.

import { type FSWatcher, watch } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { makeCtx, resolveRunner } from '../engine.js';
import { run } from '../exec.js';
import { Journal } from '../journal.js';
import { StateStore } from '../state.js';
import { emptyLive, type Live, type PalAgent, palBuilders, type Snapshot, snapshot } from './model.js';

const CHECKS_EVERY = 30_000;
const PAL_EVERY = 5_000;

export interface LiveProject {
  snap: Snapshot;
  live: Live;
  /** How werk runs agents here, e.g. "auto → pal in rex". */
  runner: string;
  stop(): void;
}

export function startLive(root: string, redraw: () => void): LiveProject {
  const config = loadConfig(root);
  const ctx = makeCtx(root, config);
  const store = new StateStore(root);
  const journal = new Journal(root);
  const load = () => snapshot(root, config, store.all(), journal.read());
  const timers: NodeJS.Timeout[] = [];
  let watcher: FSWatcher | undefined;
  const project: LiveProject = {
    snap: load(),
    live: emptyLive(),
    runner: ctx.runner === 'fixture' ? 'fixture' : resolveRunner(config, root).why,
    stop: () => {
      for (const t of timers) clearInterval(t);
      clearTimeout(pending);
      watcher?.close();
    },
  };

  // State and journal changes redraw within a moment; the clock ticks once a second for the ages.
  let pending: NodeJS.Timeout | undefined;
  const reload = () => {
    clearTimeout(pending);
    pending = setTimeout(() => {
      project.snap = load();
      redraw();
    }, 150);
  };
  try {
    watcher = watch(join(root, '.werk'), { recursive: true }, reload);
  } catch {
    timers.push(setInterval(reload, 2000));
  }
  timers.push(
    setInterval(() => {
      project.snap = { ...project.snap, now: Date.now() };
      redraw();
    }, 1000),
  );

  const refreshChecks = async () => {
    for (const j of project.snap.jobs) {
      if (!j.pr || j.stage === 'done' || j.stage === 'rejected') continue;
      try {
        project.live.checks.set(j.pr.number, await ctx.forge.checks(j.pr.number));
      } catch {
        // offline or gh missing: keep the last known
      }
    }
    redraw();
  };
  const refreshPal = async () => {
    try {
      const out = JSON.parse(await run('pal', ['-C', root, 'agent', 'list', '--json'])) as { result: PalAgent[] };
      project.live.pal = palBuilders(out.result, project.snap.jobs);
      redraw();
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
  return project;
}
