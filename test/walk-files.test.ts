// A job on the files source from `status: ready` to done: the fixture forge and worktrees stand in for GitHub, FilesSource holds the issues.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parseConfig } from '../src/config.js';
import { advance, gate, makeCtx, next, report, type Ctx } from '../src/engine.js';
import { FilesSource } from '../src/files.js';
import { BASE_CONFIG } from './helpers.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-walk-files-'));
  mkdirSync(join(root, '.werk', 'issues'), { recursive: true });
  mkdirSync(join(root, 'fixture', 'prs'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const issuesDir = () => join(root, '.werk', 'issues');
const file = (name: string) => readFileSync(join(issuesDir(), name), 'utf8');
const status = (name: string): string => /^status: (.*)$/m.exec(file(name))![1]!;
const BODY = '# Add the thing\n\nA body with a rule\n---\nand a "status: done" line.\n';
const ISSUE = `---\nstatus: ready\nlabels: [enhancement]\ncreated: 2026-12-31T14:00:00Z\nauthor: chris\nowner: bob\nclosed_as:\n---\n${BODY}`;

/** The fixture ctx with its config and source replaced by the files source. */
function filesCtx(over: Record<string, unknown> = {}): Ctx {
  const ctx = makeCtx(root, parseConfig({ ...structuredClone(BASE_CONFIG), reviewers: [{ name: 'code', agent: 'fast' }], gate: { command: 'true' }, ...over }));
  ctx.config = parseConfig({ ...structuredClone(BASE_CONFIG), reviewers: [{ name: 'code', agent: 'fast' }], gate: { command: 'true' }, ...over, source: { kind: 'files' } });
  ctx.source = new FilesSource(root);
  return ctx;
}

const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));

/** Takes issue 1 from ready into ready-to-merge, with the code reviewer's findings. Returns the job. */
async function toReadyToMerge(ctx: Ctx, findings: unknown[] = []) {
  const steps: string[] = [status('1-add-the-thing.md')];
  const [intake] = await next(ctx);
  assert.equal(intake!.stage, 'intake');
  assert.match(readFileSync(intake!.prompt_file!, 'utf8'), /^You are the \*\*intake\*\* reviewer for issue W-1:/);
  assert.match(readFileSync(intake!.prompt_file!, 'utf8'), /W-1 Add the thing\nauthor: chris/);
  steps.push(status('1-add-the-thing.md'));
  write(intake!.result_file!, { verdict: 'accept', type: 'feature', slug: 'thing', risk: 'low', flags: [] });
  await report(ctx, 1, {});
  const [spec] = await next(ctx);
  write(spec!.result_file!, { spec_markdown: '# Spec\n\n## Goal\n\nDo it.' });
  await report(ctx, 1, {});
  steps.push(status('1-add-the-thing.md'));
  const [build] = await next(ctx);
  write(build!.result_file!, { verdict: 'done', pr_title: 'Add the thing', pr_body: 'It adds the thing.' });
  await report(ctx, 1, {});
  assert.equal((await gate(ctx, 1)).stage, 'review');
  const [review] = await next(ctx);
  write(review!.result_file!, { verdict: 'approve', findings });
  await report(ctx, 1, { reviewer: 'code' });
  return { job: ctx.store.get(1)!, steps };
}

describe('files source, issue to done', () => {
  it('writes status into the frontmatter at each step, puts werk text in the log file and closes as completed', async () => {
    writeFileSync(join(issuesDir(), '1-add-the-thing.md'), ISSUE);
    const ctx = filesCtx();
    const { job, steps } = await toReadyToMerge(ctx);
    assert.deepEqual(steps, ['ready', 'in_progress', 'in_progress']);
    assert.equal(job.stage, 'ready-to-merge');
    assert.equal(status('1-add-the-thing.md'), 'ready_to_merge');
    assert.equal(job.branch, 'feature/thing-W-1');

    const pr = JSON.parse(readFileSync(join(root, 'fixture', 'prs', `${job.pr!.number}.json`), 'utf8'));
    assert.ok(pr.body.endsWith('\n\nwerk: W-1 Add the thing'), pr.body);
    assert.ok(!pr.body.includes('Closes #'));

    write(join(root, 'fixture', 'prs', `${job.pr!.number}.json`), { ...pr, draft: false, state: 'merged' });
    await next(ctx);
    assert.equal(ctx.store.get(1)!.stage, 'done');
    const done = file('1-add-the-thing.md');
    assert.equal(status('1-add-the-thing.md'), 'done');
    assert.match(done, /^closed_as: completed$/m);
    assert.equal(done, ISSUE.replace('status: ready', 'status: done').replace('closed_as:', 'closed_as: completed'));
    assert.equal(done.slice(done.indexOf('# Add the thing')), BODY);

    const log = file('1.log.md');
    assert.ok(log.startsWith('<!-- werk:sticky -->\n**werk** · stage: `done`'));
    assert.equal(log.split('<!-- werk:sticky -->').length - 1, 2);
    const comments = (await ctx.source.get(1)).comments;
    assert.ok(comments.some((c) => c.author === 'werk' && c.body.includes('## Goal')), 'the spec is a comment');
    assert.deepEqual(readdirSync(issuesDir()).sort(), ['1-add-the-thing.md', '1.log.md']);
  });

  it('review.should = "file" files the follow-up above the job and its PR with status backlog', async () => {
    writeFileSync(join(issuesDir(), '1-add-the-thing.md'), ISSUE);
    const ctx = filesCtx({ review: { should: 'file' } });
    const { job } = await toReadyToMerge(ctx, [{ file: 'src/a.ts', line: 4, severity: 'should', summary: 'name it better' }]);
    // Above the highest number in state: job 1 and its PR (the fixture's are numbered from 1000).
    const n = job.pr!.number + 1;
    const name = readdirSync(issuesDir()).find((f) => f.startsWith(`${n}-`))!;
    assert.ok(name);
    assert.equal(status(name), 'backlog');
    const text = file(name);
    assert.match(text, /^author: werk$/m);
    assert.match(text, /\n# name it better\n\nFollow-up to W-1 \(PR #\d+\): /);
    assert.equal((await ctx.source.get(n)).status, null);
  });

  it('a person setting status ready again restarts a finished job', async () => {
    writeFileSync(join(issuesDir(), '1-add-the-thing.md'), ISSUE.replace('status: ready', 'status: done').replace('closed_as:', 'closed_as: completed'));
    const src = new FilesSource(root);
    await src.setStatus(1, 'ready');
    assert.match(file('1-add-the-thing.md'), /^status: ready$/m);
    assert.match(file('1-add-the-thing.md'), /^closed_as:$/m);
    assert.equal((await src.ready()).length, 1);
  });

  it('messages name the issue as W-n', async () => {
    writeFileSync(join(issuesDir(), '1-add-the-thing.md'), ISSUE);
    const ctx = filesCtx();
    await assert.rejects(report(ctx, 5, {}), /W-5/);
    await assert.rejects(advance(ctx, { ...(await import('../src/types.js')).newJob(1), stage: 'build' }, { type: 'release' }), /issue W-1 is not held/);
  });
});
