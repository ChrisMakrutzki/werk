// Keeps a project's snapshot current for a live view: werk's state and journal on change, the clock every
// second, PR checks and each running agent's last tool call on slow timers (never per frame). Read-only.

import { closeSync, constants, type FSWatcher, fstatSync, openSync, readSync, watch } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { makeCtx, resolveRunner, routineStats } from '../engine.js';
import { driverLive, readDriver } from '../driver.js';
import { Journal } from '../journal.js';
import { StateStore } from '../state.js';
import { lastTool } from '../stream.js';
import { agentKey, emptyLive, type Live, logKey, runningAgents, type Snapshot, snapshot } from './model.js';

const CHECKS_EVERY = 30_000;
const TOOLS_EVERY = 2_000;
const TAIL_BYTES = 8 * 1024;

/** The last 8 KiB of a file, '' when it cannot be read. */
function tailOf(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return '';
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return '';
    const len = Math.min(st.size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, st.size - len);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

export interface LiveProject {
  snap: Snapshot;
  live: Live;
  /** How werk makes worktrees here, e.g. "auto → plain, wt on PATH". */
  runner: string;
  stop(): void;
}

/** `ctx` is a seam for tests; the views pass none. */
export function startLive(root: string, redraw: () => void, ctx = makeCtx(root, loadConfig(root))): LiveProject {
  const config = ctx.config;
  const store = new StateStore(root);
  const journal = new Journal(root);
  const load = () => {
    const driver = readDriver(store);
    return snapshot(root, config, store.all(), journal.read(), Date.now(), driver ? { ...driver, live: driverLive(driver) } : undefined);
  };
  const timers: NodeJS.Timeout[] = [];
  let watcher: FSWatcher | undefined;
  const project: LiveProject = {
    snap: load(),
    live: emptyLive(),
    runner: ctx.runner === 'fixture' ? 'fixture' : resolveRunner(config).why,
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
        project.live.checks.set(j.pr.number, await ctx.proposals.checks(j.pr.number));
      } catch {
        // offline or gh missing: keep the last known
      }
    }
    try {
      const rows = await routineStats(ctx);
      // A failed source lookup (offline, gh missing) never replaces rows: nothing is set until the first success, and the last good rows stay after.
      if (rows.every((r) => r.open !== null)) project.live.routines = rows;
    } catch {
      // keep the last known rows
    }
    redraw();
  };
  const refreshTools = () => {
    const next = new Map<string, string>();
    for (const a of runningAgents(project.snap.entries)) {
      const tool = lastTool(tailOf(store.liveLogFile({ issue: a.issue }, logKey(a.stage, a.reviewer))));
      if (tool !== undefined) next.set(agentKey(a), tool);
    }
    const same = next.size === project.live.lastTool.size && [...next].every(([k, v]) => project.live.lastTool.get(k) === v);
    if (same) return;
    project.live.lastTool = next;
    redraw();
  };
  void refreshChecks();
  timers.push(setInterval(() => void refreshChecks(), CHECKS_EVERY));
  refreshTools();
  timers.push(setInterval(refreshTools, TOOLS_EVERY));
  return project;
}
