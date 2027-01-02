// `werk issue` through the compiled CLI on a temp project with the files source.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parseConfig } from '../src/config.js';
import { issuesCheck } from '../src/doctor.js';
import { makeCtx, next, type Ctx } from '../src/engine.js';
import { FilesSource, parseIssueFile } from '../src/files.js';
import { BASE_CONFIG } from './helpers.js';
import { CLI } from './run-harness.js';

const TOML = (source: string) => `concurrency = 1
[agents.fast]
model = "m"
[source]
${source}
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
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-issue-cli-'));
  mkdirSync(join(root, '.werk'));
  writeFileSync(join(root, '.werk', 'config.toml'), TOML('kind = "files"'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const issues = () => join(root, '.werk', 'issues');
const names = () => (existsSync(issues()) ? readdirSync(issues()).sort() : []);
const read = (name: string) => readFileSync(join(issues(), name), 'utf8');

function werk(args: string[], env: Record<string, string> = {}, dir = root) {
  const r = spawnSync(process.execPath, [CLI, '-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, EDITOR: 'true', VISUAL: '', ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const script = (name: string, body: string) => {
  const p = join(root, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};

const FILE_1 = '1-add-x.md';

describe('werk issue', () => {
  it('numbers a new issue above a finished job in state', () => {
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    writeFileSync(join(root, '.werk', 'state', '2.json'), JSON.stringify({ issue: 2, stage: 'done' }));
    const a = werk(['issue', 'new', 'x', '--no-edit']);
    assert.equal(a.code, 0, a.err);
    assert.match(a.out, /^W-3 .*3-x\.md\n$/);
  });

  it('walks new, list, move, close, show, edit and leaves the doctor check green', async () => {
    // 1. new --ready
    const a = werk(['issue', 'new', 'Add x', '--ready', '--no-edit', '--label', 'a', '--label', 'b']);
    assert.equal(a.code, 0, a.err);
    assert.match(a.out, /^W-1 .*1-add-x\.md\n$/);
    const parsed = parseIssueFile(FILE_1, read(FILE_1));
    assert.equal(parsed.fm.status, 'ready');
    assert.deepEqual(parsed.fm.labels, ['a', 'b']);
    assert.equal(parsed.title, 'Add x');
    assert.equal(issuesCheck(root).ok, true);

    const ctx: Ctx = makeCtx(root, parseConfig({ ...structuredClone(BASE_CONFIG), reviewers: [{ name: 'code', agent: 'fast' }], gate: { command: 'true' } }));
    ctx.config = parseConfig({ ...structuredClone(BASE_CONFIG), reviewers: [{ name: 'code', agent: 'fast' }], gate: { command: 'true' }, source: { kind: 'files' } });
    ctx.source = new FilesSource(root);
    mkdirSync(join(root, 'fixture', 'prs'), { recursive: true });
    const [action] = await next(ctx);
    assert.equal(action!.stage, 'intake');
    assert.deepEqual(action!.subject, { issue: 1 });
    assert.equal(read(FILE_1).match(/^status: (.*)$/m)![1], 'in_progress');
    // Back to ready for the rest.
    writeFileSync(join(issues(), FILE_1), read(FILE_1).replace('status: in_progress', 'status: ready'));

    // 2. a second new, and the usage errors
    const b = werk(['issue', 'new', 'Second', '--no-edit']);
    assert.match(b.out, /^W-2 /);
    assert.equal(parseIssueFile('2-second.md', read('2-second.md')).fm.status, 'backlog');
    assert.match(read('2-second.md'), /\nlabels: \[\]\n/);
    const before = names();
    assert.equal(werk(['issue', 'new', '  \n ', '--no-edit']).code, 2);
    assert.equal(werk(['issue', 'new', '--no-edit']).code, 2);
    assert.equal(werk(['issue', 'new', 'Bad', '--no-edit', '--label', 'a,b']).code, 2);
    assert.equal(werk(['issue', 'new', 'Bad', '--no-edit', '--label', ' ']).code, 2);
    assert.deepEqual(names(), before);
    assert.match(werk(['issue', 'new', 'Dup', '--no-edit', '--label', 'x', '--label', 'x', '--json']).out, /"id": "W-3"/);
    assert.match(read('3-dup.md'), /\nlabels: \[x\]\n/);
    rmSync(join(issues(), '3-dup.md'));

    // 3. list
    const json = JSON.parse(werk(['issue', 'list', '--json']).out) as { number: number; id: string; title: string; status: string | null; labels: string[] }[];
    assert.deepEqual(json.map(({ number, title, status }) => ({ number, title, status })), await new FilesSource(root).open());
    assert.deepEqual(json[0], { number: 1, id: 'W-1', title: 'Add x', status: 'ready', labels: ['a', 'b'] });
    assert.equal(werk(['issue', 'list']).out, 'W-1  ready  [a, b]  Add x\nW-2  backlog  Second\n');
    assert.equal(werk(['issue', 'list', '--status', 'backlog']).out, 'W-2  backlog  Second\n');
    assert.equal(werk(['issue', 'list', '--label', 'a']).out, 'W-1  ready  [a, b]  Add x\n');
    assert.equal(werk(['issue', 'list', '--label', 'a', '--label', 'zz']).out, 'no issues\n');
    assert.equal(werk(['issue', 'list', '--status', 'nonsense']).code, 2);

    // 4. move
    const was = read(FILE_1);
    assert.equal(werk(['issue', 'move', 'W-1', 'backlog']).out, 'W-1: ready → backlog\n');
    const mid = read(FILE_1);
    assert.equal(mid, was.replace('status: ready', 'status: backlog'));
    assert.equal(werk(['issue', 'move', '1', 'approved']).out, 'W-1: backlog → approved\n');
    assert.equal(read(FILE_1), mid.replace('status: backlog', 'status: approved'));
    assert.equal(werk(['issue', 'move', '1', 'approved']).out, 'W-1: already approved\n');
    const kept = read(FILE_1);
    for (const s of ['in_progress', 'in-progress', 'needs_human', 'ready_to_merge']) {
      const r = werk(['issue', 'move', '1', s]);
      assert.equal(r.code, 2, s);
      assert.match(r.err, /W-1: \w+ is set by werk, not by hand; use one of backlog, ready, approved, done, rejected/);
      assert.equal(read(FILE_1), kept);
    }
    assert.equal(werk(['issue', 'move', '1', 'nonsense']).code, 2);
    const nf = werk(['issue', 'move', '99', 'ready']);
    assert.equal(nf.code, 1);
    assert.match(nf.err, /W-99 not found/);
    assert.equal(werk(['issue', 'move', 'abc', 'ready']).code, 2);
    assert.match(werk(['issue', 'move', 'abc', 'ready']).err, /needs an issue ID \(12 or W-12\)/);
    assert.equal(werk(['issue', 'move', '1', 'ready', 'extra']).code, 2);
    assert.equal(werk(['issue', 'move', '1', 'ready', '--json']).out.includes('"from": "approved"'), true);

    // 5. close
    const two = read('2-second.md');
    assert.equal(werk(['issue', 'close', '2', '--as', 'duplicate']).out, 'W-2: backlog → rejected (duplicate)\n');
    assert.equal(read('2-second.md'), two.replace('status: backlog', 'status: rejected').replace('closed_as:', 'closed_as: duplicate'));
    assert.equal(werk(['issue', 'close', '1']).out, 'W-1: ready → done (completed)\n');
    assert.match(read(FILE_1), /\nstatus: done\n[\s\S]*\nclosed_as: completed\n/);
    assert.equal(werk(['issue', 'close', '1', '--as', 'bogus']).code, 2);
    assert.equal(werk(['issue', 'list', '--status', 'done']).out, 'W-1  done  [a, b]  Add x\n');
    assert.equal(werk(['issue', 'list']).out, 'no issues\n');
    assert.equal(werk(['issue', 'move', '1', 'ready']).code, 0);
    assert.match(read(FILE_1), /\nstatus: ready\n[\s\S]*\nclosed_as:\n/);

    // 6. show (the engine's sticky comment on issue 1 is not part of this)
    rmSync(join(issues(), '1.log.md'), { force: true });
    const s1 = werk(['issue', 'show', '1']);
    assert.equal(s1.out, read(FILE_1));
    assert.equal((JSON.parse(werk(['issue', 'show', '1', '--json']).out) as { log: unknown }).log, null);
    await new FilesSource(root).comment(1, 'a note');
    const log = readFileSync(join(issues(), '1.log.md'), 'utf8');
    assert.equal(werk(['issue', 'show', 'W-1']).out, `${read(FILE_1)}\n── 1.log.md ──\n\n${log}`);
    const j = JSON.parse(werk(['issue', 'show', '1', '--json']).out) as { number: number; id: string; text: string; log: string; log_path: string; path: string };
    assert.equal(j.log, log);
    assert.equal(j.text, read(FILE_1));
    assert.equal(j.log_path, join(issues(), '1.log.md'));
    writeFileSync(join(issues(), '5-broken.md'), 'no frontmatter\n');
    assert.equal(werk(['issue', 'show', '5']).out, 'no frontmatter\n');
    const lf = werk(['issue', 'list']);
    assert.equal(lf.code, 1);
    assert.match(lf.err, /5-broken\.md/);
    assert.equal(werk(['issue', 'move', '5', 'ready']).code, 1);
    assert.equal(read('5-broken.md'), 'no frontmatter\n');
    rmSync(join(issues(), '5-broken.md'));

    // 7. edit
    const append = script('append.sh', 'echo "An added line." >> "$1"');
    const ok = werk(['issue', 'edit', '1'], { EDITOR: append });
    assert.equal(ok.code, 0, ok.err);
    assert.match(read(FILE_1), /An added line\.\n$/);
    const wreck = script('wreck.sh', 'printf "oops\\n" > "$1"');
    const bad = werk(['issue', 'edit', '1'], { VISUAL: wreck });
    assert.equal(bad.code, 1);
    assert.match(bad.err, /1-add-x\.md.*fix it with werk issue edit W-1/);
    assert.equal(read(FILE_1), 'oops\n');
    writeFileSync(join(issues(), FILE_1), was);
    const fail = werk(['issue', 'edit', '1'], { EDITOR: 'exit 3 #' });
    assert.equal(fail.code, 1);
    assert.match(fail.err, /editor exited with 3/);
    assert.equal(read(FILE_1), was);
    // new without --no-edit opens the editor and prints the ID first
    const viaNew = werk(['issue', 'new', 'Edited'], { EDITOR: append });
    assert.equal(viaNew.code, 0);
    assert.match(read('3-edited.md'), /An added line\.\n$/);

    // 8. the doctor check
    const check = issuesCheck(root);
    assert.equal(check.ok, true);
    assert.notEqual(check.warn, true);
  });

  it('two files with one number fail with both names', () => {
    writeFileSync(join(root, 'x'), '');
    mkdirSync(issues(), { recursive: true });
    const f = '---\nstatus: ready\n---\n# T\n';
    writeFileSync(join(issues(), '1-a.md'), f);
    writeFileSync(join(issues(), '1-b.md'), f);
    const r = werk(['issue', 'show', '1']);
    assert.equal(r.code, 1);
    assert.match(r.err, /1-a\.md and 1-b\.md/);
  });

  it('needs the files source, for every subcommand', () => {
    writeFileSync(join(root, '.werk', 'config.toml'), TOML('kind = "fixture"\ndir = "fixture"'));
    for (const args of [['list'], [], ['bogus'], ['new', 'x', '--no-edit'], ['show', '1']]) {
      const r = werk(['issue', ...args]);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.err, /werk issue needs \[source\] kind = "files" \(this project uses "fixture"\)/);
    }
    assert.deepEqual(names(), []);
  });

  it('a bare issue or an unknown subcommand lists the subcommands', () => {
    for (const args of [[], ['bogus']]) {
      const r = werk(['issue', ...args]);
      assert.equal(r.code, 2);
      assert.match(r.err, /new\|list\|show\|move\|close\|edit/);
    }
  });
});
