// The dashboard rendered off-screen: layout snapshots, row colours, keys. Times print in UTC.
process.env.TZ = 'UTC';

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, it, snapshot } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestApp } from 'tui';
import type { JournalEntry } from '../src/journal.js';
import { type DashActions, dashboardKeys, drawDashboard, drawProjects, FLASH_MS, type MultiUi, newUi, type ProjectTab, projectsKeys, wrapLogLine } from '../src/views/dashboard.js';
import { emptyLive, kpis, MOUSE, runningAgents } from '../src/views/model.js';
import { newJob } from '../src/types.js';
import { fixtureProject } from './views-fixture.js';

// Snapshots live beside the TypeScript sources, not in dist.
// pathToFileURL, not `file://${file}`: a '#' in the checkout path would start the URL fragment.
snapshot.setResolveSnapshotPath((file) => fileURLToPath(new URL(`../../test/${file!.split('/').pop()!.replace(/\.js$/, '.snapshot')}`, pathToFileURL(file!))));

const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function dashboard(columns = 120, rows = 34, driver?: NonNullable<ReturnType<typeof fixtureProject>['snap']['driver']>) {
  const { snap, live, root } = fixtureProject();
  roots.push(root);
  const model = { snap: driver ? { ...snap, driver } : snap, live };
  const ui = newUi();
  const calls: string[] = [];
  const actions: DashActions = {
    quit: () => calls.push('quit'),
    openUrl: (u) => calls.push(`open ${u}`),
  };
  const app = createTestApp({ columns, rows, mouse: MOUSE, view: (f) => drawDashboard(f, model, ui, actions), keys: (k) => dashboardKeys(k, model, ui, actions) });
  app.settle();
  const press = (...keys: string[]) => {
    for (const k of keys) app.press(k);
    app.settle();
  };
  return { app, ui, calls, press, model, screen: () => app.screen().join('\n') };
}

/** The cell where `label` starts. */
function cellAt(app: ReturnType<typeof createTestApp>, label: string, dx = 0) {
  const at = app.find(label)!;
  return app.cell(at.x + dx, at.y);
}

