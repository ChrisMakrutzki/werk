// `werk issue import --from github`, through the fixture board: what is written, numbering, skips, --dry-run and the CLI.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { issuesCheck } from '../src/doctor.js';
import { makeCtx, type Ctx } from '../src/engine.js';
import { FilesSource, parseIssueFile } from '../src/files.js';
import { normaliseOption, statusOfOption } from '../src/github.js';
import { describeImport, importIssues, importStatuses, type ImportResult } from '../src/import.js';
import { config } from './helpers.js';
import { CONFIG, walkHelpers } from './walk-harness.js';

let root: string;
let ctx: Ctx;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-import-'));
  mkdirSync(join(root, 'fixture', 'issues'), { recursive: true });
  ctx = makeCtx(root, config());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const issuesDir = () => join(root, '.werk', 'issues');
const put = (n: number, v: Record<string, unknown>) =>
  writeFileSync(join(root, 'fixture', 'issues', `${n}.json`), JSON.stringify({ title: `Issue ${n}`, body: `Body of ${n}.`, author: 'alice', labels: [], comments: [], status: null, ...v }));
const snapshot = (): Record<string, string> => {
  if (!existsSync(issuesDir())) return {};
  return Object.fromEntries(readdirSync(issuesDir()).sort().map((f) => [f, readFileSync(join(issuesDir(), f), 'utf8')]));
};
const run = (over: { statuses?: Parameters<typeof importIssues>[0]['statuses']; dryRun?: boolean; jobsKeyed?: boolean } = {}): Promise<ImportResult> =>
  importIssues({ root, source: ctx.source as Parameters<typeof importIssues>[0]['source'], store: ctx.store, jobsKeyed: true, dryRun: false, ...over });

function board() {
  put(1, { status: 'ready', labels: ['enhancement', 'ui'], created: '2026-12-01T10:00:00Z', comments: [{ author: 'bob', body: 'First\n\nwith a paragraph' }, { author: 'carol', body: 'Second', created: '2026-12-02T10:00:00Z' }], sticky: '<!-- werk:sticky -->\nSpec is here.\n' });
  put(2, { status: 'needs_info', title: 'Ask: what now?', body: 'Has "quotes" and a\n---\nrule.', created: '2026-12-03T10:00:00Z' });
  put(3, { status: null, created: '2026-12-04T10:00:00Z', sticky: 'plain sticky' });
  put(4, { status: 'done', created: '2026-12-05T10:00:00Z' });
  put(5, { status: 'ready', open: false });
}

