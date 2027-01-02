// merge.via = "local" through the real CLI on the fixture source: a job reaches done without a PR, a push or a merge call.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CONFIG, walkHelpers } from './walk-harness.js';

let root: string;
const { fixture, ok, werk, write, issue, toReview } = walkHelpers(() => root);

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
/** What `git interpret-trailers --parse` reads from the message of the last land of issue 7. */
function trailers(): string {
  const input = readFileSync(join(fixture(), 'lands', '7.msg'), 'utf8');
  return spawnSync('git', ['interpret-trailers', '--parse'], { input, encoding: 'utf8' }).stdout;
}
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
    assert.equal(trailers(), 'Werk-Issue: #7\nWerk-Gate: pass fixture-head-7\nWerk-Agent-Reviewed-by: code (m-fast)\n');
    const message = readFileSync(join(fixture(), 'lands', '7.msg'), 'utf8');
    assert.equal(message.split('\n')[0], 'Checked');
    assert.match(message, /Closes #7\n\nWerk-Issue: #7/);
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

  it('a land that must wait is journaled once per reason and lands once the wait is over', () => {
    toReady();
    const marker = join(fixture(), 'land-wait');
    const first = 'the main checkout has main checked out with changes to tracked files';
    const waits = () => log().filter((e) => e.kind === 'land-waiting');
    writeFileSync(marker, `${first}\n`);
    ok('next', '--only', '7');
    assert.equal(stage(), 'ready-to-merge');
    assert.equal(waits().length, 1);
    assert.equal(waits()[0].reason, first);
    assert.equal(lands().length, 1);
    assert.equal(log().some((e) => e.kind === 'land-refused' || (e.kind === 'transition' && (e.event === 'diverged' || e.event === 'behind'))), false);
    ok('next', '--only', '7');
    assert.equal(stage(), 'ready-to-merge');
    assert.equal(waits().length, 1);
    assert.equal(lands().length, 2);
    writeFileSync(marker, 'another reason\n');
    ok('next', '--only', '7');
    assert.equal(stage(), 'ready-to-merge');
    assert.deepEqual(waits().map((e) => e.reason), [first, 'another reason']);
    rmSync(marker);
    ok('next', '--only', '7');
    assert.equal(stage(), 'done');
    assert.match(lands().at(-1)!, /^fixture-head-7 fixture-base /);
  });

  it('a diverged base sends the job to needs-human; resume brings it back and it lands', () => {
    toReady();
    const marker = join(fixture(), 'diverged');
    writeFileSync(marker, '');
    ok('next', '--only', '7');
    assert.equal(stage(), 'needs-human');
    const job = ok('status', '--all').find((j: any) => j.issue === 7);
    assert.match(job.reason ?? job.waiting_for, /main has commits not on origin\/main; push or reset it, then werk resume 7/);
    assert.ok(log().some((e) => e.kind === 'transition' && e.event === 'diverged'));
    assert.equal(lands().length, 1);
    assert.equal(existsSync(join(fixture(), 'base')), false, 'nothing landed');
    rmSync(marker);
    assert.equal(ok('resume', '7').stage, 'ready-to-merge');
    ok('next', '--only', '7');
    assert.equal(stage(), 'done');
  });

  it('a base that moved after the gate sends the job back through a rebase and the gate, then lands on the new base', () => {
    toReady();
    writeFileSync(join(fixture(), 'base'), 'fixture-base-moved\n');
    ok('next', '--only', '7');
    assert.equal(stage(), 'gate');
    assert.deepEqual(lands(), []);
    assert.equal(log().filter((e) => e.kind === 'land-refused').length, 0);
    assert.ok(log().some((e) => e.kind === 'transition' && e.event === 'behind'));
    assert.equal(ok('gate', '7').stage, 'ready-to-merge');
    ok('next', '--only', '7');
    assert.equal(stage(), 'done');
    assert.equal(lands().length, 1);
    assert.match(lands()[0]!, /^fixture-head-7-rebased-fixture-base-moved fixture-base-moved /);
    assert.equal(log().filter((e) => e.kind === 'land-refused').length, 0);
  });
});

