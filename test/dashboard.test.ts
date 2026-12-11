// The dashboard rendered off-screen: layout snapshots, row colours, keys. Times print in UTC.
process.env.TZ = 'UTC';

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, it, snapshot } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestApp } from 'tui';
import type { JournalEntry } from '../src/journal.js';
import { type DashActions, dashboardKeys, drawDashboard, drawProjects, type MultiUi, newUi, type ProjectTab, projectsKeys, wrapLogLine } from '../src/views/dashboard.js';
import { emptyLive, palBuilders, runningAgents } from '../src/views/model.js';
import { newJob } from '../src/types.js';
import { fixtureProject } from './views-fixture.js';

// Snapshots live beside the TypeScript sources, not in dist.
snapshot.setResolveSnapshotPath((file) => fileURLToPath(new URL(`../../test/${file!.split('/').pop()!.replace(/\.js$/, '.snapshot')}`, `file://${file}`)));

const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function dashboard(columns = 120, rows = 34) {
  const { snap, live, root } = fixtureProject();
  roots.push(root);
  const model = { snap, live };
  const ui = newUi();
  const calls: string[] = [];
  const actions: DashActions = {
    quit: () => calls.push('quit'),
    openUrl: (u) => calls.push(`open ${u}`),
    goSpace: (t) => calls.push(`go ${t}`),
  };
  const app = createTestApp({ columns, rows, view: (f) => drawDashboard(f, model, ui, actions), keys: (k) => dashboardKeys(k, model, ui, actions) });
  app.settle();
  const press = (...keys: string[]) => {
    for (const k of keys) app.press(k);
    app.settle();
  };
  return { app, ui, calls, press, screen: () => app.screen().join('\n') };
}