describe('werk issue import', () => {
  it('round-trips the open issues through the files source', async () => {
    board();
    const r = await run();
    assert.deepEqual(r.imported.map((i) => [i.from, i.number, i.status, i.renumbered]), [[1, 1, 'ready', false], [2, 2, 'needs_info', false], [3, 3, 'backlog', false], [4, 4, 'done', false]]);
    assert.equal(issuesCheck(root).ok, true);
    const files = new FilesSource(root);
    for (const n of [1, 2, 3, 4]) {
      const want = await ctx.source.get(n);
      const got = await files.get(n);
      assert.equal(got.title, want.title);
      assert.equal(got.body, want.body);
      assert.deepEqual(got.labels, want.labels);
      assert.equal(got.author, want.author);
      assert.equal(got.status, want.status);
      assert.deepEqual(got.comments, want.comments.map((c) => ({ author: c.author, body: c.body })));
      const fm = parseIssueFile('x.md', readFileSync(files.path(n), 'utf8')).fm;
      assert.equal(fm.imported_from, `fixture://issue/${n}`);
    }
    assert.match(readFileSync(files.path(4), 'utf8'), /\nclosed_as: completed\n/);
    assert.match(readFileSync(files.path(1), 'utf8'), /^---\nstatus: ready\nlabels: \[enhancement, ui\]\ncreated: 2026-12-01T10:00:00Z\nauthor: alice\nclosed_as:\nimported_from: fixture:\/\/issue\/1\n---\n# Issue 1\n\nBody of 1\.$/);
    assert.equal(
      readFileSync(files.logPath(1), 'utf8'),
      '<!-- werk:sticky -->\nSpec is here.\n<!-- werk:sticky -->\n' +
        '\n<!-- werk:comment 2026-12-01T10:00:00Z bob -->\n## 2026-12-01T10:00:00Z · bob\n\nFirst\n\nwith a paragraph\n' +
        '\n<!-- werk:comment 2026-12-02T10:00:00Z carol -->\n## 2026-12-02T10:00:00Z · carol\n\nSecond\n',
    );
    assert.equal(readFileSync(files.logPath(3), 'utf8'), '<!-- werk:sticky -->\nplain sticky\n<!-- werk:sticky -->\n');
    assert.equal(existsSync(files.logPath(2)), false);
    assert.equal(existsSync(join(root, '.werk', 'state', 'issues.lock')), false);
  });

  it('leaves closed issues out', async () => {
    board();
    const r = await run();
    assert.equal(r.imported.some((i) => i.from === 5), false);
    assert.equal(r.skipped.length, 0);
    assert.equal(existsSync(join(issuesDir(), '5-issue-5.md')), false);
  });

  it('writes nothing on a second run and reports each item as imported already', async () => {
    board();
    await run();
    const before = snapshot();
    const r = await run();
    assert.deepEqual(snapshot(), before);
    assert.equal(r.imported.length, 0);
    assert.deepEqual(r.skipped.map((s) => [s.from, s.reason]), [1, 2, 3, 4].map((n) => [n, `already imported as W-${n}`]));
  });

  it('--dry-run creates nothing and reports the numbers the real run then gives', async () => {
    board();
    mkdirSync(join(root, '.werk'), { recursive: true });
    const dry = await run({ dryRun: true });
    assert.equal(existsSync(issuesDir()), false);
    assert.equal(existsSync(join(root, '.werk', 'state')), false);
    const real = await run();
    assert.equal(dry.dry_run, true);
    assert.deepEqual(dry.imported, real.imported);
    assert.match(describeImport(dry), /^#1 → W-1 would write \.werk\/issues\/1-issue-1\.md \(ready\)\n/);
    assert.match(describeImport(dry), /would import 4, skipped 0$/);
    assert.match(describeImport(real), /imported 4, skipped 0$/);
  });

  it('keeps a free number and renumbers above every local, board and job number', async () => {
    mkdirSync(issuesDir(), { recursive: true });
    writeFileSync(join(issuesDir(), '7-mine.md'), '---\nstatus: backlog\n---\n# Mine\n\n');
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    writeFileSync(join(root, '.werk', 'state', '12.json'), JSON.stringify({ issue: 12, stage: 'done' }));
    put(7, { status: 'ready' });
    put(9, { status: 'ready' });
    const r = await run();
    assert.deepEqual(r.imported.map((i) => [i.from, i.number, i.renumbered]), [[7, 13, true], [9, 9, false]]);
    assert.match(describeImport(r), /#7 → W-13 \.werk\/issues\/13-issue-7\.md \(ready\) \(W-7 is taken\)/);
    assert.equal(parseIssueFile('x', readFileSync(join(issuesDir(), '7-mine.md'), 'utf8')).title, 'Mine');
    assert.equal((await new FilesSource(root).get(13)).title, 'Issue 7');
  });

  it('counts a leftover log without an issue file as taken and leaves it alone', async () => {
    mkdirSync(issuesDir(), { recursive: true });
    writeFileSync(join(issuesDir(), '5.log.md'), 'left behind\n');
    put(5, { status: 'ready', comments: [{ author: 'bob', body: 'Hi', created: '2026-12-02T10:00:00Z' }] });
    const dry = await run({ dryRun: true });
    assert.deepEqual(dry.imported.map((i) => [i.from, i.number, i.renumbered]), [[5, 6, true]]);
    const r = await run();
    assert.deepEqual(r.imported.map((i) => [i.from, i.number, i.renumbered]), [[5, 6, true]]);
    assert.equal(existsSync(join(issuesDir(), '6-issue-5.md')), true);
    assert.match(readFileSync(join(issuesDir(), '6.log.md'), 'utf8'), /bob/);
    assert.equal(readFileSync(join(issuesDir(), '5.log.md'), 'utf8'), 'left behind\n');
    assert.deepEqual(readdirSync(issuesDir()).filter((f) => /^5-/.test(f)), []);
  });

  it('warns about a ready issue whose number has a finished job, with and without --dry-run', async () => {
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    writeFileSync(join(root, '.werk', 'state', '4.json'), JSON.stringify({ issue: 4, stage: 'done', pr: { number: 13, url: 'u' } }));
    put(3, { status: 'ready' });
    put(4, { status: 'ready' });
    const dry = await run({ dryRun: true });
    assert.equal(dry.warnings.length, 1);
    const r = await run();
    assert.deepEqual(r.warnings, dry.warnings);
    assert.equal(r.warnings[0]!.from, 4);
    assert.equal(r.warnings[0]!.number, 4);
    assert.match(r.warnings[0]!.message, /finished job W-4 \(done, PR #13\)/);
    const lines = describeImport(r).split('\n');
    assert.match(lines[1]!, /^#4 → W-4 .*\(ready\)$/);
    assert.equal(lines[2], `#4 → W-4: warning: ${r.warnings[0]!.message}`);
  });

  it('has no warnings without such a job', async () => {
    put(1, { status: 'ready' });
    assert.deepEqual((await run()).warnings, []);
  });

  it('skips an issue whose job is running, not one whose job is done', async () => {
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    writeFileSync(join(root, '.werk', 'state', '3.json'), JSON.stringify({ issue: 3, stage: 'build' }));
    writeFileSync(join(root, '.werk', 'state', '4.json'), JSON.stringify({ issue: 4, stage: 'done' }));
    put(3, { status: 'ready' });
    put(4, { status: 'ready' });
    const r = await run();
    assert.deepEqual(r.skipped, [{ from: 3, reason: 'job in build; finish it or run werk drop 3 first' }]);
    assert.deepEqual(r.imported.map((i) => i.from), [4]);
    // With the board given by flags, the jobs are not the board's.
    const flags = await run({ jobsKeyed: false });
    assert.deepEqual(flags.imported.map((i) => i.from), [3]);
  });

  it('keeps only the asked statuses and refuses an unknown one', async () => {
    board();
    const r = await run({ statuses: importStatuses(['ready', 'backlog']) });
    assert.deepEqual(r.imported.map((i) => i.from), [1, 3]);
    assert.throws(() => importStatuses(['nonsense']), /unknown status "nonsense"; use one of backlog, ready, in_progress/);
  });

  it('skips an issue with a label a flow list cannot hold, and imports the others', async () => {
    put(1, { labels: ['fine'] });
    put(2, { labels: ['a,b'] });
    put(3, { labels: ['x"y'] });
    const r = await run();
    assert.deepEqual(r.imported.map((i) => i.from), [1]);
    assert.deepEqual(r.skipped.map((s) => s.from), [2, 3]);
    assert.match(r.skipped[0]!.reason, /label "a,b" cannot be stored/);
    assert.deepEqual(Object.keys(snapshot()), ['1-issue-1.md']);
  });

  it('fails before writing when a local file does not parse', async () => {
    board();
    mkdirSync(issuesDir(), { recursive: true });
    writeFileSync(join(issuesDir(), '20-bad.md'), 'no frontmatter\n');
    await assert.rejects(run(), /20-bad\.md: no frontmatter/);
    assert.deepEqual(Object.keys(snapshot()), ['20-bad.md']);
  });

  it('maps an option to the werk status its name normalises to', () => {
    assert.equal(normaliseOption('Ready to merge'), 'ready_to_merge');
    assert.deepEqual(['Ready', 'In progress', 'Ready to merge', 'Needs-Info'].map(statusOfOption), ['ready', 'in_progress', 'ready_to_merge', 'needs_info']);
    assert.equal(statusOfOption('Todo'), null);
  });
});

describe('werk issue import on the command line', () => {
  let dir: string;
  const h = walkHelpers(() => dir);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'werk-import-cli-'));
    mkdirSync(join(dir, '.werk'));
    writeFileSync(join(dir, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(dir, 'fixture', 'issues'), { recursive: true });
    h.addIssue(1, 'ready');
    h.addIssue(2, 'backlog');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('--dry-run prints would-write lines and creates nothing', () => {
    const r = h.werk('issue', 'import', '--from', 'github', '--dry-run');
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.dry_run, true);
    assert.equal(r.out.imported.length, 2);
    assert.equal(existsSync(join(dir, '.werk', 'issues')), false);
  });

  it('imports with the --json shape, then skips what it imported', () => {
    const real = h.werk('issue', 'import', '--from', 'github');
    assert.equal(real.code, 0, real.stderr);
    assert.deepEqual(real.out.imported[0], { from: 1, url: 'fixture://issue/1', number: 1, file: '.werk/issues/1-issue-1.md', status: 'ready', renumbered: false });
    assert.deepEqual(real.out.skipped, []);
    const again = h.werk('issue', 'import', '--from', 'github');
    assert.deepEqual(again.out.imported, []);
    assert.deepEqual(again.out.skipped, [{ from: 1, reason: 'already imported as W-1' }, { from: 2, reason: 'already imported as W-2' }]);
  });

  it('is a usage error without --from, with another --from, with half a board, or with a files source and no flags', () => {
    for (const args of [['issue', 'import'], ['issue', 'import', '--from', 'jira'], ['issue', 'import', '--from', 'github', '--owner', 'o'], ['issue', 'import', '--from', 'github', '--owner', 'o', '--project', '0'], ['issue', 'import', '--from', 'github', '--status', 'nonsense']]) {
      assert.equal(h.werk(...args).code, 2, args.join(' '));
    }
    writeFileSync(join(dir, '.werk', 'config.toml'), CONFIG.replace('kind = "fixture"\ndir = "fixture"', 'kind = "files"'));
    const r = h.werk('issue', 'import', '--from', 'github');
    assert.equal(r.code, 2);
    assert.match(r.out.error, /the config's source is files; give the GitHub project as --owner <login> --project <n>/);
    assert.equal(existsSync(join(dir, '.werk', 'issues')), false);
  });
});