describe('dashboard', () => {
  it('renders a job in every stage (120 columns)', (t) => {
    t.assert.snapshot(dashboard().app.screen());
  });

  it('renders at 80 columns', (t) => {
    t.assert.snapshot(dashboard(80, 30).app.screen());
  });

  it('names the driver in the header while there is a driver lock', () => {
    assert.doesNotMatch(dashboard().app.screen()[0]!, /werk run|session|driver gone/, 'nothing without a lock');
    const lock = { mode: 'run' as const, pid: 123, started: '2026-12-12T10:00:00Z', seen: '2026-12-12T10:05:00Z' };
    assert.match(dashboard(120, 34, { ...lock, live: true }).app.screen()[0]!, /^ werk  sandbox  ▶ werk run /);
    assert.match(dashboard(120, 34, { ...lock, live: false }).app.screen()[0]!, /^ werk  sandbox  driver gone /);
    assert.match(dashboard(120, 34, { ...lock, mode: 'session', live: true }).app.screen()[0]!, /^ werk  sandbox  ▶ session /);
    assert.match(dashboard(120, 34, { ...lock, mode: 'watch', live: true }).app.screen()[0]!, /^ werk  sandbox  ▶ watching /);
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

  it('marks the current row of a table without the focus in its margin', () => {
    const d = dashboard();
    const cell = (label: string) => {
      const at = d.app.find(label)!;
      return d.app.cell(at.x, at.y);
    };
    d.press('tab');
    assert.equal(d.app.focused(), 'agents/content');
    const row = (label: string) => d.app.find(label)!;
    assert.equal(d.app.cell(row('#10 ').x - 1, row('#10 ').y).text, '▸', 'the jobs table remembers #10');
    assert.equal(d.app.cell(row('#11 ').x - 1, row('#11 ').y).text, ' ');
    assert.equal(cell('#10 ').underline, false);
    assert.equal(cell('#10 ').fg, 12, 'in its actor colour');
  });

  it('turns a spinner for agents at work', () => {
    const d = dashboard();
    d.ui.tick = 3;
    d.press('f', 'f'); // draws again with the tick
    assert.match(d.screen(), /#15 +review security +strong · opus +⠸ 2m/);
    assert.match(d.screen(), /#13 +build +strong · opus +⠸ 12m +Bash npm/);
  });

  it('fits the agents at 80 columns: the model only, without the last tool', () => {
    const s = dashboard(80, 30).screen();
    assert.match(s, /#13 +build +opus +12m/);
    assert.doesNotMatch(s, /Last tool|Bash npm/);
  });

  it('wraps log lines under the text after the issue', () => {
    assert.deepEqual(wrapLogLine('11:59:00  #15  report review (code): valid; waiting for security', 50), [
      '11:59:00  #15  report review (code): valid;',
      '               waiting for security',
    ]);
    assert.deepEqual(wrapLogLine('short', 50), ['short']);
  });

  it("shows running agents with profile, model, time and the last tool of their live log", () => {
    const s = dashboard().screen();
    assert.match(s, /Last tool/);
    assert.match(s, /#13 +build +strong · opus +12m +Bash npm/);
    assert.match(s, /#15 +review security +strong · opus +2m/);
    assert.doesNotMatch(s, /review code/, 'the code reviewer reported');
  });

  it('labels a running advisory reviewer', () => {
    const d = dashboard(160);
    d.model.snap.config.reviewers.find((r) => r.name === 'security')!.mode = 'advisory';
    d.press('f', 'f');
    assert.match(d.screen(), /#15 +review security \(advisory\) +strong · opus +\d+m/);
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
    assert.doesNotMatch(s, /pal builder|space /);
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

  it('a click opens a row; the wheel scrolls the pane under the pointer', () => {
    const d = dashboard(120, 34);
    const at = d.app.find('Issue 13 in build')!;
    d.app.click(at.x, at.y);
    d.app.settle();
    assert.equal(d.ui.detail, 13);
    d.press('escape');
    const agent = d.app.find('review security')!;
    d.app.click(agent.x, agent.y);
    d.app.settle();
    assert.equal(d.ui.detail, 15, 'an agent row opens its job');
    d.press('escape');
    assert.equal(d.app.focused(), 'agents/content', 'the click moved the focus');
    const log = d.app.find('Log')!;
    const before = d.screen();
    d.app.wheel(log.x + 2, log.y + 2, 'up');
    d.app.settle();
    assert.notEqual(d.screen(), before, 'the log scrolled back');
    assert.equal(d.app.focused(), 'agents/content', 'the wheel leaves the focus');
  });

  it('Enter on an agent opens its job', () => {
    const d = dashboard();
    d.press('tab', 'down', 'enter');
    assert.equal(d.ui.detail, 15);
  });

  it('o opens the PR and q quits; g is no key; none changes a job', () => {
    const d = dashboard();
    d.press('o');
    assert.match(d.screen(), /#10 has no PR yet/);
    for (let i = 0; i < 5; i++) d.press('down');
    d.press('o');
    assert.deepEqual(d.calls, ['open https://github.com/o/r/pull/105']);
    d.press('up', 'up', 'g');
    assert.deepEqual(d.calls, ['open https://github.com/o/r/pull/105'], 'g does nothing');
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

describe('dashboard extras', () => {
  it('renders the spec in the detail as Markdown', () => {
    const d = dashboard();
    d.press('down', 'down', 'down', 'enter');
    const s = d.screen();
    assert.match(s, /── spec ──[^\n]*\n[^\n]*│ Dark mode {2}/, 'the heading without its #');
    assert.match(s, /• Where: the settings page/);
    assert.doesNotMatch(s, /\*\*|# Dark/, 'no Markdown syntax left');
    assert.equal(cellAt(d.app, 'Where:').bold, true);
  });

  it("measures each agent's run against the stage's usual time", () => {
    const d = dashboard();
    assert.match(d.screen(), /Running Last tool +vs usual/);
    // The bar's first cell, after the agent's columns in the Agents pane.
    const bar = (label: string) => {
      const at = d.app.find(label)!;
      return d.app.cell(d.app.screen()[at.y]!.search(/[█▉▊▋▌▍▎▏░]/), at.y);
    };
    // Build: 12m against a usual 11m, past it; review: 2m against 4m, within it.
    assert.equal(bar('build           strong').fg, 3, 'past the usual time: gold');
    assert.equal(bar('review security').fg, 12, 'within it: blue');
  });

  it('draws the last day of moves in the header, where it fits', () => {
    assert.match(dashboard().app.screen()[0]!, /on you +24h [ ▁▂▃▄▅▆▇█]{12} +● agent/);
    assert.doesNotMatch(dashboard(80, 30).app.screen()[0]!, /24h/);
  });

  it('lights a row for a moment when its job moves', () => {
    const d = dashboard();
    let now = 1000;
    d.ui.clock = () => now;
    d.press('f', 'f'); // seen once
    const job = d.model.snap.jobs.find((j) => j.issue === 14)!;
    job.stage = 'review';
    d.press('f', 'f');
    assert.equal(cellAt(d.app, '#14 ').inverse, true, 'lit');
    assert.equal(cellAt(d.app, '#13 ').inverse, false);
    now += FLASH_MS;
    d.press('f', 'f');
    assert.equal(cellAt(d.app, '#14 ').inverse, false, 'out again');
    assert.equal(d.ui.flash.size, 0);
  });

  it('s shows the stats: time per stage, activity, merges', () => {
    const d = dashboard();
    d.press('s');
    const s = d.screen();
    assert.match(s, /Time per stage/);
    assert.match(s, /build +[█▉▊▋▌▍▎▏░]+ +11m00s · 7 +[█▉▊▋▌▍▎▏░]+ +1\.3M · 7/, 'time and tokens per run');
    assert.match(s, /Tokens +10\.9M · claude-sonnet-5-5 9\.6M · claude-opus-5-5 1\.1M/);
    assert.match(s, /Activity +transitions per 4 hours, last 7 days/);
    assert.match(s, /Merges +14 days .* 7 merged, 3 by werk/);
    assert.match(s, /Jobs +7 done/);
    assert.match(s, /Routines +deps 3d ago, filed 1 \(2 open\); flaky-tests 9d ago, noop; lint never/);
    d.press('escape');
    assert.equal(d.ui.stats, false);
  });

  it('/ filters jobs and log; Enter keeps the filter, Esc clears it', () => {
    const d = dashboard();
    d.press('/');
    d.app.type('review');
    d.app.settle();
    let s = d.screen();
    assert.match(s, /Jobs 2 of 9 · \/review/);
    assert.match(s, /#12 +Issue 12 in spec-review/);
    assert.doesNotMatch(s, /Issue 13 in build/);
    assert.match(s, /Log \d+ of \d+/);
    assert.equal(cellAt(d.app, 'Issue 15 in review', 12).bg, 3, 'matches marked');
    d.press('enter');
    assert.equal(d.ui.filtering, false);
    assert.match(d.screen(), /esc clear \/review/);
    assert.equal(d.app.focused(), 'jobs/content');
    d.press('q');
    assert.equal(d.calls.at(-1), 'quit', 'keys work again');
    d.press('escape');
    assert.equal(d.ui.filter, '');
    assert.match(d.screen(), /Jobs 9/);
  });

  it('builds the footer and the help from one keymap, dropping minor keys when narrow', () => {
    const wide = dashboard();
    assert.match(wide.app.screen().at(-1)!, /l log · \/ filter · s stats · f finished · \? help · q quit/);
    const narrow = dashboard(80, 30);
    assert.match(narrow.app.screen().at(-1)!, /o PR · \/ filter · s stats · \? help · q quit/);
    narrow.press('?');
    assert.match(narrow.screen(), /s +time per stage, activity and merges/);
  });
});

describe('tiles', () => {
  it('count from state and journal, each against the period before', () => {
    const { snap } = fixtureProject();
    const byTitle = Object.fromEntries(kpis(snap).map((k) => [k.title, k]));
    assert.deepEqual([byTitle['In progress']!.big, byTitle['In progress']!.delta], ['9', { text: '▲ 9', good: null }], 'none in progress a day ago');
    assert.equal(byTitle['In progress']!.series.length, 24);
    const lead = byTitle['Lead time']!;
    assert.deepEqual([lead.big, lead.small, lead.delta], ['56', 'm', null], 'no finished job the week before');
    assert.deepEqual([byTitle['Gate pass']!.big, byTitle['Gate pass']!.delta], ['–', null], 'no gate runs journaled');
    assert.match(byTitle['Tokens']!.big + byTitle['Tokens']!.small, /^[\d.]+[kM]?$/);
  });

  it('draw at the top from 40 rows, and in the stats', () => {
    assert.doesNotMatch(dashboard(120, 39).screen(), /In progress jobs/);
    const d = dashboard(120, 44);
    const s = d.app.screen();
    assert.match(s[1]!, /^ *$/, 'a blank row above, no border');
    assert.match(s[2]!, /^ {3}In progress jobs +▲ 9 +Merged today/);
    assert.match(s[4]!, /^ {3}█▀█ .*[⠀-⣿]/, 'the 9 in pixel digits, and its line in braille');
    const small = dashboard(120, 34);
    small.press('s');
    assert.match(small.screen(), / {3}In progress jobs/);
  });

  it('draw digits from half blocks', () => {
    const d = dashboard(120, 44);
    const lines = d.app.screen().slice(4, 7).map((l) => l.slice(3, 6));
    assert.deepEqual(lines, ['█▀█', '▀▀█', '▀▀▀']);
  });
});

describe('running agents', () => {
  const e = (issue: number, ev: Record<string, unknown>): JournalEntry => ({ at: '2026-12-11T10:00:00Z', issue, ...ev }) as JournalEntry;
  const names = (entries: JournalEntry[]) => runningAgents(entries, emptyLive()).map((a) => `${a.issue} ${a.stage}${a.reviewer ? `/${a.reviewer}` : ''}`);

  it('skip a running routine', () => {
    const entries = [e(1, { kind: 'started', stage: 'build' }), { at: '2026-12-11T10:00:00Z', routine: 'deps', kind: 'started', stage: 'routine' } as JournalEntry];
    assert.deepEqual(names(entries), ['1 build']);
  });

  it('end at a valid report, the gate result, a transition, a drop or being left for a person', () => {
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
        started(7, 'build'),
        e(7, { kind: 'abandoned', stage: 'build', error: 'x' }),
        started(8, 'review', 'code'),
        started(8, 'review', 'ux'),
        e(8, { kind: 'abandoned', stage: 'review', reviewer: 'code', error: 'x' }),
      ]),
      ['1 build', '2 review/ux', '3 gate', '8 review/ux'],
    );
    assert.deepEqual(names([started(3, 'gate'), e(3, { kind: 'gate', pass: true, duration_ms: 1, log: 'l' })]), []);
  });

  it('end when an advisory reviewer is reported failed', () => {
    assert.deepEqual(
      names([
        e(9, { kind: 'started', stage: 'review', reviewer: 'perf', profile: 'p', model: 'm' }),
        e(9, { kind: 'report', stage: 'review', reviewer: 'perf', valid: true, failed: true }),
      ]),
      [],
    );
  });
});

describe('dashboard across projects', () => {
  it('a tab per project; [ ] and digits switch, keys act on the open one', () => {
    const calls: string[] = [];
    const tab = (name: string, jobs: boolean): ProjectTab => {
      const { snap, live, root } = fixtureProject();
      roots.push(root);
      const model = { snap: { ...snap, project: name, jobs: jobs ? snap.jobs : [] }, live: jobs ? live : emptyLive() };
      return { model, ui: newUi(), actions: { quit: () => calls.push(`quit ${name}`), openUrl: (u) => calls.push(`open ${name} ${u}`) } };
    };
    const tabs = [tab('pal', false), tab('werk-sandbox', true)];
    const multi: MultiUi = { current: 0 };
    const app = createTestApp({ columns: 120, rows: 34, mouse: MOUSE, view: (f) => drawProjects(f, tabs, multi), keys: (k) => projectsKeys(k, tabs, multi) });
    app.settle();
    const top = () => app.screen()[0]!;
    assert.match(top(), /1 pal 0.*2 werk-sandbox 9 · waiting on you/);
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
    const first = app.find('1 pal')!;
    app.click(first.x + 2, first.y);
    app.settle();
    assert.equal(multi.current, 0, 'a click on a tab opens it');
    app.press(']');
    app.settle();
    app.press('q');
    assert.deepEqual(calls, ['quit werk-sandbox']);
  });
});
