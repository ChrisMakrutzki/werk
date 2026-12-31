// The factory view: layout from config (snapshots of real configs), the live overlay, and its painting.
process.env.TZ = 'UTC';

import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { after, describe, it, snapshot } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'smol-toml';
import { createTestApp } from 'tui';
import { type Config, parseConfig } from '../src/config.js';
import { boxLines, boxOf, drawFactories, drawRaster, factoriesKeys, factoryKeys, type FactoryTab, type FactoryUi, PULSE_MS, roleStyle, route } from '../src/views/factory.js';
import { emptyLive, MOUSE } from '../src/views/model.js';
import type { MultiUi } from '../src/views/tabs.js';
import { NEON } from '../src/views/theme.js';
import { type Box, type Diagram, layout, type Span, rasterize, textMeter, toText } from '../src/views/factory-layout.js';
import { fixtureProject, NOW } from './views-fixture.js';

// pathToFileURL, not `file://${file}`: a '#' in the checkout path would start the URL fragment.
snapshot.setResolveSnapshotPath((file) => fileURLToPath(new URL(`../../test/${file!.split('/').pop()!.replace(/\.js$/, '.snapshot')}`, pathToFileURL(file!))));

const fixture = (name: string): Config => parseConfig(parse(readFileSync(fileURLToPath(new URL(`../../test/fixtures/${name}.toml`, import.meta.url)), 'utf8')));

/** A command profile, human spec approval and four reviewers. */
const custom = (): Config =>
  parseConfig({
    concurrency: 2,
    agents: { fast: { model: 'haiku' }, strong: { model: 'opus' }, codex: { command: 'codex exec --full-auto {prompt_file}' } },
    source: { kind: 'fixture', dir: 'fixture' },
    gate: { command: 'npm test' },
    spec: { approval: 'human' },
    merge: { auto: 'low-risk' },
    stages: { intake: { agent: 'fast' }, spec: { agent: 'strong' }, build: { agent: 'codex' } },
    reviewers: [
      { name: 'code', agent: 'fast', agent_high_risk: 'strong' },
      { name: 'ux', agent: 'strong', flags: ['ui'], paths: ['src/ui/**'] },
      { name: 'security', agent: 'strong', flags: ['security'] },
      { name: 'tests', agent: 'codex', paths: ['**/*.test.ts'] },
    ],
  });

/** The custom config with the tests reviewer advisory. */
const advisory = (): Config => {
  const c = custom();
  c.reviewers.find((r) => r.name === 'tests')!.mode = 'advisory';
  return c;
};

const empty = (config: Config, width: number): Diagram => layout({ config, jobs: [], entries: [], width, now: NOW, runner: 'auto → plain, wt on PATH' });
const text = (d: Diagram) => toText(rasterize(d));
const boxText = (b: Box) => b.lines.map((l) => l.map((s) => s.text).join('')).join('\n');

