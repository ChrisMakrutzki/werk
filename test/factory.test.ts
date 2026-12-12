// The factory view: layout from config (snapshots of real configs), the live overlay, and its painting.
process.env.TZ = 'UTC';

import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { after, describe, it, snapshot } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { createTestApp } from 'tui';
import { type Config, parseConfig } from '../src/config.js';
import { drawFactories, drawRaster, factoriesKeys, factoryKeys, type FactoryTab, type FactoryUi } from '../src/views/factory.js';
import { emptyLive, MOUSE } from '../src/views/model.js';
import type { MultiUi } from '../src/views/tabs.js';
import { NEON } from '../src/views/theme.js';
import { type Box, type Diagram, layout, rasterize, toText } from '../src/views/factory-layout.js';
import { fixtureProject, NOW } from './views-fixture.js';

snapshot.setResolveSnapshotPath((file) => fileURLToPath(new URL(`../../test/${file!.split('/').pop()!.replace(/\.js$/, '.snapshot')}`, `file://${file}`)));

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

const empty = (config: Config, width: number): Diagram => layout({ config, jobs: [], entries: [], width, now: NOW, runner: 'auto → pal in rex' });
const text = (d: Diagram) => toText(rasterize(d));
const boxText = (b: Box) => b.lines.map((l) => l.map((s) => s.text).join('')).join('\n');

const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function live(width: number) {
  const { snap, live, root } = fixtureProject();
  roots.push(root);
  return layout({ config: custom(), jobs: snap.jobs, entries: snap.entries, width, now: snap.now, runner: 'auto → pal in rex', live });
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe('factory layout', () => {
  for (const [name, config] of [['sandbox', () => fixture('sandbox')], ['pal', () => fixture('pal')], ['custom', custom]] as const) {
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

  it('follows the config: spec review, reviewers with routing, command profiles, merge policy', () => {
    const d = empty(custom(), 120);
    const ids = d.boxes.map((b) => b.id);
    assert.ok(ids.includes('spec-review'));
    assert.deepEqual(ids.filter((id) => id.startsWith('review:')), ['review:code', 'review:ux', 'review:security', 'review:tests']);
    const by = (id: string) => d.boxes.find((b) => b.id === id)!;
    assert.match(boxText(by('build')), /codex · codex/);
    assert.equal(by('build').border, 'p:codex');
    assert.match(boxText(by('review:code')), /always/);
    assert.match(boxText(by('review:code')), /high risk: strong/);
    assert.match(boxText(by('review:ux')), /flags ui · paths src\/ui\/\*\*/);
    assert.match(boxText(by('merge')), /werk: low risk/);
    assert.deepEqual(d.profiles, ['fast', 'strong', 'codex']);
    assert.ok(!empty(fixture('sandbox'), 120).boxes.some((b) => b.id === 'spec-review'), 'no spec review without approval = "human"');
    assert.match(text(d), /driver \/werk · runner auto → pal in rex · concurrency 2/);
  });

  it('overlays the live state: jobs in their boxes, running agents, lit reviewers, counts, log', (t) => {
    const d = live(120);
    t.assert.snapshot(text(d).split('\n'));
    const by = (id: string) => d.boxes.find((b) => b.id === id)!;
    assert.match(boxText(by('intake')), /#10 ◌ queued/);
    assert.match(boxText(by('spec-review')), /#12/);
    assert.match(boxText(by('build')), /#13 ◆ needs you/);
    assert.match(boxText(by('gate')), /#14 ◌ queued/);
    assert.match(boxText(by('review:code')), /#15 ✓ reported/);
    assert.match(boxText(by('review:security')), /#15 2m ● running/);
    assert.equal(by('review:security').lit, true);
    assert.equal(by('review:ux').lit, false, 'not in this round');
    assert.match(boxText(by('merge')), /#16/);
    assert.match(boxText(by('needs-human')), /#18 gate failed 3 times/);
    assert.match(boxText(by('done')), /done 1/);
    assert.match(text(d), /builders \[1\/2\]  reviewers \[1\]  gate \[0\]  waiting on checks \[1\]   needs you \[1\]/);
    assert.match(boxText(by('log')), /report review \(code\): valid; waiting for security/);
  });

  it('narrows at 80 columns: models without profiles, shorter markers', (t) => {
    const d = live(80);
    t.assert.snapshot(text(d).split('\n'));
    const build = d.boxes.find((b) => b.id === 'build')!;
    assert.match(boxText(build), /^codex\n#13 needs you$/);
  });
});

describe('factory spinner', () => {
  it('turns for running agents when live, a dot without a tick', () => {
    const { snap, live, root } = fixtureProject();
    roots.push(root);
    const at = (tick?: number) => boxText(layout({ config: custom(), jobs: snap.jobs, entries: snap.entries, width: 120, now: snap.now, runner: 'fixture', live, tick }).boxes.find((b) => b.id === 'review:security')!);
    assert.match(at(), /#15 2m ● running/);
    assert.match(at(0), /#15 2m ⠋ running/);
    assert.match(at(12), /#15 2m ⠹ running/);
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
    assert.equal(app.cell(build.x, build.y).fg, 15, 'codex, third in the legend: bright white');
    assert.match(app.screen().at(-1)!, /q quit · ↑↓ scroll \(1–29 of \d+\)/);
    app.press('pagedown');
    app.settle();
    assert.equal(ui.top, Math.min(28, r.height - 29));
    app.press('end');
    app.settle();
    assert.equal(ui.top, r.height - 29);
    assert.match(app.screen().join('\n'), /╭─ log/);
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
    assert.match(app.screen()[0]!, /1 pal 0.*2 werk-sandbox 9 · needs you/);
    assert.match(app.screen()[1]!, /driver \/werk/, 'the view starts under the tab bar');
    assert.match(app.screen().at(-1)!, /\[ \] project · q quit · ↑↓ scroll \(1–28 of \d+\)/);
    assert.doesNotMatch(screen(), /#13/);
    app.press(']');
    app.settle();
    assert.match(screen(), /#13 ◆ needs you/);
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
