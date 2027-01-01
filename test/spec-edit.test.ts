// Walk tests of `werk spec edit`: the stored spec, the journal, the issue comment and the prompts that follow.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { CLI, CONFIG, sharedRoot, walkHelpers } from './walk-harness.js';

let root: string;
const { werk, ok, write, issue, addIssue } = walkHelpers(() => root);
sharedRoot((r) => (root = r));

const HEADER = '**werk** · spec edited with `werk spec edit`; this replaces the earlier spec.';
const OLD = '# Spec\n\nOld.';
const NEW = '# Spec\n\nNew.';
const spec = (n: number) => join(root, '.werk', 'state', String(n), 'spec.md');
const entries = (n: number, kind: string) =>
  readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.issue === n && e.kind === kind);
const stage = (n: number) => ok('status', '--all').find((j: any) => j.issue === n).stage;
const file = (name: string, text: string) => {
  const p = join(root, name);
  writeFileSync(p, text);
  return p;
};

/** Takes an issue through intake and spec into build, with `text` as its spec. */
function toBuild(n: number, text = OLD) {
  addIssue(n, 'ready');
  const [intake] = ok('next', '--only', String(n));
  write(intake.result_file, { verdict: 'accept', type: 'fix', slug: `spec-edit-${n}`, risk: 'low', flags: [] });
  ok('report', String(n));
  const [s] = ok('next', '--only', String(n));
  write(s.result_file, { spec_markdown: text });
  ok('report', String(n));
  assert.equal(stage(n), 'build');
}

/** `werk spec edit` with an editor, VISUAL empty. */
function viaEditor(editor: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, '-C', root, '--json', 'spec', 'edit', ...args], { encoding: 'utf8', env: { ...process.env, VISUAL: '', EDITOR: editor } });
  let out: any;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    out = r.stdout;
  }
  return { code: r.status, out, stderr: r.stderr };
}

