// `werk run` and `werk routine run` with routines, a stub command profile standing in for the agent.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { addIssue, fixture, journal, mark, registerHooks, root, stubCalls, werk } from './run-harness.js';

registerHooks();

const routine = (name: string, front = '', body = 'Look around.\n') => {
  mkdirSync(join(root, '.werk', 'routines'), { recursive: true });
  writeFileSync(join(root, '.werk', 'routines', `${name}.md`), `---\nevery: 7d\n${front}---\n${body}`);
};
const agentRoutine = (name = 'looker', front = '') => routine(name, `agent: stub\nmax_issues: 5\n${front}`);
const entries = (name: string) => (existsSync(join(root, '.werk', 'state', 'journal.jsonl')) ? journal() : []).filter((e) => e.routine === name);
const kinds = (name: string) => entries(name).map((e) => e.kind + (e.kind === 'report' ? (e.valid ? ' valid' : ' invalid') : ''));
const issues = () => readdirSync(join(fixture, 'issues')).filter((f) => f.endsWith('.json'));
const checkouts = () => (existsSync(join(fixture, 'base-checkouts')) ? readdirSync(join(fixture, 'base-checkouts')) : []);

describe('werk run with routines', () => {
  it('runs a due agent routine on an empty board and files its proposals', () => {
    agentRoutine();
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /routine looker: filed #1, #2/);
    assert.equal(stubCalls('routine'), 1);
    assert.deepEqual(kinds('looker'), ['started', 'filed', 'filed', 'report valid']);
    assert.deepEqual(issues(), ['1.json', '2.json']);
    assert.deepEqual(checkouts(), []);
    assert.match(r.err, /routine looker: started \(command stub-agent\)/);
    const again = werk('run');
    assert.equal(again.code, 0, again.err);
    assert.equal(stubCalls('routine'), 1, 'not due again');
    assert.match(again.out, /nothing to do/);
  });

  it('files the proposals of a noop as nothing, and says noop', () => {
    agentRoutine();
    mark('routine-noop');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /routine looker: noop/);
    assert.deepEqual(issues(), []);
    assert.deepEqual(kinds('looker'), ['started', 'report valid']);
  });

  it('starts no routine with --no-routines or --once, or with --only', () => {
    agentRoutine();
    for (const args of [['run', '--no-routines'], ['run', '--once'], ['run', '--only', '5']]) {
      const r = werk(...args);
      assert.equal(r.code, 0, r.err);
    }
    assert.deepEqual(entries('looker'), []);
    assert.equal(stubCalls('routine'), 0);
  });

  it('runs the routines after the issues, not before', () => {
    agentRoutine();
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    const j = journal();
    const first = j.findIndex((e) => e.routine === 'looker');
    const last = j.findLastIndex((e) => e.issue === 7);
    assert.ok(first > last, 'the routine started after the issue was done with');
  });

  it('runs a command routine without an agent', () => {
    routine('cmd', 'command: echo \'{"title":"From a command","body":"b"}\'\n', '');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /routine cmd: done/);
    assert.deepEqual(issues(), ['1.json']);
    assert.equal(stubCalls('routine'), 0);
    assert.deepEqual(kinds('cmd'), ['started', 'filed', 'report valid']);
  });

  it('reruns a rejected result once with the rejection in the prompt, then files', () => {
    agentRoutine();
    mark('routine-invalid-first');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stubCalls('routine'), 2);
    assert.deepEqual(kinds('looker'), ['started', 'report invalid', 'filed', 'filed', 'report valid']);
    assert.match(r.err, /routine looker: result rejected, starting again/);
  });

  it('abandons the attempt after a second rejection: no issue, no retry until due, run still exits cleanly', () => {
    agentRoutine();
    mark('routine-invalid');
    const r = werk('run');
    assert.equal(stubCalls('routine'), 2);
    assert.deepEqual(kinds('looker'), ['started', 'report invalid', 'report invalid', 'abandoned']);
    assert.deepEqual(issues(), []);
    assert.deepEqual(checkouts(), []);
    assert.doesNotMatch(r.err, /needs-human/);
    assert.equal(werk('run').code, 0);
    assert.equal(stubCalls('routine'), 2, 'an abandoned attempt counts as the attempt: not due until every');
  });

  it('abandons the attempt when the agent writes no result, without a rerun', () => {
    agentRoutine();
    mark('routine-none');
    const r = werk('run');
    assert.equal(stubCalls('routine'), 1);
    assert.deepEqual(kinds('looker'), ['started', 'abandoned']);
    assert.deepEqual(checkouts(), []);
    assert.equal(r.code, 0, 'a routine failure is journaled and said, and does not fail the run');
    assert.match(r.err, /routine looker: .*does not exist/);
  });

  it('holds per_run: two due routines, one per run', () => {
    agentRoutine('a');
    agentRoutine('b');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stubCalls('routine'), 1);
    assert.deepEqual([entries('a').length > 0, entries('b').length > 0], [true, false]);
  });
});

describe('werk routine run', () => {
  it('runs an agent routine to the end: exit 0 and the filing in its output', () => {
    agentRoutine();
    const r = werk('--json', 'routine', 'run', 'looker');
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { routine: 'looker', stage: 'routine', filed: [1, 2], skipped: [] });
    assert.deepEqual(kinds('looker'), ['started', 'filed', 'filed', 'report valid']);
    assert.deepEqual(checkouts(), []);
  });

  it('runs a routine that is not due: the command ignores when it is due', () => {
    agentRoutine();
    assert.equal(werk('routine', 'run', 'looker').code, 0);
    assert.equal(werk('routine', 'run', 'looker').code, 0, 'a second run is allowed right away');
    assert.equal(stubCalls('routine'), 2);
  });

  it('exits 1 for an agent routine whose result is rejected twice, and 0 for a noop', () => {
    agentRoutine();
    mark('routine-invalid');
    const r = werk('routine', 'run', 'looker');
    assert.equal(r.code, 1, r.err);
    assert.deepEqual(kinds('looker'), ['started', 'report invalid', 'report invalid', 'abandoned']);
  });

  it('exits 1 when the agent writes nothing', () => {
    agentRoutine();
    mark('routine-none');
    const r = werk('routine', 'run', 'looker');
    assert.equal(r.code, 1, r.err);
    assert.deepEqual(kinds('looker'), ['started', 'abandoned']);
  });

  it('exits 2 for an unknown routine', () => {
    assert.equal(werk('routine', 'run', 'nope').code, 2);
  });

  it('--dry-run makes no attempt and does not call the agent', () => {
    agentRoutine();
    const r = werk('--json', 'routine', 'run', 'looker', '--dry-run');
    assert.equal(r.code, 0, r.err);
    assert.match(JSON.parse(r.out).prompt, /Look around\./);
    assert.equal(stubCalls('routine'), 0);
    assert.deepEqual(entries('looker'), []);
    assert.deepEqual(checkouts(), []);
  });
});
