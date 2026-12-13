// Reviewer-trigger wiring in advance: what is fetched for routing, and only when some reviewer needs it.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { advance, findingAddressed, makeCtx, type Ctx } from '../src/engine.js';
import { type Job, newJob } from '../src/types.js';
import { config } from './helpers.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-engine-'));
  mkdirSync(join(root, 'fixture', 'issues'), { recursive: true });
  mkdirSync(join(root, 'fixture', 'changed'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const reviewers = (...extra: Record<string, unknown>[]) => ({ reviewers: [{ name: 'code', agent: 'fast' }, ...extra] });

/** A context on the fixture root whose `source.get` and `forge.changedLines` count their calls. */
function setup(over: Record<string, unknown>, labels: string[], lines: number) {
  writeFileSync(join(root, 'fixture', 'issues', '7.json'), JSON.stringify({ title: 'T', body: 'b', author: 'a', labels, comments: [], status: 'ready' }));
  writeFileSync(join(root, 'fixture', 'changed', '7.lines'), String(lines));
  const ctx: Ctx = makeCtx(root, config(over));
  const calls = { get: 0, changedLines: 0 };
  const get = ctx.source.get.bind(ctx.source);
  ctx.source.get = (n) => (calls.get++, get(n));
  const changedLines = ctx.forge.changedLines.bind(ctx.forge);
  ctx.forge.changedLines = (w) => (calls.changedLines++, changedLines(w));
  return { ctx, calls };
}

const enterReview = (ctx: Ctx): Promise<Job> => {
  const job: Job = { ...newJob(7), stage: 'gate', branch: 'fix/x-#7', worktree: join(root, 'wt-#7'), prText: { pr_title: 'T', pr_body: 'B' }, intake: { verdict: 'accept', type: 'fix', slug: 'x', risk: 'low', flags: [] } };
  return advance(ctx, job, { type: 'gate', pass: true, log: '' });
};

describe('advance into review', () => {
  it('fetches neither labels nor changed lines when no reviewer needs them', async () => {
    const { ctx, calls } = setup(reviewers({ name: 'ux', agent: 'fast', flags: ['ui'] }), ['perf'], 500);
    const job = await enterReview(ctx);
    assert.equal(job.stage, 'review');
    assert.deepEqual(job.review.pending, ['code']);
    assert.deepEqual(calls, { get: 0, changedLines: 0 });
  });

  it('fetches the issue once for a reviewer with labels, and routes by them case-insensitively', async () => {
    const over = reviewers({ name: 'perf', agent: 'fast', labels: ['perf'] });
    const hit = setup(over, ['Perf'], 0);
    assert.deepEqual((await enterReview(hit.ctx)).review.pending, ['code', 'perf']);
    assert.deepEqual(hit.calls, { get: 1, changedLines: 0 });
    const miss = setup(over, [], 0);
    assert.deepEqual((await enterReview(miss.ctx)).review.pending, ['code']);
    assert.deepEqual(miss.calls, { get: 1, changedLines: 0 });
  });

  it('counts changed lines for a reviewer with min_diff_lines, and routes by them', async () => {
    const over = reviewers({ name: 'big', agent: 'fast', min_diff_lines: 100 });
    const big = setup(over, [], 150);
    assert.deepEqual((await enterReview(big.ctx)).review.pending, ['code', 'big']);
    assert.deepEqual(big.calls, { get: 0, changedLines: 1 });
    const small = setup(over, [], 50);
    assert.deepEqual((await enterReview(small.ctx)).review.pending, ['code']);
    assert.deepEqual(small.calls, { get: 0, changedLines: 1 });
  });
});

describe('findingAddressed', () => {
  const ranges = [{ file: 'a.ts', start: 10, end: 12 }];
  const f = (file: string, line: number) => ({ file, line });
  it('is true inside a range and within 3 lines of it, false 4 lines beyond', () => {
    assert.equal(findingAddressed(f('a.ts', 11), ranges), true);
    assert.equal(findingAddressed(f('a.ts', 15), ranges), true);
    assert.equal(findingAddressed(f('a.ts', 7), ranges), true);
    assert.equal(findingAddressed(f('a.ts', 16), ranges), false);
    assert.equal(findingAddressed(f('a.ts', 6), ranges), false);
  });
  it('is false when only another file changed', () => {
    assert.equal(findingAddressed(f('b.ts', 11), ranges), false);
    assert.equal(findingAddressed(f('b.ts', 0), ranges), false);
    assert.equal(findingAddressed(f('a.ts', 11), []), false);
  });
  it('is true for line 0 when the file changed at all', () => {
    assert.equal(findingAddressed(f('a.ts', 0), [{ file: 'a.ts', start: 900, end: 900 }]), true);
  });
  it('is unknown without a file or without ranges', () => {
    assert.equal(findingAddressed(f('', 0), ranges), undefined);
    assert.equal(findingAddressed(f('a.ts', 11), null), undefined);
  });
});
