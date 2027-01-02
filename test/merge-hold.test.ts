// The merge hold: a PR that changes a file steering later agents waits for a person, whatever merge.auto says.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DEFAULT_HOLD_PATHS } from '../src/config.js';
import { holdCheck } from '../src/doctor.js';
import { awaitingReview, type Ctx, gate, makeCtx, next, waitingFor, waitingOn } from '../src/engine.js';
import { holdGlobs, mergePolicy, werkMerges } from '../src/routing.js';
import { newJob } from '../src/types.js';
import { config } from './helpers.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-hold-'));
  for (const d of ['issues', 'changed', 'prs']) mkdirSync(join(root, 'fixture', d), { recursive: true });
  writeFileSync(join(root, 'fixture', 'base'), 'tip\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const gateCfg = { gate: { command: 'true' } };

/** A job in `gate` after werk's own rebase (so a pass goes to ready-to-merge), with the status lines `git diff --name-status --no-renames` would give. */
function seed(over: Record<string, unknown>, status: string[], risk: 'low' | 'high' = 'low'): Ctx {
  const ctx = makeCtx(root, config({ ...gateCfg, ...over }));
  const wt = join(root, 'fixture', 'worktrees', 'w-#7');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(root, 'fixture', 'issues', '7.json'), JSON.stringify({ title: 'T', body: 'b', author: 'a', labels: [], comments: [], status: 'ready_to_merge' }));
  writeFileSync(join(root, 'fixture', 'prs', '700.json'), JSON.stringify({ number: 700, branch: 'fix/x-#7', title: 't', body: 'b', draft: false, state: 'open', checks: 'passing' }));
  setStatus(status);
  ctx.store.save({
    ...newJob(7), stage: 'gate', branch: 'fix/x-#7', worktree: wt, prText: { pr_title: 'T', pr_body: 'B.' }, pr: { number: 700, url: 'u' }, feedback: { kind: 'rebased', from: 'abc' },
    intake: { verdict: 'accept', type: 'fix', slug: 'x', risk, flags: [] },
  });
  return ctx;
}
const setStatus = (lines: string[]) => writeFileSync(join(root, 'fixture', 'changed', '7.status'), lines.join('\n') + '\n');
const holds = (ctx: Ctx) => ctx.journal.read().filter((e) => e.kind === 'merge-hold');
const job = (ctx: Ctx) => ctx.store.get(7)!;

describe('holdGlobs', () => {
  it('unset: the defaults and conventions', () => {
    assert.deepEqual(holdGlobs(config({ conventions: ['docs/style.md'] })), [...DEFAULT_HOLD_PATHS, 'docs/style.md']);
  });
  it('[]: none, conventions included', () => {
    assert.deepEqual(holdGlobs(config({ conventions: ['docs/style.md'], merge: { hold_paths: [] } })), []);
  });
  it('a list adds to the defaults and conventions', () => {
    assert.deepEqual(holdGlobs(config({ conventions: ['docs/style.md'], merge: { hold_paths: ['docs/**'] } })), [...DEFAULT_HOLD_PATHS, 'docs/style.md', 'docs/**']);
  });
});