describe('werk spec edit', () => {
  before(() => writeFileSync(join(root, '.werk', 'config.toml'), CONFIG.replace('concurrency = 2', 'concurrency = 20')));
  after(() => writeFileSync(join(root, '.werk', 'config.toml'), CONFIG));

  it('replaces the spec of a job in build and reaches the next build prompt', () => {
    toBuild(201);
    const before = entries(201, 'transition').length;
    const posted = issue(201).comments.length;
    const r = werk('spec', 'edit', '201', '--file', file('new.md', NEW));
    assert.equal(r.code, 0, JSON.stringify(r.out) + r.stderr);
    assert.deepEqual(r.out, { issue: 201, stage: 'build', path: spec(201), changed: true });
    assert.equal(readFileSync(spec(201), 'utf8'), NEW);
    assert.equal(stage(201), 'build');
    const edited = entries(201, 'spec-edited');
    assert.equal(edited.length, 1);
    assert.equal(edited[0].path, spec(201));
    assert.equal(entries(201, 'transition').length, before);
    const comments = issue(201).comments;
    assert.equal(comments.length, posted + 1);
    assert.equal(comments.at(-1).body, `${HEADER}\n\n${NEW}`);
    const [build] = ok('next', '--only', '201');
    const prompt = readFileSync(build.prompt_file, 'utf8');
    // The issue's comments in the prompt still hold the earlier spec comment; the spec block is what changed.
    const block = /<spec>([\s\S]*?)<\/spec>/.exec(prompt)![1]!;
    assert.match(block, /New\./);
    assert.doesNotMatch(block, /Old\./);
  });

  it('prints a line in human mode', () => {
    toBuild(202);
    const r = spawnSync(process.execPath, [CLI, '-C', root, 'spec', 'edit', '#202', '--file', file('new.md', NEW)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '#202: spec edited (build)\n');
  });

  it('runs $EDITOR on a copy outside the state and leaves no temporary file', () => {
    toBuild(203);
    const posted = issue(203).comments.length;
    const files = readdirSync(join(root, '.werk', 'state', '203')).sort();
    const script = join(root, 'rewrite.sh');
    writeFileSync(script, `#!/bin/sh\ngrep -q 'Old\\.' "$1" || exit 9\nprintf '# Spec\\n\\nNew.' > "$1"\n`);
    chmodSync(script, 0o755);
    const r = viaEditor(script, '203');
    assert.equal(r.code, 0, JSON.stringify(r.out) + r.stderr);
    assert.equal(readFileSync(spec(203), 'utf8'), NEW);
    assert.equal(entries(203, 'spec-edited').length, 1);
    assert.equal(issue(203).comments.length, posted + 1);
    assert.deepEqual(readdirSync(join(root, '.werk', 'state', '203')).sort(), files, 'no temp file in the job dir');
  });

  it('fails when the editor fails, changing nothing', () => {
    toBuild(204);
    const posted = issue(204).comments.length;
    const r = viaEditor('exit 3 #', '204');
    assert.equal(r.code, 1);
    assert.match(r.out.error, /editor exited with 3/);
    assert.equal(readFileSync(spec(204), 'utf8'), OLD);
    assert.equal(entries(204, 'spec-edited').length, 0);
    assert.equal(issue(204).comments.length, posted);
  });

  it('says unchanged and writes, journals and posts nothing', () => {
    toBuild(205);
    const posted = issue(205).comments.length;
    const r = spawnSync(process.execPath, [CLI, '-C', root, 'spec', 'edit', '205', '--file', file('same.md', OLD)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '#205: spec unchanged\n');
    assert.equal(entries(205, 'spec-edited').length, 0);
    assert.equal(issue(205).comments.length, posted);
    assert.equal(werk('spec', 'edit', '205', '--file', join(root, 'same.md')).out.changed, false);
  });

  it('refuses an empty spec with exit 2', () => {
    toBuild(206);
    const posted = issue(206).comments.length;
    const r = werk('spec', 'edit', '206', '--file', file('empty.md', ' \n\t\n'));
    assert.equal(r.code, 2);
    assert.match(r.out.error, /the spec is empty; nothing changed/);
    assert.equal(readFileSync(spec(206), 'utf8'), OLD);
    assert.equal(entries(206, 'spec-edited').length, 0);
    assert.equal(issue(206).comments.length, posted);
  });

  it('fails on a --file that cannot be read, naming it', () => {
    toBuild(207);
    const r = werk('spec', 'edit', '207', '--file', join(root, 'nope.md'));
    assert.equal(r.code, 1);
    assert.match(r.out.error, /nope\.md/);
  });

  it('refuses an unknown job, a job without a spec, a finished job and missing arguments with exit 2', () => {
    assert.equal(werk('spec', 'edit', '999', '--file', file('new.md', NEW)).code, 2);
    addIssue(208, 'ready');
    ok('next', '--only', '208');
    const none = werk('spec', 'edit', '208', '--file', file('new.md', NEW));
    assert.equal(none.code, 2);
    assert.match(none.out.error, /has no spec yet/);
    toBuild(209);
    const jobFile = join(root, '.werk', 'state', '209.json');
    const job = JSON.parse(readFileSync(jobFile, 'utf8'));
    write(jobFile, { ...job, stage: 'done' });
    const done = werk('spec', 'edit', '209', '--file', file('new.md', NEW));
    assert.equal(done.code, 2);
    assert.match(done.out.error, /"done"/);
    assert.equal(readFileSync(spec(209), 'utf8'), OLD);
    for (const args of [['spec'], ['spec', 'edit'], ['spec', 'edit', '1', '2'], ['spec', 'show', '1']]) {
      const r = werk(...args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.out.error, /usage: werk spec edit <issue> \[--file <path>\]/);
    }
  });

  it('refuses a spec.md that is a link, leaving the target alone', () => {
    toBuild(210);
    const posted = issue(210).comments.length;
    const victim = join(mkdtempSync(join(tmpdir(), 'werk-victim-')), 'victim');
    writeFileSync(victim, 'precious\n');
    rmSync(spec(210));
    symlinkSync(victim, spec(210));
    const r = werk('spec', 'edit', '210', '--file', file('new.md', NEW));
    assert.equal(r.code, 1);
    assert.ok(r.out.error.includes(spec(210)), r.out.error);
    assert.equal(readFileSync(victim, 'utf8'), 'precious\n');
    assert.ok(lstatSync(spec(210)).isSymbolicLink());
    assert.equal(entries(210, 'spec-edited').length, 0);
    assert.equal(issue(210).comments.length, posted);
    rmSync(join(victim, '..'), { recursive: true, force: true });
  });

  it('gives the next reviewer prompt the new spec', () => {
    addIssue(211, 'ready');
    const [intake] = ok('next', '--only', '211');
    write(intake.result_file, { verdict: 'accept', type: 'fix', slug: 'spec-edit-211', risk: 'low', flags: [] });
    ok('report', '211');
    const [s] = ok('next', '--only', '211');
    write(s.result_file, { spec_markdown: OLD });
    ok('report', '211');
    const [build] = ok('next', '--only', '211');
    write(build.result_file, { verdict: 'done', pr_title: 'Edited', pr_body: 'Body.' });
    ok('report', '211');
    assert.equal(ok('gate', '211').stage, 'review');
    assert.equal(werk('spec', 'edit', '211', '--file', file('new.md', NEW)).code, 0);
    assert.equal(stage(211), 'review');
    const reviewers = ok('next', '--only', '211');
    assert.ok(reviewers.length > 0);
    for (const a of reviewers) {
      const prompt = readFileSync(a.prompt_file, 'utf8');
      const block = /<spec>([\s\S]*?)<\/spec>/.exec(prompt)![1]!;
      assert.match(block, /New\./);
      assert.doesNotMatch(block, /Old\./);
    }
  });
});
