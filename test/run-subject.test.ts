// The runner's per-action code on a routine subject: paths, handler calls, the one rerun and the stall and loop stops,
// with no job in the store. A stub handler stands in for what #264 defines.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { type Action, type Ctx, makeCtx } from '../src/engine.js';
import type { JournalEntry } from '../src/journal.js';
import { createRunner, type Handlers, type SubjectHandler } from '../src/run.js';
import { config } from './helpers.js';

let root: string;
let ctx: Ctx;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-subject-'));
  mkdirSync(join(root, 'fixture'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const dir = () => join(root, '.werk', 'state', 'routines', 'stub');

/** Records what the runner asks of the handler; `invalid` results come first, then valid ones. */
function stub(invalid: string[] = []) {
  const calls: { method: string; args: unknown }[] = [];
  const handler: SubjectHandler = {
    started: (a, session) => void calls.push({ method: 'started', args: { stage: a.stage, session } }),
    parseResult: (_a, text) => {
      calls.push({ method: 'parseResult', args: text });
      const error = invalid.shift();
      return error === undefined ? { ok: true } : { ok: false, error };
    },
    report: async (a, opts) => {
      calls.push({ method: 'report', args: { reviewer: a.reviewer, ...opts } });
      return { stage: 'done' };
    },
    stopped: async (_a, opts) => {
      calls.push({ method: 'stopped', args: opts });
      return { stage: 'needs-human' };
    },
  };
  const handlers: Handlers = () => handler;
  return { calls, handlers };
}

function setup(run: Record<string, unknown> = {}): Ctx {
  ctx = makeCtx(root, config({ source: { kind: 'fixture', dir: 'fixture' }, run }));
  return ctx;
}

function routineAction(over: Partial<Action> = {}): Action {
  return {
    subject: { routine: 'stub' },
    stage: 'routine',
    kind: 'agent',
    agent: { profile: 'p', command: 'unused' },
    worktree: null,
    cwd: root,
    prompt_file: join(dir(), 'routine.prompt.md'),
    result_file: join(dir(), 'routine.result.json'),
    session: null,
    return: null,
    runner: 'plain',
    ...over,
  };
}

const hooks = () => ({ halted: () => false, interrupted: () => false, fail: () => {} });
const jsonFiles = () => readdirSync(join(root, '.werk', 'state')).filter((f) => f.endsWith('.json'));
const journal = () => readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as JournalEntry);

describe('a routine action through createRunner', () => {
  it('logs the command to the routine run log, calls started once, then parseResult and report', async () => {
    const c = setup();
    const { calls, handlers } = stub();
    const rt = createRunner(c, hooks(), handlers);
    mkdirSync(dir(), { recursive: true });
    const a = routineAction({ agent: { profile: 'p', command: `echo from-the-command; echo '{}' > '${join(dir(), 'routine.result.json')}'` } });
    const r = rt.launch(a);
    assert.equal(await r.child.done, 0);
    assert.equal(r.log, join(dir(), 'routine.run.log'));
    assert.match(readFileSync(r.log, 'utf8'), /from-the-command/);
    assert.deepEqual(calls.filter((x) => x.method === 'started'), [{ method: 'started', args: { stage: 'routine', session: undefined } }]);

    const f = await rt.finishAgent(a);
    assert.deepEqual(f, { kind: 'reported', out: { stage: 'done' } });
    assert.deepEqual(calls.map((x) => x.method), ['started', 'parseResult', 'report']);
    assert.equal(calls[1]!.args, '{}\n');
    assert.deepEqual(jsonFiles(), []);
  });

  it('reruns once with the rejection paragraph appended to the prompt, journaling the invalid report under the routine', async () => {
    const c = setup();
    const { calls, handlers } = stub(['no good']);
    const rt = createRunner(c, hooks(), handlers);
    mkdirSync(dir(), { recursive: true });
    const a = routineAction({ agent: { profile: 'p', command: `echo '{}' > '${join(dir(), 'routine.result.json')}'` } });
    writeFileSync(a.prompt_file!, 'do the thing\n');
    await rt.launch(a).child.done;

    const first = await rt.finishAgent(a);
    assert.equal(first.kind, 'rerun');
    const paragraph = (first as { paragraph: string }).paragraph;
    assert.match(paragraph, /werk rejected your result: invalid routine result for routine stub: no good/);
    assert.equal(readFileSync(a.prompt_file!, 'utf8'), `do the thing\n\n\n${paragraph}\n`);
    const entries = journal();
    assert.deepEqual(entries.map((e) => [e.kind, e.routine, e.issue]), [['report', 'stub', undefined]]);
    const report = entries[0]!;
    assert.ok(report.kind === 'report' && !report.valid && report.error === 'no good');

    const again = rt.rerun(a, paragraph);
    assert.ok(again);
    await again.child.done;
    assert.deepEqual(await rt.finishAgent(a), { kind: 'reported', out: { stage: 'done' } });
    assert.equal(calls.filter((x) => x.method === 'report').length, 1);
    assert.equal(calls.filter((x) => x.method === 'started').length, 2);
    assert.deepEqual(jsonFiles(), []);
  });

  it('leaves a routine rejected twice for a person, journaled as abandoned', async () => {
    const c = setup();
    const { handlers } = stub(['bad', 'worse']);
    const rt = createRunner(c, hooks(), handlers);
    mkdirSync(dir(), { recursive: true });
    const a = routineAction();
    writeFileSync(a.result_file!, '{}');
    writeFileSync(a.prompt_file!, 'p\n');
    assert.equal((await rt.finishAgent(a)).kind, 'rerun');
    const f = await rt.finishAgent(a);
    assert.equal(f.kind, 'abandoned');
    const last = journal().at(-1)!;
    assert.equal(last.kind, 'abandoned');
    assert.equal(last.routine, 'stub');
    assert.equal(last.issue, undefined);
  });

  it('stops a looping model agent through the handler, not the engine', async () => {
    const script = join(root, 'loop.mjs');
    writeFileSync(script, `const call = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo loop' } }] } };\nfor (let i = 0; i < 4; i++) console.log(JSON.stringify(call));\nsetInterval(() => {}, 1000);\n`);
    const c = setup({ model_command: `node ${script}`, loop_repeats: 3 });
    const { calls, handlers } = stub();
    const rt = createRunner(c, hooks(), handlers);
    mkdirSync(dir(), { recursive: true });
    const a = routineAction({ agent: { profile: 'm', model: 'm1' } });
    const plan = rt.modelPlan(a);
    assert.ok(plan);
    const r = rt.launch(a, plan);
    await r.child.done;
    assert.equal(r.killed, true);
    assert.deepEqual(await r.stop, { kind: 'stopped', stage: 'needs-human' });
    const stopped = calls.filter((x) => x.method === 'stopped');
    assert.equal(stopped.length, 1);
    assert.equal((stopped[0]!.args as { why: string }).why, 'loop');
    assert.match((stopped[0]!.args as { reason: string }).reason, /routine looped: the same tool call/);
    assert.match(readFileSync(join(root, '.werk', 'state', 'live', 'routines', 'stub', 'routine.log'), 'utf8'), /stopped: routine looped/);
    assert.equal(existsSync(join(root, '.werk', 'state', 'live', 'stub')), false);
    assert.deepEqual(jsonFiles(), []);
  });

  it('stops a stalled model agent through the handler', async () => {
    const script = join(root, 'stall.mjs');
    writeFileSync(script, `console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'm1' }));\nsetInterval(() => {}, 1000);\n`);
    const c = setup({ model_command: `node ${script}`, stall_minutes: 0.01 });
    const { calls, handlers } = stub();
    const rt = createRunner(c, hooks(), handlers);
    mkdirSync(dir(), { recursive: true });
    const a = routineAction({ agent: { profile: 'm', model: 'm1' } });
    const r = rt.launch(a, rt.modelPlan(a)!);
    await r.child.done;
    assert.deepEqual(await r.stop, { kind: 'stopped', stage: 'needs-human' });
    const stopped = calls.filter((x) => x.method === 'stopped');
    assert.equal(stopped.length, 1);
    assert.deepEqual({ ...(stopped[0]!.args as object), reason: undefined }, { session: 's1', why: 'stall', reason: undefined });
    assert.deepEqual(jsonFiles(), []);
  });

  it('hands a routine to the real handler: a result file that is not a routine result is rejected, no `no routine` refusal', async () => {
    const c = setup();
    const rt = createRunner(c, hooks());
    mkdirSync(dir(), { recursive: true });
    const a = routineAction({ agent: { profile: 'p', command: 'true' } });
    writeFileSync(a.result_file!, '{}');
    const f = await rt.finishAgent(a);
    assert.equal(f.kind, 'rerun', 'the first invalid result is rerun once');
  });
});
