// merge.via = "local" through the real CLI on the fixture source: a job reaches done without a PR, a push or a merge call.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CONFIG, walkHelpers } from './walk-harness.js';

let root: string;
const { fixture, ok, write, issue, toReview } = walkHelpers(() => root);

function setup(auto: string) {
  root = mkdtempSync(join(tmpdir(), 'werk-walk-local-'));
  mkdirSync(join(root, '.werk'), { recursive: true });
  writeFileSync(join(root, '.werk', 'config.toml'), `${CONFIG}\n[merge]\nvia = "local"\nauto = "${auto}"\n`);
  mkdirSync(join(fixture(), 'issues'), { recursive: true });
  mkdirSync(join(fixture(), 'changed'));
  writeFileSync(join(fixture(), 'changed', '7.txt'), 'src/a.ts\n');
}

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Takes issue 7 through the gate and the code review to ready-to-merge. */
function toReady(): void {
  toReview(7, []);
  const [review] = ok('next', '--only', '7');
  write(review.result_file, { verdict: 'approve', findings: [] });
  assert.equal(ok('report', '7', '--reviewer', 'code').stage, 'ready-to-merge');
}

const lands = () => (existsSync(join(fixture(), 'lands.log')) ? readFileSync(join(fixture(), 'lands.log'), 'utf8').split('\n').filter(Boolean) : []);
const stage = () => ok('status', '--all').find((j: any) => j.issue === 7).stage;
const log = () => ok('log', '7') as any[];

describe('merge.via = "local"', () => {
  beforeEach(() => setup('always'));

  it('takes a job from the claim to done with no PR, push or merge call', () => {
    toReady();
    assert.equal(stage(), 'ready-to-merge');
    ok('next', '--only', '7');
    assert.equal(stage(), 'done');
    assert.deepEqual(lands(), ['fixture-head-7 fixture-base Checked']);
    assert.equal(existsSync(join(fixture(), 'prs')), false, 'no PR was made');
    assert.equal(existsSync(join(fixture(), 'pushes.log')), false);
    assert.equal(existsSync(join(fixture(), 'merges.log')), false);
    assert.equal(issue(7).status, 'done');
    const effects = log().filter((e) => e.kind === 'effect');
    assert.deepEqual(effects.map((e) => e.effect), ['write-spec', 'comment', 'create-worktree', 'land', 'remove-worktree', 'update-checkout']);
    const landed = effects.find((e) => e.effect === 'land');
    assert.deepEqual({ commit: landed.commit, branch: landed.branch }, { commit: 'fixture-land-7', branch: 'main' });
    assert.equal(ok('status', '--all').find((j: any) => j.issue === 7).pr, null);
  });

  it('a land the remote refuses is journaled once; the job is rebased, gated again and lands', () => {
    toReady();
    writeFileSync(join(fixture(), 'push-reject'), '');
    ok('next', '--only', '7');
    assert.equal(stage(), 'gate');
    const refused = log().filter((e) => e.kind === 'land-refused');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].gated, 'fixture-base');
    assert.equal(lands().length, 1);
    assert.ok(log().some((e) => e.kind === 'transition' && e.event === 'behind'));
    rmSync(join(fixture(), 'push-reject'));
    assert.equal(ok('gate', '7').stage, 'ready-to-merge');
    ok('next', '--only', '7');
    assert.equal(stage(), 'done');
    assert.match(lands().at(-1)!, /^fixture-head-7-rebased-fixture-base fixture-base /);
    assert.equal(log().filter((e) => e.kind === 'land-refused').length, 1);
  });

  it('a base that moved after the gate sends the job back through a rebase and the gate, then lands on the new base', () => {
    toReady();
    writeFileSync(join(fixture(), 'base'), 'fixture-base-moved\n');
    ok('next', '--only', '7');
    assert.equal(stage(), 'gate');
    assert.deepEqual(lands(), []);
    assert.equal(ok('gate', '7').stage, 'ready-to-merge');
    ok('next', '--only', '7');
    assert.equal(stage(), 'done');
    assert.equal(lands().length, 1);
    assert.match(lands()[0]!, /^fixture-head-7-rebased-fixture-base-moved fixture-base-moved /);
  });
});

describe('merge.via = "local" with merge.auto = "never"', () => {
  beforeEach(() => setup('never'));

  it('leaves the job in ready-to-merge for a person, and says how', () => {
    toReady();
    ok('next', '--only', '7');
    assert.equal(stage(), 'ready-to-merge');
    const job = ok('status').find((j: any) => j.issue === 7);
    assert.equal(job.waiting_on, 'person');
    assert.match(job.waiting_for, /^a person to merge branch \S+ into main by hand \(merge\.via = "local", no PR\)$/);
    assert.deepEqual(lands(), []);
    assert.deepEqual(readdirSync(fixture()).filter((f) => f === 'prs'), []);
  });
});