describe('merge.via = "local" after a land whose cleanup failed', () => {
  beforeEach(() => setup('always'));

  it('finishes with the cleanup only: no rebase, gate or second land', () => {
    toReady();
    writeFileSync(join(fixture(), 'remove-fails'), '');
    assert.notEqual(werk('next', '--only', '7').code, 0);
    assert.equal(stage(), 'ready-to-merge');
    assert.equal(lands().length, 1);
    assert.equal(readFileSync(join(fixture(), 'base'), 'utf8').trim(), 'fixture-land-7');
    rmSync(join(fixture(), 'remove-fails'));
    ok('next', '--only', '7');
    assert.equal(stage(), 'done');
    assert.equal(lands().length, 1);
    const entries = log();
    assert.equal(entries.some((e) => e.kind === 'transition' && e.event === 'behind'), false);
    assert.equal(entries.filter((e) => e.kind === 'effect' && e.effect === 'land').length, 1);
    const last = entries.findLastIndex((e) => e.kind === 'transition');
    assert.equal(entries[last].from, 'ready-to-merge');
    assert.equal(entries[last].to, 'done');
    assert.equal(entries[last].event, 'auto-merge');
    // Effects are journaled before the transition they belong to.
    assert.deepEqual(entries.slice(0, last).filter((e) => e.kind === 'effect').map((e) => e.effect).slice(-2), ['remove-worktree', 'update-checkout']);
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
    assert.match(job.waiting_for, /^a person to approve it: werk approve #7 \(merge\.via = "local", no PR\)$/);
    assert.deepEqual(lands(), []);
    assert.deepEqual(readdirSync(fixture()).filter((f) => f === 'prs'), []);
  });

  it('werk approve lands the job and journals the approver and the head', () => {
    toReady();
    writeFileSync(join(fixture(), 'user-name'), 'Ada\n');
    const r = ok('approve', '7');
    assert.deepEqual({ stage: r.stage, by: r.by, head: r.head, commit: r.commit }, { stage: 'done', by: 'Ada', head: 'fixture-head-7', commit: 'fixture-land-7' });
    assert.equal(lands().length, 1);
    assert.ok(trailers().endsWith('Approved-by: Ada\n'));
  });

  it('falls back to the login name when git has no user.name', () => {
    toReady();
    const r = ok('approve', '7');
    assert.equal(r.by, userInfo().username);
  });

  it('a new gated head is not landed on the old approval', () => {
    toReady();
    writeFileSync(join(fixture(), 'user-name'), 'Ada\n');
    writeFileSync(join(fixture(), 'base'), 'fixture-base-moved\n');
    const first = ok('approve', '7');
    assert.equal(first.stage, 'ready-to-merge');
    assert.match(first.waiting_for, /./);
    assert.deepEqual(lands(), []);
    ok('next', '--only', '7');
    assert.equal(stage(), 'gate');
    const gated = ok('gate', '7');
    assert.equal(gated.stage, 'ready-to-merge');
    ok('next', '--only', '7');
    assert.deepEqual(lands(), []);
    const job = ok('status').find((j: any) => j.issue === 7);
    assert.equal(job.waiting_on, 'person');
    const second = ok('approve', '7');
    assert.equal(second.stage, 'done');
    assert.match(second.head, /^fixture-head-7-rebased-/);
    assert.match(lands().at(-1)!, /^fixture-head-7-rebased-/);
    const approvals = log().filter((e) => e.kind === 'approved');
    assert.deepEqual(approvals.map((e) => e.head), ['fixture-head-7', second.head]);
  });

  it('werk reject sends the job to needs-human; resume brings it back', () => {
    toReady();
    writeFileSync(join(fixture(), 'user-name'), 'Ada\n');
    assert.equal(werk('reject', '7', '--reason', '').code, 2);
    assert.equal(werk('reject', '7', '--reason', '  ').code, 2);
    assert.equal(stage(), 'ready-to-merge');
    assert.deepEqual(ok('reject', '7', '--reason', 'not now'), { issue: 7, stage: 'needs-human' });
    const job = ok('status').find((j: any) => j.issue === 7);
    assert.match(job.reason ?? job.waiting_for, /rejected by Ada: not now/);
    assert.deepEqual(lands(), []);
    assert.equal(ok('resume', '7').stage, 'ready-to-merge');
  });

  it('approve outside ready-to-merge is refused', () => {
    toReview(7, []);
    const r = werk('approve', '7');
    assert.equal(r.code, 2);
    assert.match(`${JSON.stringify(r.out)}${r.stderr}`, /not \\"ready-to-merge\\"/);
    assert.equal(werk('reject', '7').code, 2);
  });
});

describe('merge.via = "local" with a held path', () => {
  beforeEach(() => {
    setup('always');
    writeFileSync(join(root, '.werk', 'config.toml'), `${CONFIG}\n[merge]\nvia = "local"\nauto = "always"\nhold_paths = ["src/**"]\n`);
    writeFileSync(join(fixture(), 'changed', '7.status'), 'M src/a.ts\n');
  });

  it('waits for a person; werk approve lands it, and the journal has the approval before the land', () => {
    toReady();
    ok('next', '--only', '7');
    assert.equal(stage(), 'ready-to-merge');
    const job = ok('status').find((j: any) => j.issue === 7);
    assert.equal(job.waiting_on, 'person');
    assert.match(job.waiting_for, /werk approve #7 \(merge\.via = "local", no PR\) \(holds: src\/a\.ts\)$/);
    assert.deepEqual(lands(), []);
    writeFileSync(join(fixture(), 'user-name'), 'Ada\n');
    assert.equal(ok('approve', '7').stage, 'done');
    assert.deepEqual(lands(), ['fixture-head-7 fixture-base Checked']);
    const entries = log();
    const approved = entries.findIndex((e) => e.kind === 'approved');
    assert.ok(approved >= 0);
    assert.deepEqual({ by: entries[approved].by, head: entries[approved].head }, { by: 'Ada', head: 'fixture-head-7' });
    assert.ok(approved < entries.findIndex((e) => e.kind === 'effect' && e.effect === 'land'));
  });

  it('an approval on a branch that is behind lands nothing; approve does not rebase', () => {
    toReady();
    writeFileSync(join(fixture(), 'base'), 'fixture-base-moved\n');
    assert.equal(ok('approve', '7').stage, 'ready-to-merge');
    assert.deepEqual(lands(), []);
  });
});

describe('merge.via = "pr"', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'werk-walk-pr-'));
    mkdirSync(join(root, '.werk'), { recursive: true });
    writeFileSync(join(root, '.werk', 'config.toml'), CONFIG);
    mkdirSync(join(fixture(), 'issues'), { recursive: true });
    mkdirSync(join(fixture(), 'changed'));
  });

  it('refuses approve and reject, naming the PR, and changes nothing', () => {
    toReview(7, []);
    const [review] = ok('next', '--only', '7');
    write(review.result_file, { verdict: 'approve', findings: [] });
    assert.equal(ok('report', '7', '--reviewer', 'code').stage, 'ready-to-merge');
    const before = JSON.stringify(ok('status', '--all'));
    const entries = log().length;
    for (const cmd of ['approve', 'reject']) {
      const r = werk(cmd, '7');
      assert.equal(r.code, 2, cmd);
      assert.match(`${JSON.stringify(r.out)}${r.stderr}`, /merge or close the PR/);
    }
    assert.equal(JSON.stringify(ok('status', '--all')), before);
    assert.equal(log().length, entries);
  });
});