const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function live(width: number) {
  const { snap, live, root } = fixtureProject();
  roots.push(root);
  return layout({ config: custom(), jobs: snap.jobs, entries: snap.entries, width, now: snap.now, runner: 'auto → plain, wt on PATH', live });
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe('factory layout', () => {
  for (const [name, config] of [['sandbox', () => fixture('sandbox')], ['custom', custom], ['advisory', advisory]] as const) {
    for (const width of [120, 80]) {
      it(`draws the ${name} config at ${width} columns`, (t) => {
        const d = empty(config(), width);
        const out = text(d);
        t.assert.snapshot(out.split('\n'));
        assert.ok(out.split('\n').every((l) => [...l].length <= width), 'fits the width');
        const inner = d.boxes.filter((b) => b.id !== 'frame' && b.id !== 'log');
        for (const a of inner) for (const b of inner) if (a !== b) assert.ok(!overlaps(a, b), `${a.id} overlaps ${b.id}`);
      });
    }
  }

  it('marks an advisory reviewer with its own line, in the wide and the narrow layout', () => {
    for (const width of [120, 80]) {
      const d = empty(advisory(), width);
      const by = (id: string) => d.boxes.find((b) => b.id === id)!;
      assert.match(boxText(by('review:tests')), /\nadvisory/);
      assert.doesNotMatch(boxText(by('review:ux')), /advisory/);
    }
  });

  it('shows an advisory reviewer reported failed as ✗ failed', () => {
    const { snap, live, root } = fixtureProject();
    roots.push(root);
    const config = advisory();
    config.reviewers.find((r) => r.name === 'security')!.mode = 'advisory';
    const jobs = snap.jobs.map((j) => (j.stage === 'review' ? { ...j, review: { ...j.review, failed: ['security'] } } : j));
    const d = layout({ config, jobs, entries: snap.entries.filter((e) => e.kind !== 'started'), width: 120, now: snap.now, runner: 'fixture', live });
    assert.match(boxText(d.boxes.find((b) => b.id === 'review:security')!), /#15 ✗ failed/);
  });

  it('follows the config: spec review, reviewers with routing, command profiles, merge policy', () => {
    const d = empty(custom(), 120);
    const ids = d.boxes.map((b) => b.id);
    assert.ok(ids.includes('spec-review'));
    assert.deepEqual(ids.filter((id) => id.startsWith('review:')), ['review:code', 'review:ux', 'review:security', 'review:tests']);
    const by = (id: string) => d.boxes.find((b) => b.id === id)!;
    assert.match(boxText(by('build')), /codex · codex/);
    assert.equal(by('build').border, 'muted', 'idle: grey');
    assert.equal(live(120).boxes.find((b) => b.id === 'build')!.border, 'p:codex', 'with a job in it: its profile\'s colour');
    // When a reviewer runs and its high-risk profile are its detail, not its box.
    assert.equal(boxText(by('review:code')), 'fast · haiku');
    assert.doesNotMatch(boxText(by('review:ux')), /flags|paths/);
    assert.match(boxText(by('merge')), /werk: low risk/);
    assert.deepEqual(d.profiles, ['fast', 'strong', 'codex']);
    assert.ok(!empty(fixture('sandbox'), 120).boxes.some((b) => b.id === 'spec-review'), 'no spec review without approval = "human"');
    assert.match(text(d), /^ {3}Pipeline \/werk · concurrency 2 +■ fast haiku {3}■ strong opus {3}■ codex codex *$/m, 'the legend against the card\'s right edge');
    assert.match(text(d), /^ {4}nothing waits on you *$/m, 'an empty side lane is one line');
    assert.doesNotMatch(text(d), /^┌─+┐$/m, 'no card border');
  });

  it('overlays the live state: jobs in their boxes, running agents, lit reviewers, counts, log', (t) => {
    const d = live(120);
    t.assert.snapshot(text(d).split('\n'));
    const by = (id: string) => d.boxes.find((b) => b.id === id)!;
    assert.match(boxText(by('intake')), /#10 ◌ queued/);
    assert.match(boxText(by('spec-review')), /#12/);
    assert.match(boxText(by('build')), /#13 ● 12m/);
    assert.match(boxText(by('gate')), /#14 ◌ queued/);
    assert.match(boxText(by('review:code')), /#15 ✓ reported/);
    assert.match(boxText(by('review:security')), /#15 ● 2m/);
    assert.equal(by('review:security').lit, true);
    assert.equal(by('review:ux').lit, false, 'not in this round');
    assert.match(boxText(by('merge')), /^werk: low risk\n#16 ◌ wait 1h10m$/, 'its CI checks, in the dashboard\'s words');
    assert.equal(by('merge').border, 'werk', 'werk merges it: cyan, as werk\'s rows on the dashboard');
    assert.equal(by('gate').border, 'werk');
    assert.match(boxText(by('needs-you')), /#17 answer, card to ready/);
    assert.match(boxText(by('needs-you')), /#18 werk resume 18 · gate failed 3 times/);
    assert.match(boxText(by('done')), /done 1/);
    assert.match(boxText(by('log')), /report review \(code\): valid; waiting for security/);
  });

  it('shows a held job as waiting on you under merge.auto = always, and lists its paths in the dialog', () => {
    const { snap, root } = fixtureProject();
    roots.push(root);
    const c = custom();
    c.merge.auto = 'always';
    const jobs = snap.jobs.map((j) => (j.stage === 'ready-to-merge' ? { ...j, mergeHolds: ['CLAUDE.md', '.werk/config.toml'] } : j));
    const d = layout({ config: c, jobs, entries: snap.entries, width: 120, now: snap.now, runner: 'fixture' });
    const merge = d.boxes.find((b) => b.id === 'merge')!;
    assert.match(boxText(merge), /^werk merges\n#16 ◌ you /);
    assert.equal(merge.border, 'you');
    const lines = boxLines({ ...snap, config: c, jobs } as typeof snap, d, 'merge');
    assert.ok(lines.includes('#16 holds: CLAUDE.md, .werk/config.toml'));
    const free = layout({ config: c, jobs: snap.jobs, entries: snap.entries, width: 120, now: snap.now, runner: 'fixture' });
    assert.equal(free.boxes.find((b) => b.id === 'merge')!.border, 'werk');
  });

  it('narrows at 80 columns: models without profiles, shorter markers', (t) => {
    const d = live(80);
    t.assert.snapshot(text(d).split('\n'));
    const build = d.boxes.find((b) => b.id === 'build')!;
    assert.match(boxText(build), /^codex\n#13 12m$/);
  });
});

describe('factory spinner', () => {
  it('turns for running agents when live, a dot without a tick', () => {
    const { snap, live, root } = fixtureProject();
    roots.push(root);
    const at = (tick?: number) => boxText(layout({ config: custom(), jobs: snap.jobs, entries: snap.entries, width: 120, now: snap.now, runner: 'fixture', live, tick }).boxes.find((b) => b.id === 'review:security')!);
    assert.match(at(), /#15 ● 2m/);
    assert.match(at(0), /#15 ⠋ 2m/);
    assert.match(at(12), /#15 ⠹ 2m/);
  });
});

describe('reviewer triggers', () => {
  const triggers = () =>
    parseConfig({
      agents: { fast: { model: 'haiku' } },
      source: { kind: 'fixture', dir: 'fixture' },
      gate: { command: 'npm test' },
      stages: { intake: { agent: 'fast' }, spec: { agent: 'fast' }, build: { agent: 'fast' } },
      reviewers: [
        { name: 'code', agent: 'fast' },
        { name: 'perf', agent: 'fast', risk: 'high', labels: ['perf'], min_diff_lines: 200 },
        { name: 'all', agent: 'fast', always: true },
        { name: 'none', agent: 'fast' },
      ],
    });
  it('keeps the triggers out of the box: the box names what runs it', () => {
    const d = empty(triggers(), 120);
    for (const id of ['review:perf', 'review:all', 'review:none']) assert.equal(boxText(d.boxes.find((b) => b.id === id)!), 'fast · haiku');
  });
  it('lists them in the box dialog', () => {
    const { snap, root } = fixtureProject();
    roots.push(root);
    const d = empty(triggers(), 120);
    const s = { ...snap, config: triggers() } as typeof snap;
    assert.ok(boxLines(s, d, 'review:perf').includes('runs on risk high, on labels perf, on diffs of 200+ lines'));
    assert.ok(boxLines(s, d, 'review:all').includes('runs always'));
    assert.ok(boxLines(s, d, 'review:none').includes('runs never'));
  });
});

describe('check reviewers', () => {
  const withCheck = () =>
    parseConfig({
      agents: { fast: { model: 'haiku' }, strong: { model: 'opus' } },
      source: { kind: 'fixture', dir: 'fixture' },
      gate: { command: 'npm test', timeout: '20m' },
      stages: { intake: { agent: 'fast' }, spec: { agent: 'fast' }, build: { agent: 'fast' } },
      reviewers: [
        { name: 'code', agent: 'fast' },
        { name: 'a11y', check: '/opt/tools/axe-ci {pr_url}', timeout: '5m', flags: ['ui'] },
      ],
    });
  const by = (d: Diagram, id: string) => d.boxes.find((b) => b.id === id)!;

  it('marks an advisory check reviewer with its own line', () => {
    const config = parseConfig({
      agents: { fast: { model: 'haiku' } },
      source: { kind: 'fixture', dir: 'fixture' },
      gate: { command: 'npm test', timeout: '20m' },
      stages: { intake: { agent: 'fast' }, spec: { agent: 'fast' }, build: { agent: 'fast' } },
      reviewers: [
        { name: 'code', agent: 'fast' },
        { name: 'lint', check: 'npm run lint', mode: 'advisory' },
        { name: 'size', check: 'size-check' },
      ],
    });
    for (const width of [120, 80]) {
      const d = empty(config, width);
      assert.match(boxText(by(d, 'review:lint')), /\nadvisory/);
      assert.doesNotMatch(boxText(by(d, 'review:size')), /advisory/);
    }
  });

  it('draws the command in werk\'s role, adds no legend entry, and routes like any reviewer', () => {
    for (const width of [120, 80]) {
      const b = by(empty(withCheck(), width), 'review:a11y');
      assert.equal(b.border, 'muted', 'idle: grey');
      assert.deepEqual(b.lines[0], [{ text: 'axe-ci {pr_url}', role: 'werk' }]);
      assert.equal(b.lines.length, 1, 'its routing is in its detail');
      assert.ok(!boxText(b).includes('high risk'));
    }
    const d = empty(withCheck(), 120);
    assert.deepEqual(d.profiles, ['fast', 'strong']);
    assert.ok(text(d).includes('axe-ci {pr_url}'));
    assert.equal(roleStyle('werk', d.profiles, { theme: NEON } as never).fg, 6, 'werk cyan, not a palette colour');
  });

  it('the box dialog shows the full command and its timeout', () => {
    const { snap, root } = fixtureProject();
    roots.push(root);
    const c = withCheck();
    const lines = boxLines({ ...snap, config: c } as typeof snap, empty(c, 120), 'review:a11y');
    assert.deepEqual(lines.slice(0, 2), ['check /opt/tools/axe-ci {pr_url}', 'timeout 5m00s']);
    assert.ok(lines.includes('runs on flags ui'));
  });

  it('a running check shows in werk\'s role from its started entry until its check entry', () => {
    const { snap, root } = fixtureProject();
    roots.push(root);
    const c = withCheck();
    const job = { ...snap.jobs.find((j) => j.stage === 'review')!, review: { verdicts: {}, pending: ['code', 'a11y'] } };
    const at = (m: number) => new Date(NOW - m * 60e3).toISOString();
    const started = { at: at(2), issue: job.issue, kind: 'started' as const, stage: 'review' as const, reviewer: 'a11y', command: '/opt/tools/axe-ci {pr_url}' };
    const marker = (entries: typeof snap.entries) => {
      const b = by(layout({ config: c, jobs: [job], entries, width: 120, now: NOW, runner: 'plain' }), 'review:a11y');
      return b.lines.slice(1).flat();
    };
    const running = marker([started]);
    assert.ok(running.some((s) => s.text.includes('2m') || s.text.includes('running')) && running.some((s) => s.role === 'werk'), JSON.stringify(running));
    assert.ok(running.every((s) => !s.role?.startsWith('p:')));
    const done = marker([started, { at: at(1), issue: job.issue, kind: 'check', reviewer: 'a11y', pass: false, duration_ms: 60e3, log: 'x.log', exit_code: 1 }]);
    assert.ok(done.some((s) => s.text.includes('queued')), 'no longer running');
    assert.ok(done.every((s) => s.role !== 'werk'));
  });

  it('the log strip draws a check reviewer\'s started and check lines in werk\'s role', () => {
    const { snap, root } = fixtureProject();
    roots.push(root);
    const at = (m: number) => new Date(NOW - m * 60e3).toISOString();
    const entries = [
      { at: at(2), issue: 15, kind: 'started' as const, stage: 'review' as const, reviewer: 'a11y', command: 'axe-ci {pr_url}' },
      { at: at(1), issue: 15, kind: 'check' as const, reviewer: 'a11y', pass: false, duration_ms: 1200, log: 'x.log', exit_code: 1 },
      { at: at(0), issue: 15, kind: 'started' as const, stage: 'review' as const, reviewer: 'code', profile: 'fast', model: 'haiku' },
    ];
    const d = layout({ config: withCheck(), jobs: snap.jobs, entries, width: 120, now: NOW, runner: 'plain' });
    const [started, check, agent] = by(d, 'log').lines;
    const roles = (line: Span[]) => line.filter((x) => x.text.trim()).map((x) => x.role);
    assert.match(started!.map((x) => x.text).join(''), /started review \(a11y\)/);
    assert.ok(started!.slice(3).some((x) => x.role === 'werk'), JSON.stringify(started));
    assert.match(check!.map((x) => x.text).join(''), /check \(a11y\) failed in 1\.2s/);
    assert.ok(check!.some((x) => x.role === 'werk') && check!.some((x) => x.role === 'bad'), JSON.stringify(check));
    assert.ok(!roles(agent!).includes('werk'), 'an agent reviewer\'s line is not werk\'s');
  });
});

describe('factory view', () => {
  it('paints profile colours on borders and scrolls', () => {
    const d = live(100);
    const r = rasterize(d);
    const ui: FactoryUi = { top: 0 };
    const app = createTestApp({ columns: 100, rows: 30, view: (f) => drawRaster(f, r, ui.top), keys: (k, f) => factoryKeys(k, ui, r.height, f.rect.rows, () => {}) });
    app.settle();
    const build = d.boxes.find((b) => b.id === 'build')!;
    assert.equal(app.cell(build.x, build.y).fg, 10, 'codex, third in the legend: bright green, never white');
    assert.match(app.screen().at(-1)!, /q quit · ↑↓ scroll \(1–29 of \d+\)/);
    app.press('pagedown');
    app.settle();
    assert.equal(ui.top, Math.min(28, r.height - 29));
    app.press('end');
    app.settle();
    assert.equal(ui.top, r.height - 29);
    assert.match(app.screen().join('\n'), /^ {3}Log *$/m);
  });
});

describe('factory across projects', () => {
  it('a tab per project, each with its own scroll; [ ] and digits switch', () => {
    const tab = (name: string, jobs: boolean): FactoryTab => {
      const { snap, live, root } = fixtureProject();
      roots.push(root);
      return { project: { snap: { ...snap, project: name, jobs: jobs ? snap.jobs : [] }, live: jobs ? live : emptyLive(), runner: 'fixture', stop: () => {} }, ui: { top: 0 } };
    };
    const tabs = [tab('pal', false), tab('werk-sandbox', true)];
    const multi: MultiUi = { current: 0 };
    let quit = 0;
    let rows = 0;
    const app = createTestApp({
      columns: 100,
      rows: 30,
      theme: NEON,
      mouse: MOUSE,
      view: (f) => {
        rows = drawFactories(f, tabs, multi);
      },
      keys: (k) => factoriesKeys(k, tabs, multi, rows, () => quit++),
    });
    app.settle();
    const screen = () => app.screen().join('\n');
    assert.match(app.screen()[0]!, /1 pal 0.*2 werk-sandbox 9 · waiting on you/);
    assert.match(app.screen()[1]!, / werk  pal +0 jobs/, 'the dashboard\'s header row under the tab bar');
    assert.match(app.screen()[3]!, /^ {3}Pipeline \/werk/, 'its heading, under the header row');
    assert.match(app.screen().at(-1)!, /\[ \] project · tab box · enter detail · click job or box · \? help · q quit( · ↑↓ scroll \(1–\d+ of \d+\))?$/);
    assert.doesNotMatch(screen(), /#13 ●/, 'no job in its boxes');
    app.press(']');
    app.settle();
    assert.match(screen(), /#13 ● 12m/);
    app.wheel(10, 10, 'down');
    app.settle();
    assert.equal(tabs[1]!.ui.top, 3, 'the wheel scrolls three rows');
    app.wheel(10, 10, 'up');
    app.settle();
    assert.equal(tabs[1]!.ui.top, 0);
    app.press('end');
    app.settle();
    assert.ok(tabs[1]!.ui.top > 0);
    const first = app.find('1 pal')!;
    app.click(first.x + 2, first.y);
    app.settle();
    assert.equal(multi.current, 0, 'a click on a tab opens it');
    app.press('2');
    app.settle();
    app.press('1');
    app.settle();
    assert.equal(multi.current, 0);
    assert.equal(tabs[0]!.ui.top, 0, 'each tab keeps its own scroll');
    app.press('q');
    assert.equal(quit, 1);
  });
});

describe('factory motion and detail', () => {
  function view(rows = 34) {
    const { snap, live, root } = fixtureProject();
    roots.push(root);
    const tabs: FactoryTab[] = [{ project: { snap, live, runner: 'fixture', stop: () => {} }, ui: { top: 0 } }];
    const multi: MultiUi = { current: 0 };
    let area = 0;
    const app = createTestApp({ columns: 120, rows, theme: NEON, mouse: MOUSE, view: (f) => (area = drawFactories(f, tabs, multi)), keys: (k) => factoriesKeys(k, tabs, multi, area, () => {}) });
    app.settle();
    const redraw = () => {
      app.press('home');
      app.settle();
    };
    const at = (label: string) => app.find(label)!;
    return { app, snap, ui: tabs[0]!.ui, tab: tabs[0]!, redraw, at, screen: () => app.screen().join('\n') };
  }

  it('links the flow box to box, through the reviewers', () => {
    const { tab } = view();
    const d = tab.diagram!;
    const pairs = d.links.map((l) => `${l.from}>${l.to}`);
    assert.ok(['board>intake', 'spec>build', 'gate>review:ux', 'review:ux>merge', 'merge>done'].every((p) => pairs.includes(p)), pairs.join(' '));
    assert.equal(boxOf(d, 'ready-to-merge'), 'merge');
    assert.equal(boxOf(d, 'review', tab.project.snap.jobs.find((j) => j.issue === 15)), 'review:code', 'with its first pending reviewer');
    const cells = route(d, 'gate', 'merge')!;
    const gate = d.boxes.find((b) => b.id === 'gate')!;
    assert.deepEqual(cells[0], [gate.x + gate.w, gate.y + 1], 'leaves at the gate box');
    assert.equal(route(d, 'merge', 'build'), null, 'the flow does not lead back');
  });

  it('moves a job that changes stage along the connectors, then stops', () => {
    const v = view();
    v.snap.jobs.find((j) => j.issue === 14)!.stage = 'review';
    v.redraw();
    v.app.advance(600);
    // The dot's trail: • behind ● (a running agent shows a ● of its own).
    assert.match(v.screen(), /•/, 'on its way');
    v.app.advance(1000);
    assert.doesNotMatch(v.screen(), /•/, 'arrived');
    assert.equal(v.ui.moves!.length, 0);
  });

  it('pulses a box with an agent at work', () => {
    const v = view();
    const cornerFg = (title: string) => {
      const t = v.at(`─ ${title} `);
      return v.app.cell(t.x - 1, t.y).fg;
    };
    const before = [cornerFg('review security'), cornerFg('build')];
    v.app.advance(PULSE_MS);
    v.redraw();
    assert.notEqual(cornerFg('review security'), before[0], 'the running reviewer swaps tone');
    assert.notEqual(cornerFg('build'), before[1], 'the builder swaps tone too');
  });

  it('a click opens a box or a job; t traces the job, esc clears it', () => {
    const v = view();
    const gate = v.at('─ gate ');
    v.app.click(gate.x + 2, gate.y + 1);
    v.app.settle();
    assert.match(v.screen(), /command \.\/checks\.sh/);
    assert.match(v.screen(), /#14 Issue 14 in gate/);
    v.app.press('escape');
    v.app.settle();
    assert.equal(v.ui.box, null);
    const job = v.at('#13 ●');
    v.app.click(job.x + 1, job.y);
    v.app.settle();
    assert.equal(v.ui.detail, 13);
    assert.match(v.screen(), /── spec ──/);
    v.app.press('t');
    v.app.settle();
    assert.equal(v.ui.trace, 13);
    assert.match(v.app.screen().at(-1)!, /#13 {2}build 1h25m.*esc clear trace/);
    assert.match(v.screen(), /─ 1h25m ─╯/, 'its time on the box');
    v.app.press('escape');
    v.app.settle();
    assert.equal(v.ui.trace, null);
  });

  it('shows the gate runs and a builder against its usual time', () => {
    const { snap, live, root } = fixtureProject();
    roots.push(root);
    live.lastTool.clear();
    const gate = (min: number, pass: boolean) => ({ at: new Date(NOW - min * 60e3).toISOString(), issue: 14, kind: 'gate' as const, pass, duration_ms: 1, log: 'g' });
    const d = layout({ config: snap.config, jobs: snap.jobs, entries: [...snap.entries, gate(30, false), gate(20, true)], width: 120, now: NOW, runner: 'fixture', live });
    const text = toText(rasterize(d));
    assert.match(text, /│ ✗✓ 1\/2 passed +│/);
    assert.match(text, /#13 ● 12m ██▊░░▲/, '12m against a usual 11m: past it, so a ▲');
    assert.equal(textMeter(0.5, 4), '██░░');
    assert.equal(textMeter(2, 3), '███');
  });

  it('puts the tiles on top from 40 rows', () => {
    assert.doesNotMatch(view(34).screen(), /In progress jobs/);
    const tall = view(46);
    assert.match(tall.app.screen()[2]!, /In progress jobs/);
    assert.match(tall.app.screen()[0]!, /^ werk  sandbox +9 jobs .*● agent  ● werk  ● you$/, 'the dashboard\'s header row');
    assert.match(tall.app.screen()[9]!, /^ {3}Pipeline \/werk/);
    // One tile over each column of the grid: each tile's title starts where the column's boxes do.
    const d = tall.tab.diagram!;
    const titles = ['In progress', 'Merged', 'Lead time', 'Tokens'].map((t) => tall.app.find(t)!.x);
    assert.deepEqual(titles, d.columns.slice(0, 4).map((c) => c.x));
  });

  it('tab moves a focus through the boxes, enter opens the focused one, esc drops it', () => {
    const v = view();
    v.app.press('tab');
    v.app.settle();
    assert.equal(v.ui.focus, 'board');
    assert.match(v.screen(), /╭▸ board /, 'a ▸ marks it, not only a colour');
    v.app.press('tab');
    v.app.press('tab');
    v.app.settle();
    assert.equal(v.ui.focus, 'spec');
    v.app.press('shift+tab');
    v.app.settle();
    assert.equal(v.ui.focus, 'intake');
    v.app.press('enter');
    v.app.settle();
    assert.equal(v.ui.box, 'intake');
    assert.match(v.screen(), /profile strong · model m-strong/);
    v.app.press('escape');
    v.app.settle();
    assert.equal(v.ui.box, null);
    v.app.press('escape');
    v.app.settle();
    assert.equal(v.ui.focus, null);
    v.app.press('?');
    v.app.settle();
    assert.match(v.screen(), /tab shift\+tab +move between the boxes/);
    assert.match(v.app.screen().at(-1)!, /enter detail · click job or box · \? help/);
  });
});
