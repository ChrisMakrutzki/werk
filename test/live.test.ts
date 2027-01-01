// startLive: the dashboard's routine rows stay unset until a refresh reaches the source, and a failed refresh never replaces good rows.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { loadConfig } from '../src/config.js';
import { makeCtx } from '../src/engine.js';
import { routinesLine } from '../src/stats.js';
import { type LiveProject, startLive } from '../src/views/live.js';

const CONFIG = `
concurrency = 1
[agents.fast]
model = "m-fast"
[source]
kind = "fixture"
dir = "fixture"
[gate]
command = "true"
[stages.intake]
agent = "fast"
[stages.spec]
agent = "fast"
[stages.build]
agent = "fast"
[[reviewers]]
name = "code"
agent = "fast"
`;

let root: string;
let project: LiveProject | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-live-'));
  mkdirSync(join(root, '.werk', 'routines'), { recursive: true });
  mkdirSync(join(root, 'fixture', 'issues'), { recursive: true });
  writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
  writeFileSync(join(root, '.werk', 'routines', 'deps.md'), '---\nevery: 7d\ncommand: cat x\n---\n');
  writeFileSync(join(root, 'fixture', 'issues', '1.json'), JSON.stringify({ title: 'Update left-pad', body: '', author: 'werk', labels: [], comments: [], status: null, backlog: true }));
  mock.timers.enable({ apis: ['setInterval'] });
});

afterEach(() => {
  project?.stop();
  project = undefined;
  mock.timers.reset();
  rmSync(root, { recursive: true, force: true });
});

/** A ctx whose `states` throws for the calls named in `failing` (1-based) and otherwise asks the fixture source; `settled` resolves once the latest call is done. */
function setup(failing: number[]) {
  const ctx = makeCtx(root, loadConfig(root));
  ctx.journal.append({ routine: 'deps' }, { kind: 'filed', fp: 'left-pad', number: 1, title: 'Update left-pad' });
  const real = ctx.source.states.bind(ctx.source);
  let calls = 0;
  ctx.source.states = async (ns) => {
    if (failing.includes(++calls)) throw new Error('offline');
    return real(ns);
  };
  return ctx;
}

/** Lets the refresh in flight finish: its awaits are all microtasks or one fixture read. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const opens = (p: LiveProject) => p.live.routines?.map((r) => r.open);

const tick = async () => {
  mock.timers.tick(30_000);
  await flush();
};

describe('startLive routine rows', () => {
  it('leaves them unset after a failed first refresh and sets them when a later one succeeds', async () => {
    let redraws = 0;
    project = startLive(root, () => redraws++, setup([1]));
    await flush();
    assert.equal(project.live.routines, undefined);
    assert.ok(redraws >= 1, 'redrawn after the failed refresh');

    await tick();
    const rows = (project as LiveProject).live.routines;
    assert.ok(rows);
    assert.deepEqual(rows.map((r) => [r.name, r.open]), [['deps', [1]]]);
    assert.match(routinesLine(rows, Date.now()), /\(1 open\)/);
  });

  it('keeps unset through repeated failures', async () => {
    project = startLive(root, () => {}, setup([1, 2]));
    await flush();
    await tick();
    assert.equal(project.live.routines, undefined);
    await tick();
    assert.deepEqual(opens(project), [[1]]);
  });

  it('keeps the last good rows when a later refresh fails', async () => {
    project = startLive(root, () => {}, setup([2]));
    await flush();
    const good = project.live.routines;
    assert.deepEqual(opens(project), [[1]]);
    await tick();
    assert.equal(project.live.routines, good);
  });
});
