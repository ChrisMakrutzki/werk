// The files source with merge.via = "local" on a real git repo and the real CLI, with no gh on PATH: a job reaches done.
// Any gh call fails with ENOENT and stops the walk short of done.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { which } from '../src/exec.js';
import { CLI } from './walk-harness.js';

const CONFIG = `concurrency = 1
[agents.m]
model = "m"
[source]
kind = "files"
[merge]
via = "local"
auto = "always"
[gate]
command = "true"
[stages.intake]
agent = "m"
[stages.spec]
agent = "m"
[stages.build]
agent = "m"
[[reviewers]]
name = "code"
agent = "m"
`;

const ghInSystemPath = existsSync('/usr/bin/gh') || existsSync('/bin/gh');

describe('files source, merge.via = "local", no gh on PATH', { skip: ghInSystemPath ? 'gh is in /usr/bin or /bin' : false }, () => {
  let dir: string;
  let root: string;
  let env: NodeJS.ProcessEnv;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env }).trim();

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'werk-walk-files-local-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    symlinkSync(which('git')!, join(bin, 'git'));
    env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: join(dir, 'claude'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
    assert.equal(which('gh', env.PATH), null);
    root = join(dir, 'repo');
    mkdirSync(join(root, '.werk'), { recursive: true });
    execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { env });
    writeFileSync(join(root, '.gitignore'), '.werk/state/\n.werk/issues/\n.werk/config.local.toml\n');
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  function werk(...args: string[]) {
    const r = spawnSync(process.execPath, [CLI, '-C', root, '--json', ...args], { encoding: 'utf8', env });
    let out: any;
    try {
      out = JSON.parse(r.stdout);
    } catch {
      out = r.stdout;
    }
    assert.equal(r.status, 0, `werk ${args.join(' ')} → ${r.status}: ${r.stdout} ${r.stderr}`);
    return out;
  }
  const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));

  it('takes a job from ready to done with a commit on main and no PR', () => {
    werk('issue', 'new', 'Add the thing', '--no-edit');
    werk('issue', 'move', '1', 'ready');
    const [intake] = werk('next', '--only', '1');
    write(intake.result_file, { verdict: 'accept', type: 'feature', slug: 'thing', risk: 'low', flags: [] });
    werk('report', '1');
    const [spec] = werk('next', '--only', '1');
    write(spec.result_file, { spec_markdown: '# Spec' });
    werk('report', '1');
    const [build] = werk('next', '--only', '1');
    writeFileSync(join(build.worktree, 'built.txt'), 'built\n');
    git(build.worktree, 'add', 'built.txt');
    git(build.worktree, 'commit', '-q', '-m', 'build');
    write(build.result_file, { verdict: 'done', pr_title: 'Add the thing', pr_body: 'It adds the thing.' });
    werk('report', '1');
    assert.equal(werk('gate', '1').stage, 'review');
    const [review] = werk('next', '--only', '1');
    write(review.result_file, { verdict: 'approve', findings: [] });
    assert.equal(werk('report', '1', '--reviewer', 'code').stage, 'ready-to-merge');
    werk('next', '--only', '1');

    assert.equal(werk('status', '--all').find((j: any) => j.issue === 1).stage, 'done');
    assert.match(readFileSync(join(root, '.werk', 'issues', '1-add-the-thing.md'), 'utf8'), /^status: done$/m);
    assert.equal(git(root, 'show', 'main:built.txt'), 'built');
    assert.equal(git(root, 'rev-list', '--count', 'main'), '2');
    assert.equal(existsSync(build.worktree), false, 'the job worktree is gone');
    const log = werk('log', '1') as any[];
    assert.ok(log.some((e) => e.kind === 'effect' && e.effect === 'land'));
    assert.equal(werk('status', '--all').find((j: any) => j.issue === 1).pr, null);
  });
});