describe('dashboard', () => {
  it('renders a job in every stage (120 columns)', (t) => {
    t.assert.snapshot(dashboard().app.screen());
  });

  it('renders at 80 columns', (t) => {
    t.assert.snapshot(dashboard(80, 30).app.screen());
  });

  it('colours each row by who acts next', () => {
    const { app } = dashboard();
    const fg = (label: string) => {
      const at = app.find(label)!;
      return app.cell(at.x, at.y);
    };
    // #10 is the highlighted row and keeps the table's look.
    assert.equal(fg('#13 ').fg, 12, 'an agent: bright blue');
    assert.equal(fg('#14 ').fg, 6, 'werk runs the gate: cyan');
    assert.equal(fg('#16 ').fg, 6, 'werk waits on checks: cyan');
    const person = fg('#12 ');
    assert.equal(person.fg, 5, 'a person: magenta');
    assert.equal(person.bold, true);
  });

  it('underlines the current row of a table without the focus', () => {
    const d = dashboard();
    const cell = (label: string) => {
      const at = d.app.find(label)!;
      return d.app.cell(at.x, at.y);
    };
    d.press('tab');
    assert.equal(d.app.focused(), 'agents/content');
    assert.equal(cell('#10 ').underline, true, 'the jobs table remembers #10');
    assert.equal(cell('#11 ').underline, false);
    assert.equal(cell('#10 ').fg, 12, 'in its actor colour');
  });

  it('turns a spinner for agents at work, not for one that needs you', () => {
    const d = dashboard();
    d.ui.tick = 3;
    d.press('f', 'f'); // draws again with the tick
    assert.match(d.screen(), /#15 +review security +strong · opus +⠸ 2m/);
    assert.match(d.screen(), /#13 +build +strong · opus +12m ◆ needs you/);
  });

  it("fits the agents at 80 columns: the model and pal's mark only", () => {
    const s = dashboard(80, 30).screen();
    assert.match(s, /#13 +build +opus +12m ◆/);
  });

  it('wraps log lines under the text after the issue', () => {
    assert.deepEqual(wrapLogLine('11:59:00  #15  report review (code): valid; waiting for security', 50), [
      '11:59:00  #15  report review (code): valid;',
      '               waiting for security',
    ]);
    assert.deepEqual(wrapLogLine('short', 50), ['short']);
  });

  it('shows running agents with profile, model, time and pal status', () => {
    const s = dashboard().screen();
    assert.match(s, /#13 +build +strong · opus +12m ◆ needs you/);
    assert.match(s, /#15 +review security +strong · opus +2m/);
    assert.doesNotMatch(s, /review code/, 'the code reviewer reported');
  });

  it('Tab moves between the panes', () => {
    const d = dashboard();
    assert.equal(d.app.focused(), 'jobs/content');
    d.press('tab');
    assert.equal(d.app.focused(), 'agents/content');
    d.press('tab');
    assert.equal(d.app.focused(), 'log/viewport');
    d.press('shift+tab');
    assert.equal(d.app.focused(), 'agents/content');
  });

  it('Enter opens the detail; l the full gate log; Esc closes each', () => {
    const d = dashboard();
    d.press('down', 'down', 'down', 'enter');
    let s = d.screen();
    assert.match(s, /#13 Issue 13 in build/);
    assert.match(s, /stage build for 1h25m · gate 1\/3 · review 0\/2/);
    assert.match(s, /pal builder block:abc \(needs you\)/);
    assert.match(s, /── spec ──[\s\S]*Add a toggle\./);
    assert.match(s, /gate log, last 20 lines[\s\S]*gate line 11/);
    d.press('l');
    s = d.screen();
    assert.match(s, /#13 gate log/);
    assert.match(s, /gate line 1\b/);
    d.press('escape');
    assert.match(d.screen(), /── spec ──/, 'back in the detail');
    d.press('escape');
    assert.equal(d.ui.detail, null);
    assert.equal(d.app.focused(), 'jobs/content');
  });

  it('Enter on an agent opens its job', () => {
    const d = dashboard();
    d.press('tab', 'down', 'enter');
    assert.equal(d.ui.detail, 15);
  });

  it('o opens the PR, g jumps to the pal space, q quits; none changes a job', () => {
    const d = dashboard();
    d.press('o');
    assert.match(d.screen(), /#10 has no PR yet/);
    for (let i = 0; i < 5; i++) d.press('down');
    d.press('o');
    assert.deepEqual(d.calls, ['open https://github.com/o/r/pull/105']);
    d.press('up', 'up', 'g');
    assert.deepEqual(d.calls.at(-1), 'go block:abc');
    d.press('q');
    assert.equal(d.calls.at(-1), 'quit');
  });

  it('f shows finished jobs; ? shows the keys', () => {
    const d = dashboard();
    assert.doesNotMatch(d.screen(), /Issue 19 in done/);
    d.press('f');
    assert.match(d.screen(), /Issue 19 in done/);
    assert.match(d.screen(), /Jobs \(with finished\)/);
    d.press('?');
    assert.match(d.screen(), /Row colours: who acts next/);
  });
});

describe('running agents', () => {
  const e = (issue: number, ev: Record<string, unknown>): JournalEntry => ({ at: '2026-12-11T10:00:00Z', issue, ...ev }) as JournalEntry;
  const names = (entries: JournalEntry[]) => runningAgents(entries, emptyLive()).map((a) => `${a.issue} ${a.stage}${a.reviewer ? `/${a.reviewer}` : ''}`);

  it('end at a valid report, the gate result, a transition or a drop', () => {
    const started = (issue: number, stage: string, reviewer?: string) => e(issue, { kind: 'started', stage, reviewer, profile: 'p', model: 'm' });
    assert.deepEqual(
      names([
        started(1, 'build'),
        e(1, { kind: 'report', stage: 'build', valid: false, error: 'x' }),
        started(2, 'review', 'code'),
        started(2, 'review', 'ux'),
        e(2, { kind: 'report', stage: 'review', reviewer: 'code', valid: true }),
        started(3, 'gate'),
        started(4, 'review', 'code'),
        e(4, { kind: 'report', stage: 'review', valid: true }),
        started(5, 'spec'),
        e(5, { kind: 'transition', from: 'spec', to: 'build', event: 'spec' }),
        started(6, 'build'),
        e(6, { kind: 'dropped' }),
      ]),
      ['1 build', '2 review/ux', '3 gate'],
    );
    assert.deepEqual(names([started(3, 'gate'), e(3, { kind: 'gate', pass: true, duration_ms: 1, log: 'l' })]), []);
  });
});

describe('pal builders', () => {
  it('match pal\'s labels in the job\'s worktree, and say needs you', () => {
    const job = { ...newJob(10), stage: 'build' as const, worktree: '/w/10' };
    const got = palBuilders(
      [
        { id: 'b1', label: 'werk-sandbox.feature-add-slugify-#10 / werk #10 build', status: 'blocked', needs_you: true, dir: '/w/10' },
        { id: 'b2', label: 'other / werk #10 build', status: 'working', dir: '/elsewhere' },
        { id: 'b3', label: 'werk #11 build', status: 'working' },
        { id: 'b4', label: 'pal / claude', status: 'idle' },
      ],
      [job],
    );
    assert.deepEqual([...got], [
      [10, { id: 'b1', status: 'needs you' }],
      [11, { id: 'b3', status: 'working' }],
    ]);
  });
});

describe('dashboard across projects', () => {
  it('a tab per project; [ ] and digits switch, keys act on the open one', () => {
    const calls: string[] = [];
    const tab = (name: string, jobs: boolean): ProjectTab => {
      const { snap, live, root } = fixtureProject();
      roots.push(root);
      const model = { snap: { ...snap, project: name, jobs: jobs ? snap.jobs : [] }, live: jobs ? live : emptyLive() };
      return { model, ui: newUi(), actions: { quit: () => calls.push(`quit ${name}`), openUrl: (u) => calls.push(`open ${name} ${u}`), goSpace: () => {} } };
    };
    const tabs = [tab('pal', false), tab('werk-sandbox', true)];
    const multi: MultiUi = { current: 0 };
    const app = createTestApp({ columns: 120, rows: 34, view: (f) => drawProjects(f, tabs, multi), keys: (k) => projectsKeys(k, tabs, multi) });
    app.settle();
    const top = () => app.screen()[0]!;
    assert.match(top(), /1 pal 0.*2 werk-sandbox 9 · needs you/);
    assert.match(app.screen().join('\n'), / werk  pal /);
    assert.match(app.screen().join('\n'), /\[ \] project · tab pane/);
    app.press(']');
    app.settle();
    assert.match(app.screen().join('\n'), / werk  werk-sandbox /);
    assert.match(app.screen().join('\n'), /Issue 13 in build/);
    app.press('1');
    app.settle();
    assert.equal(multi.current, 0);
    app.press('[');
    app.settle();
    assert.equal(multi.current, 1, '[ wraps around');
    app.press('q');
    assert.deepEqual(calls, ['quit werk-sandbox']);
  });
});