describe('the gate records held paths', () => {
  it('holds M CLAUDE.md under always: not merged, a person waits, the journal names the path', async () => {
    const ctx = seed({ merge: { auto: 'always' } }, ['M CLAUDE.md', 'M src/a.ts']);
    await gate(ctx, 7);
    assert.equal(job(ctx).stage, 'ready-to-merge');
    assert.deepEqual(job(ctx).mergeHolds, ['CLAUDE.md']);
    await next(ctx);
    assert.equal(job(ctx).stage, 'ready-to-merge');
    assert.equal((await ctx.proposals.prState(700)).state, 'open');
    assert.equal(waitingOn(job(ctx), ctx.config), 'person');
    assert.match(waitingFor(job(ctx), ctx.config, [])!, /holds: CLAUDE\.md/);
    assert.deepEqual(awaitingReview(ctx), [7]);
    assert.deepEqual(holds(ctx).map((e) => (e.kind === 'merge-hold' ? e.paths : null)), [['CLAUDE.md']]);
  });

  it('merges a job that only changes src as before', async () => {
    const ctx = seed({ merge: { auto: 'always' } }, ['M src/a.ts']);
    await gate(ctx, 7);
    assert.deepEqual(job(ctx).mergeHolds, []);
    await next(ctx);
    assert.equal(job(ctx).stage, 'done');
    assert.equal(holds(ctx).length, 0);
  });

  it('holds the added path of a rename reported without rename detection', async () => {
    const ctx = seed({ merge: { auto: 'always' } }, ['D src/x.ts', 'A .claude/x.md']);
    await gate(ctx, 7);
    assert.deepEqual(job(ctx).mergeHolds, ['.claude/x.md']);
  });

  it('holds a deletion, and records the paths unique and sorted', async () => {
    const ctx = seed({ merge: { auto: 'always' } }, ['D CLAUDE.md', 'M .werk/config.toml', 'M .werk/config.toml']);
    await gate(ctx, 7);
    assert.deepEqual(job(ctx).mergeHolds, ['.werk/config.toml', 'CLAUDE.md']);
    assert.equal(holds(ctx).map((e) => (e.kind === 'merge-hold' ? e.paths.join(',') : '')).join(), '.werk/config.toml,CLAUDE.md');
    assert.match(waitingFor(job(ctx), ctx.config, [])!, /holds: \.werk\/config\.toml, CLAUDE\.md/);
  });

  it('releases the hold when a later pass no longer changes the file, then merges', async () => {
    const ctx = seed({ merge: { auto: 'always' } }, ['M CLAUDE.md']);
    await gate(ctx, 7);
    await next(ctx);
    assert.equal(job(ctx).stage, 'ready-to-merge');
    // A later round: back in the gate after a rebase, the change is gone.
    ctx.store.save({ ...job(ctx), stage: 'gate', feedback: { kind: 'rebased', from: 'abc' } });
    setStatus(['M src/a.ts']);
    await gate(ctx, 7);
    assert.deepEqual(job(ctx).mergeHolds, []);
    assert.deepEqual(holds(ctx).map((e) => (e.kind === 'merge-hold' ? e.paths : null)), [['CLAUDE.md'], []]);
    await next(ctx);
    assert.equal(job(ctx).stage, 'done');
  });

  it('does not journal the same list twice', async () => {
    const ctx = seed({ merge: { auto: 'always' } }, ['M CLAUDE.md']);
    await gate(ctx, 7);
    ctx.store.save({ ...job(ctx), stage: 'gate', feedback: { kind: 'rebased', from: 'abc' } });
    await gate(ctx, 7);
    assert.equal(holds(ctx).length, 1);
  });

  it('holds a path of conventions with hold_paths unset', async () => {
    const ctx = seed({ merge: { auto: 'always' }, conventions: ['docs/style.md'] }, ['M docs/style.md']);
    await gate(ctx, 7);
    assert.deepEqual(job(ctx).mergeHolds, ['docs/style.md']);
  });

  it('holds a glob the project adds', async () => {
    const ctx = seed({ merge: { auto: 'always', hold_paths: ['docs/**'] } }, ['M docs/a.md']);
    await gate(ctx, 7);
    assert.deepEqual(job(ctx).mergeHolds, ['docs/a.md']);
  });

  it('hold_paths = [] merges a job changing CLAUDE.md and journals nothing', async () => {
    const ctx = seed({ merge: { auto: 'always', hold_paths: [] } }, ['M CLAUDE.md']);
    await gate(ctx, 7);
    assert.deepEqual(job(ctx).mergeHolds, []);
    await next(ctx);
    assert.equal(job(ctx).stage, 'done');
    assert.equal(holds(ctx).length, 0);
  });

  it('merge.auto = never: records the paths, journals no merge-hold, waits as before', async () => {
    const ctx = seed({ merge: { auto: 'never' } }, ['M CLAUDE.md']);
    await gate(ctx, 7);
    assert.deepEqual(job(ctx).mergeHolds, ['CLAUDE.md']);
    assert.equal(holds(ctx).length, 0);
    assert.equal(waitingFor(job(ctx), ctx.config, []), 'a person to merge the PR');
  });

  it('low-risk with a high-risk job journals no merge-hold', async () => {
    const ctx = seed({ merge: { auto: 'low-risk' } }, ['M CLAUDE.md'], 'high');
    await gate(ctx, 7);
    assert.equal(holds(ctx).length, 0);
  });

  it('a conflicting held PR still gets the conflict event', async () => {
    const ctx = seed({ merge: { auto: 'always' } }, ['M CLAUDE.md']);
    await gate(ctx, 7);
    writeFileSync(join(root, 'fixture', 'prs', '700.json'), JSON.stringify({ number: 700, branch: 'fix/x-#7', title: 't', body: 'b', draft: false, state: 'open', conflicting: true }));
    await next(ctx);
    assert.notEqual(job(ctx).stage, 'ready-to-merge');
  });
});

describe('a job gated before werk recorded holds', () => {
  it('is gated again, never merged unchecked', async () => {
    const ctx = seed({ merge: { auto: 'always' } }, ['M CLAUDE.md']);
    ctx.store.save({ ...job(ctx), stage: 'ready-to-merge', feedback: undefined, gated: { head: 'fixture-head-7', base: 'tip' } });
    assert.equal(job(ctx).mergeHolds, undefined);
    await next(ctx);
    assert.equal((await ctx.proposals.prState(700)).state, 'open');
    assert.notEqual(job(ctx).stage, 'done');
  });
});

describe('werkMerges', () => {
  it('splits the policy from the hold', () => {
    const cfg = config({ merge: { auto: 'always' } });
    const j = { ...newJob(1), mergeHolds: ['CLAUDE.md'] };
    assert.equal(mergePolicy(j, cfg), true);
    assert.equal(werkMerges(j, cfg), false);
    assert.equal(werkMerges({ ...j, mergeHolds: [] }, cfg), true);
    assert.equal(werkMerges(newJob(1), cfg), true);
  });

  it('counts a local approval only for the gated head it names', () => {
    const local = config({ merge: { via: 'local', auto: 'never' } });
    const j = { ...newJob(1), gated: { head: 'h1', base: 'b' }, approval: { by: 'Ada', head: 'h1' } };
    assert.equal(werkMerges(j, local), true);
    assert.equal(werkMerges({ ...j, gated: { head: 'h2', base: 'b' } }, local), false);
    assert.equal(werkMerges({ ...j, approval: undefined }, local), false);
    assert.equal(werkMerges({ ...newJob(1), approval: { by: 'Ada', head: 'h1' } }, local), false, 'no gated commit');
  });

  it('never reads an approval in PR mode', () => {
    const pr = config({ merge: { via: 'pr', auto: 'never' } });
    assert.equal(werkMerges({ ...newJob(1), gated: { head: 'h1', base: 'b' }, approval: { by: 'Ada', head: 'h1' } }, pr), false);
  });
});

describe('doctor', () => {
  it('warns when werk merges and the hold is off', () => {
    const c = holdCheck(config({ merge: { auto: 'always', hold_paths: [] } }));
    assert.equal(c.ok, true);
    assert.equal(c.warn, true);
    assert.match(c.detail, /without a person/);
  });
  it('is ok with the defaults, and with merge.auto = never', () => {
    assert.equal(holdCheck(config({ merge: { auto: 'always' } })).warn, undefined);
    assert.equal(holdCheck(config({ merge: { auto: 'never', hold_paths: [] } })).warn, undefined);
  });
});
