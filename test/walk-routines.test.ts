// Routines through the real CLI on the fixture source: the hand-out of `werk next`, `werk routine run`, `werk report routine:<name>` and `werk routines`.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { JournalEntry } from '../src/journal.js';
import { newJob } from '../src/types.js';
import { CLI, CONFIG, walkHelpers } from './walk-harness.js';

let root: string;
const { fixture, werk, ok, write, addIssue } = walkHelpers(() => root);

beforeEach(() => setup());
afterEach(() => rmSync(root, { recursive: true, force: true }));

function setup(extra = '') {
  root = mkdtempSync(join(tmpdir(), 'werk-walk-routines-'));
  mkdirSync(join(root, '.werk', 'routines'), { recursive: true });
  writeFileSync(join(root, '.werk', 'config.toml'), CONFIG + extra);
  mkdirSync(join(fixture(), 'issues'), { recursive: true });
  mkdirSync(join(fixture(), 'changed'));
}

const routine = (name: string, front: string, body = '') => writeFileSync(join(root, '.werk', 'routines', `${name}.md`), `---\n${front}---\n${body}`);
/** A command routine that prints the proposals in `proposals-<name>.ndjson`. */
const commandRoutine = (name: string, front = '', proposals: unknown[] | string = []) => {
  writeFileSync(join(root, `proposals-${name}.ndjson`), typeof proposals === 'string' ? proposals : proposals.map((p) => JSON.stringify(p)).join('\n'));
  routine(name, `every: 7d\ncommand: cat ${join(root, `proposals-${name}.ndjson`)}\n${front}`);
};
const proposal = (title: string, fingerprint?: string) => ({ title, body: `About ${title}.`, ...(fingerprint ? { fingerprint } : {}) });
const journal = (): JournalEntry[] => (existsSync(join(root, '.werk', 'state', 'journal.jsonl')) ? readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as JournalEntry) : []);
const of = (name: string) => journal().filter((e) => e.routine === name);
const kinds = (name: string) => of(name).map((e) => e.kind + (e.kind === 'report' ? (e.valid ? ' valid' : ' invalid') : ''));
const issueFile = (n: number) => JSON.parse(readFileSync(join(fixture(), 'issues', `${n}.json`), 'utf8')) as { title: string; body: string; labels: string[]; status: unknown; backlog?: boolean; open?: boolean; closed_as?: string };
const issueNumbers = () => readdirSync(join(fixture(), 'issues')).map((f) => Number(f.slice(0, -5))).sort((a, b) => a - b);
const attemptOf = (action: { command: string }) => /--attempt (\S+)$/.exec(action.command)![1]!;
const checkouts = () => (existsSync(join(fixture(), 'base-checkouts')) ? readdirSync(join(fixture(), 'base-checkouts')) : []);
const closeIssue = (n: number, closedAs: string) => write(join(fixture(), 'issues', `${n}.json`), { ...issueFile(n), open: false, closed_as: closedAs });

describe('handing out a command routine', () => {
  it('hands out one on an empty board; running it files at most max_issues Backlog issues; the next call hands out nothing', () => {
    commandRoutine('deps', 'labels: [enhancement]\n', [proposal('Update left-pad', 'left-pad'), proposal('Update right-pad', 'right-pad')]);
    const actions = ok('next');
    assert.equal(actions.length, 1);
    const [a] = actions;
    assert.deepEqual([a.routine, a.issue, a.stage, a.kind, a.worktree], ['deps', undefined, 'routine', 'exec', null]);
    assert.match(a.command, new RegExp(`^werk -C ${root.replaceAll('/', '\\/')} routine run deps --attempt [0-9a-f-]{36}$`));
    assert.deepEqual(kinds('deps'), ['started']);
    const started = of('deps')[0]!;
    assert.ok(started.kind === 'started' && started.attempt === attemptOf(a) && started.command === 'cat');

    const r = werk('routine', 'run', 'deps', '--attempt', attemptOf(a));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.out, { routine: 'deps', stage: 'routine', filed: [1], skipped: [{ title: 'Update right-pad', why: 'over max_issues (1)' }] });
    assert.deepEqual(issueNumbers(), [1]);
    const filed = issueFile(1);
    assert.deepEqual([filed.title, filed.labels, filed.status, filed.backlog], ['Update left-pad', ['routine', 'enhancement'], null, true]);
    assert.ok(filed.body.startsWith('Filed by routine `deps` from automated input; review before moving to Ready.\n\nAbout Update left-pad.'));
    assert.ok(filed.body.endsWith('<!-- werk:routine name=deps fp=left-pad -->'));
    assert.deepEqual(kinds('deps'), ['started', 'filed', 'report valid']);
    const line = of('deps')[1]!;
    assert.ok(line.kind === 'filed' && line.fp === 'left-pad' && line.number === 1 && line.title === 'Update left-pad');
    assert.equal(checkouts().length, 0, 'the checkout is removed');
    assert.deepEqual(ok('next'), [], 'not due again');
    assert.deepEqual(werk('log', 'routine:deps').out.map((e: { kind: string }) => e.kind), ['started', 'filed', 'report']);
  });

  it('hands out the due routine only when nothing else is going on', () => {
    commandRoutine('deps', '', [proposal('A')]);
    addIssue(7, 'ready');
    const [intake, ...rest] = ok('next');
    assert.deepEqual([intake.issue, intake.stage, rest.length], [7, 'intake', 0], 'a ready issue: its action, no routine');
    assert.deepEqual(of('deps'), []);
  });

  it('hands out none with --only, none with --no-routines, and none while a job waits on checks', () => {
    setup('[merge]\nauto = "always"\n');
    commandRoutine('deps', '', [proposal('A')]);
    assert.deepEqual(ok('next', '--only', '5'), []);
    assert.deepEqual(ok('next', '--no-routines'), []);
    assert.deepEqual(of('deps'), []);

    addIssue(9, 'in_review');
    mkdirSync(join(fixture(), 'prs'), { recursive: true });
    write(join(fixture(), 'prs', '1000.json'), { number: 1000, branch: 'fix/x-#9', title: 't', body: '', draft: false, state: 'open', checks: 'pending' });
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    write(join(root, '.werk', 'state', '9.json'), { ...newJob(9), stage: 'ready-to-merge', branch: 'fix/x-#9', worktree: join(root, 'w-#9'), pr: { number: 1000, url: 'fixture://pr/1000' } });
    assert.equal(ok('status')[0].waiting_on, 'checks');
    assert.deepEqual(ok('next'), []);
    assert.deepEqual(of('deps'), []);

    write(join(fixture(), 'prs', '1000.json'), { number: 1000, branch: 'fix/x-#9', title: 't', body: '', draft: false, state: 'merged' });
    assert.equal(ok('next').length, 1, 'the job is merged and nothing waits on checks any more');
  });

  it('counts per_run per run start: one routine, none once it finished, the second for a later run', () => {
    setup('[routines]\nper_run = 1\n');
    commandRoutine('a', '', [proposal('From a')]);
    commandRoutine('b', '', [proposal('From b')]);
    const start = new Date(Date.now() - 1000).toISOString();
    const [first] = ok('next', '--run-start', start);
    assert.equal(first.routine, 'a', 'by name');
    assert.deepEqual(ok('next', '--run-start', start), [], 'a runs');
    assert.equal(werk('routine', 'run', 'a', '--attempt', attemptOf(first)).code, 0);
    assert.deepEqual(ok('next', '--run-start', start), [], 'a finished, and the run started it');
    const later = new Date(Date.now() + 1000).toISOString();
    const [second, ...more] = ok('next', '--run-start', later);
    assert.deepEqual([second.routine, more.length], ['b', 0]);
  });

  it('without a run start, per_run is what may run at once', () => {
    setup('[routines]\nper_run = 2\n');
    for (const n of ['a', 'b', 'c']) commandRoutine(n, '', [proposal(n)]);
    assert.deepEqual(ok('next').map((a: { routine: string }) => a.routine), ['a', 'b']);
    assert.deepEqual(ok('next'), [], 'two run');
  });

  it('hands out a routine once when two werk next processes start at once', async () => {
    commandRoutine('deps', '', [proposal('A')]);
    const run = () =>
      new Promise<unknown[]>((resolve) => {
        const p = spawn(process.execPath, [CLI, '-C', root, '--json', 'next'], { env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'claude') } });
        let out = '';
        p.stdout.on('data', (d: Buffer) => (out += d));
        p.on('close', () => resolve(JSON.parse(out) as unknown[]));
      });
    const results = await Promise.all([run(), run(), run()]);
    assert.equal(results.flat().length, 1);
    assert.equal(journal().filter((e) => e.kind === 'started').length, 1);
  });

  it('refuses a bad --run-start', () => {
    assert.deepEqual(werk('next', '--run-start', 'yesterday').out, { error: '--run-start needs an ISO time like "2026-12-12T09:30:00Z", got "yesterday"' });
    assert.equal(werk('next', '--run-start', 'yesterday').code, 2);
  });
});

describe('werk routine run', () => {
  it('stops a command that outlives its timeout, journals abandoned, exits 1 and removes the checkout', () => {
    routine('slow', 'every: 7d\ncommand: sleep 30\ntimeout: 1s\n');
    const t0 = Date.now();
    const r = werk('routine', 'run', 'slow');
    assert.ok(Date.now() - t0 < 15_000);
    assert.equal(r.code, 1);
    assert.deepEqual(r.out, { error: 'routine slow failed: timed out after 1s' });
    assert.deepEqual(kinds('slow'), ['started', 'abandoned']);
    assert.deepEqual(checkouts(), []);
    assert.deepEqual(issueNumbers(), []);
  });

  it('fails the whole attempt on an invalid line and files nothing; empty stdout is a noop', () => {
    commandRoutine('bad', 'max_issues: 5\n', `${JSON.stringify(proposal('Fine'))}\nnot json\n`);
    const r = werk('routine', 'run', 'bad');
    assert.equal(r.code, 1);
    assert.match(r.out.error, /^routine bad failed: stdout line 2 is not valid JSON/);
    assert.deepEqual(issueNumbers(), []);
    assert.deepEqual(kinds('bad'), ['started', 'abandoned']);

    commandRoutine('quiet', '', '');
    const q = werk('routine', 'run', 'quiet');
    assert.equal(q.code, 0, q.stderr);
    assert.deepEqual(q.out, { routine: 'quiet', stage: 'routine', filed: [], skipped: [] });
    assert.deepEqual(kinds('quiet'), ['started', 'report valid']);
    assert.deepEqual(issueNumbers(), []);
  });

  it('fails on a non-zero exit and on a command that is not there', () => {
    routine('exits', 'every: 7d\ncommand: echo oops >&2; exit 3\n');
    assert.deepEqual(werk('routine', 'run', 'exits').out, { error: 'routine exits failed: exit 3' });
    assert.match(readFileSync(join(root, '.werk', 'state', 'routines', 'exits', 'routine.run.log'), 'utf8'), /oops/);
    routine('gone', 'every: 7d\ncommand: /no/such/program\n');
    const g = werk('routine', 'run', 'gone');
    assert.equal(g.code, 1);
    assert.match(g.out.error, /^routine gone failed: exit 127$/);
    assert.deepEqual(kinds('gone'), ['started', 'abandoned']);
  });

  it('stops a command that prints more than 1 MiB', () => {
    routine('loud', 'every: 7d\ncommand: yes "{\\"title\\":\\"x\\",\\"body\\":\\"y\\"}"\n');
    const r = werk('routine', 'run', 'loud');
    assert.equal(r.code, 1);
    assert.deepEqual(r.out, { error: 'routine loud failed: stdout is longer than 1 MiB' });
    assert.deepEqual(issueNumbers(), []);
  });

  it('does not file again while the issue is open or after not_planned, and files again after completed', () => {
    commandRoutine('deps', '', [proposal('Update left-pad', 'left-pad')]);
    assert.deepEqual(werk('routine', 'run', 'deps').out.filed, [1]);
    const skipped = (): string[] => werk('routine', 'run', 'deps').out.skipped.map((s: { why: string }) => s.why);
    assert.deepEqual(skipped(), ['#1 was filed for it and is open']);
    closeIssue(1, 'not_planned');
    assert.deepEqual(skipped(), ['#1 was filed for it and is closed as not_planned']);
    closeIssue(1, 'duplicate');
    assert.deepEqual(skipped(), ['#1 was filed for it and is closed as duplicate']);
    closeIssue(1, 'completed');
    assert.deepEqual(werk('routine', 'run', 'deps').out.filed, [2]);
    assert.deepEqual(issueNumbers(), [1, 2]);
  });

  it('stops at max_open: the routine files no more while its issues are open', () => {
    commandRoutine('deps', 'max_open: 2\nmax_issues: 5\n', [proposal('A'), proposal('B'), proposal('C')]);
    const r = werk('routine', 'run', 'deps');
    assert.deepEqual(r.out.filed, [1, 2]);
    assert.match(r.out.skipped[0].why, /max_open \(2\) reached/);
    assert.deepEqual(werk('routine', 'run', 'deps').out.filed, []);
  });

  it('is a werk error (exit 2, nothing journaled) for an unknown or off routine, a wrong --attempt, a running attempt and a bad name', () => {
    commandRoutine('deps', '', [proposal('A')]);
    routine('paused', 'every: 7d\ncommand: true\nenabled: false\n');
    assert.deepEqual(werk('routine', 'run', 'nope').out, { error: 'no routine "nope"' });
    assert.deepEqual(werk('routine', 'run', 'paused').out, { error: 'routine paused is off (enabled: false)' });
    assert.equal(werk('routine', 'run', 'deps', '--attempt', 'x').code, 2);
    assert.match(werk('routine', 'run', 'deps', '--attempt', 'x').out.error, /--attempt x does not name the running attempt/);
    assert.equal(werk('routine', 'run').code, 2);
    assert.equal(werk('routine', 'walk', 'deps').code, 2);
    assert.deepEqual(journal(), []);

    const [a] = ok('next');
    const again = werk('routine', 'run', 'deps');
    assert.equal(again.code, 2);
    assert.match(again.out.error, /^routine deps has a running attempt \(started /);
    assert.equal(werk('routine', 'run', 'deps', '--attempt', 'other').code, 2);
    assert.deepEqual(kinds('deps'), ['started']);
    assert.equal(werk('routine', 'run', 'deps', '--attempt', attemptOf(a)).code, 0);
  });

  it('--dry-run changes nothing: a command routine says what it would file, an agent routine gives its prompt', () => {
    commandRoutine('deps', 'max_issues: 1\n', [proposal('A', 'a'), proposal('B', 'b')]);
    routine('looker', 'every: 7d\nagent: stub\ncontext: [echo from-context]\nmax_issues: 4\n', 'Look at the thing.\n');
    const r = werk('routine', 'run', 'deps', '--dry-run');
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.out, { routine: 'deps', dry_run: true, file: [{ title: 'A', fp: 'a' }], skipped: [{ title: 'B', why: 'over max_issues (1)' }] });
    const p = werk('routine', 'run', 'looker', '--dry-run');
    assert.equal(p.code, 0, p.stderr);
    assert.match(p.out.prompt, /Look at the thing\./);
    assert.match(p.out.prompt, /<context>\n\$ echo from-context\nfrom-context\n\n?<\/context>/);
    assert.match(p.out.prompt, /At most 4 proposals/);
    assert.deepEqual(journal(), []);
    assert.deepEqual(issueNumbers(), []);
    assert.equal(existsSync(join(root, '.werk', 'state', 'routines')), false);
    assert.deepEqual(checkouts(), []);
  });
});

describe('an agent routine through werk report', () => {
  const action = () => {
    const [a] = ok('next');
    assert.equal(a.routine, 'looker');
    return a;
  };
  beforeEach(() => routine('looker', 'every: 7d\nagent: stub\nlabels: [bug]\nmax_issues: 2\n', 'Look at the tests.\n'));

  it('is handed out as an agent action in a fresh checkout, with a prompt of its own', () => {
    const a = action();
    assert.deepEqual([a.kind, a.stage, a.agent.profile, a.worktree, a.cwd], ['agent', 'routine', 'stub', a.cwd, a.worktree]);
    assert.notEqual(a.cwd, root);
    assert.ok(a.cwd.startsWith(join(fixture(), 'base-checkouts', 'routine-')));
    assert.ok(existsSync(a.cwd));
    assert.equal(a.prompt_file, join(a.cwd, '.werk-job', 'routine.prompt.md'));
    assert.equal(a.result_file, join(a.cwd, '.werk-job', 'routine.result.json'));
    assert.equal(a.session, null);
    const prompt = readFileSync(a.prompt_file, 'utf8');
    assert.match(prompt, /Look at the tests\./);
    assert.match(prompt, /"noop"/);
    assert.match(prompt, /At most 2 proposals/);
    assert.match(prompt, /<earlier-issues>\n\(none\)\n<\/earlier-issues>/);
    assert.ok(prompt.includes(a.result_file));
    assert.deepEqual(kinds('looker'), ['started']);
    assert.equal(werk('started', 'routine:looker').code, 0);
    assert.deepEqual(werk('started', 'routine:looker').out, { routine: 'looker', stage: 'routine' });
    assert.deepEqual(kinds('looker'), ['started'], 'werk started journals nothing');
  });

  it('files the proposals of a valid result, removes the checkout and ends the attempt', () => {
    const a = action();
    write(a.result_file, { proposals: [{ title: 'Flaky', body: 'It flakes @octo.', fingerprint: 'Flaky Test' }] });
    const r = werk('report', 'routine:looker');
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.out, { routine: 'looker', stage: 'routine', filed: [1], skipped: [] });
    assert.deepEqual(issueFile(1).labels, ['routine', 'bug']);
    assert.match(issueFile(1).body, /It flakes @\u200bocto\.\n\n<!-- werk:routine name=looker fp=flaky-test -->$/);
    assert.deepEqual(kinds('looker'), ['started', 'filed', 'report valid']);
    assert.equal(existsSync(a.cwd), false);
    assert.equal(werk('started', 'routine:looker').code, 2, 'no attempt runs any more');
    assert.equal(werk('report', 'routine:looker').code, 2);
    const text = spawnSync(process.execPath, [CLI, '-C', root, 'log', 'routine:looker'], { encoding: 'utf8' });
    assert.match(text.stdout, /routine looker {2}filed #1 \(fp flaky-test\): Flaky/);
  });

  it('prints what it filed, and says noop for a noop', () => {
    const a = action();
    write(a.result_file, { noop: true });
    const r = spawnSync(process.execPath, [CLI, '-C', root, 'report', 'routine:looker'], { encoding: 'utf8' });
    assert.equal(r.stdout, 'routine looker: noop\n');
    assert.deepEqual(kinds('looker'), ['started', 'report valid']);
  });

  it('rejects an invalid result with exit 2 and keeps the attempt running', () => {
    const a = action();
    write(a.result_file, { proposals: [] });
    const r = werk('report', 'routine:looker');
    assert.equal(r.code, 2);
    assert.match(r.out.error, /^invalid routine result for routine looker: proposals: /);
    assert.deepEqual(kinds('looker'), ['started', 'report invalid']);
    assert.ok(existsSync(a.cwd));
    assert.deepEqual(ok('next'), [], 'still running');
    write(a.result_file, { noop: true });
    assert.equal(werk('report', 'routine:looker').code, 0);
  });

  it('fails the attempt on a missing or blank result: abandoned, exit 1, checkout removed', () => {
    const a = action();
    const r = werk('report', 'routine:looker');
    assert.equal(r.code, 1);
    assert.match(r.out.error, /^routine looker failed: result file .*routine\.result\.json does not exist$/);
    assert.deepEqual(kinds('looker'), ['started', 'abandoned']);
    assert.equal(existsSync(a.cwd), false);
  });

  it('fails the attempt on a blank result', () => {
    const a = action();
    writeFileSync(a.result_file, '  \n');
    const r = werk('report', 'routine:looker');
    assert.equal(r.code, 1);
    assert.match(r.out.error, /is empty$/);
    assert.deepEqual(kinds('looker'), ['started', 'abandoned']);
  });

  it('has no attempt to report before it is handed out', () => {
    assert.deepEqual(werk('report', 'routine:looker').out, { error: 'routine looker has no running attempt; werk next hands one out when it is due' });
    assert.equal(werk('report', 'routine:looker').code, 2);
    assert.equal(werk('started', 'routine:looker').code, 2);
    assert.equal(werk('agent', 'routine:looker').code, 2);
  });

  it('abandons an attempt with no report after its timeout, under the next call, and removes its checkout', async () => {
    routine('looker', 'every: 7d\nagent: stub\ntimeout: 1s\n', 'Look at the tests.\n');
    const a = action();
    assert.ok(existsSync(a.cwd));
    assert.deepEqual(ok('next'), []);
    await new Promise((r) => setTimeout(r, 1200));
    assert.deepEqual(ok('next'), [], 'abandoned, and not due again');
    assert.deepEqual(kinds('looker'), ['started', 'abandoned']);
    const end = of('looker')[1]!;
    assert.ok(end.kind === 'abandoned' && end.error === 'no report within 1s');
    assert.equal(existsSync(a.cwd), false);
  });

  it('sweeps the checkout of an attempt that ended without removing it', () => {
    const a = action();
    writeFileSync(join(root, '.werk', 'state', 'journal.jsonl'), `${readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8')}${JSON.stringify({ at: new Date().toISOString(), routine: 'looker', kind: 'abandoned', stage: 'routine', error: 'crashed' })}\n`);
    assert.ok(existsSync(a.cwd));
    ok('next');
    assert.equal(existsSync(a.cwd), false);
  });

  it('fails the attempt when a context command fails, and hands out nothing for it', () => {
    routine('looker', 'every: 7d\nagent: stub\ncontext: [echo hi, exit 4]\n', 'Look.\n');
    assert.deepEqual(ok('next'), []);
    assert.deepEqual(kinds('looker'), ['started', 'abandoned']);
    const end = of('looker')[1]!;
    assert.ok(end.kind === 'abandoned' && /context command `exit 4` exited 4/.test(end.error));
    assert.deepEqual(checkouts(), []);
  });

  it('does not rewrite the journal of an issue: a routine entry has no issue', () => {
    action();
    assert.ok(journal().every((e) => e.issue === undefined));
  });
});

describe('werk routines', () => {
  let shipped: string;
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, '-C', root, ...args], { encoding: 'utf8', env: { ...process.env, WERK_SHIPPED_ROUTINES: shipped, CLAUDE_CONFIG_DIR: join(root, 'claude') } });
  beforeEach(() => {
    shipped = join(root, 'shipped');
    mkdirSync(shipped);
    writeFileSync(join(shipped, 'tune.md'), '---\nevery: 2w\nagent: stub\n---\nTune.\n');
    writeFileSync(join(shipped, 'over.md'), '---\nevery: 2w\nagent: stub\nlabels: [builtin]\n---\nBuilt-in.\n');
    routine('over', 'every: 1d\ncommand: true\n');
    routine('paused', 'every: 7d\ncommand: true\nenabled: false\n');
    routine('muted', 'every: 7d\ncommand: true\n');
    routine('plain', 'every: 7d\nagent: stub\n', 'Plain.\n');
    setup2('[routines]\ndisabled = ["muted"]\n');
  });
  const setup2 = (extra: string) => writeFileSync(join(root, '.werk', 'config.toml'), CONFIG + extra);

  it('shows origin, state and reason of a built-in, an override, enabled: false and disabled', () => {
    const r = cli('--json', 'routines');
    assert.equal(r.status, 0, r.stderr);
    const rows = Object.fromEntries((JSON.parse(r.stdout) as { name: string }[]).map((x) => [x.name, x])) as Record<string, any>;
    assert.deepEqual(Object.keys(rows), ['muted', 'over', 'paused', 'plain', 'tune']);
    assert.deepEqual(rows.tune, { name: 'tune', origin: 'built-in', kind: 'agent', agent: 'stub', every: '2w', state: 'off', reason: 'not enabled', last_attempt: null, due: false, issues: [] });
    assert.deepEqual([rows.over.origin, rows.over.kind, rows.over.every, rows.over.state, rows.over.due], ['built-in, overridden', 'command', '1d', 'on', true]);
    assert.deepEqual([rows.paused.state, rows.paused.reason], ['off', 'enabled: false']);
    assert.deepEqual([rows.muted.state, rows.muted.reason], ['off', 'disabled in config']);
    assert.deepEqual([rows.plain.origin, rows.plain.state, rows.plain.due], ['project', 'on', true]);
  });

  it('switches a built-in on with enable, and everything off with enabled = false', () => {
    setup2('[routines]\nenable = ["tune"]\n');
    const row = (JSON.parse(cli('--json', 'routines').stdout) as { name: string; state: string }[]).find((x) => x.name === 'tune')!;
    assert.equal(row.state, 'on');
    setup2('[routines]\nenabled = false\n');
    assert.deepEqual((JSON.parse(cli('--json', 'routines').stdout) as { reason: string }[]).map((x) => x.reason), ['routines disabled', 'routines disabled', 'routines disabled', 'routines disabled', 'routines disabled']);
  });

  it('prints a table, and show prints the effective file verbatim', () => {
    const t = cli('routines');
    assert.equal(t.status, 0);
    const lines = t.stdout.trimEnd().split('\n');
    assert.match(lines[0]!, /^name +origin +kind +every +state +last attempt +due +open issues$/);
    assert.match(lines.find((l) => l.startsWith('tune'))!, /^tune +built-in +agent stub +2w +off: not enabled +never +no +-$/);
    assert.match(lines.find((l) => l.startsWith('over'))!, /^over +built-in, overridden +command +1d +on +never +yes +-$/);
    assert.equal(cli('routines', 'show', 'over').stdout, '---\nevery: 1d\ncommand: true\n---\n');
    assert.equal(cli('routines', 'show', 'tune').stdout, '---\nevery: 2w\nagent: stub\n---\nTune.\n');
    const no = cli('routines', 'show', 'nope');
    assert.equal(no.status, 2);
    assert.match(no.stderr, /no routine "nope"/);
  });

  it('shows the running state and the last attempt, and its open issues', () => {
    setup2('');
    rmSync(join(root, '.werk', 'routines', 'muted.md'));
    commandRoutine('deps', '', [proposal('A', 'a')]);
    const [a] = (JSON.parse(cli('--json', 'next').stdout) as { routine: string; command: string }[]).filter((x) => x.routine === 'deps');
    const running = (JSON.parse(cli('--json', 'routines').stdout) as { name: string; state: string; due: boolean; last_attempt: string }[]).find((x) => x.name === 'deps')!;
    assert.deepEqual([running.state, running.due, typeof running.last_attempt], ['running', false, 'string']);
    assert.equal(werk('routine', 'run', 'deps', '--attempt', attemptOf(a!)).code, 0);
    const done = (JSON.parse(cli('--json', 'routines').stdout) as { name: string; state: string; due: boolean; issues: number[] }[]).find((x) => x.name === 'deps')!;
    assert.deepEqual([done.state, done.due, done.issues], ['on', false, [1]]);
  });

  it('refuses every command with a config error that names the file', () => {
    routine('broken', 'every: 30m\ncommand: true\n');
    const r = cli('--json', 'status');
    assert.equal(r.status, 2);
    assert.match(JSON.parse(r.stdout).error, /\.werk\/routines\/broken\.md: every: 30m is shorter than 1h/);
    setup2('[routines]\nenable = ["nope"]\n');
    assert.match(JSON.parse(cli('--json', 'status').stdout).error, /\[routines\] enable: "nope" is no built-in routine/);
  });
});

describe('the example routines, and routine state in werk status and werk log --stats', () => {
  const EXAMPLES = fileURLToPath(new URL('../../skills/werk-setup/routines/', import.meta.url));
  const copyExamples = () => {
    for (const f of ['flaky-tests.md', 'deps.md', 'deps.sh']) writeFileSync(join(root, '.werk', 'routines', f), readFileSync(join(EXAMPLES, f), 'utf8'));
  };
  /** The real CLI, text output, with `extra` on PATH in front. */
  const text = (args: string[], bin?: string) =>
    spawnSync(process.execPath, [CLI, '-C', root, ...args], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'claude'), ...(bin ? { PATH: `${bin}:${process.env.PATH}` } : {}) } });
  const shim = (name: string, script: string) => {
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return join(root, 'bin');
  };

  it('--dry-run of both examples works against a project whose base checkout holds neither file', () => {
    setup('[agents.balanced]\nmodel = "m-bal"\n');
    copyExamples();
    const bin = shim('npm', 'echo "{}"; exit 1');
    shim('werk', `exec ${process.execPath} ${CLI} -C ${root} "$@"`);
    const d = text(['routine', 'run', 'deps', '--dry-run'], bin);
    assert.equal(d.status, 0, d.stderr);
    assert.match(d.stdout, /routine deps \(dry run\): would file 0 issues/);
    const f = text(['routine', 'run', 'flaky-tests', '--dry-run'], bin);
    assert.equal(f.status, 0, f.stderr);
    assert.match(f.stdout, /look through the test suite|Look through the test suite|Find tests in this repository/);
    assert.match(f.stdout, /\$ werk log --stats/);
  });

  it('WERK_ROUTINE_DIR is the folder of the routine file', () => {
    routine('where', 'every: 7d\ncommand: echo "{\\"title\\":\\"$WERK_ROUTINE_DIR\\",\\"body\\":\\"b\\"}"\n');
    const d = werk('routine', 'run', 'where', '--dry-run');
    assert.equal(d.code, 0, d.stderr);
    assert.equal(d.out.file[0].title.replace(/^\/private/, ''), join(root, '.werk', 'routines').replace(/^\/private/, ''));
  });

  it('werk status ends with a line of the due routines, and has none when nothing is due', () => {
    assert.doesNotMatch(text(['status']).stdout, /routines:/);
    commandRoutine('deps', '', [proposal('A', 'a')]);
    assert.equal(text(['status']).stdout, 'no jobs in progress\nroutines: 1 due (deps)\n');
    commandRoutine('aaa', '', []);
    assert.equal(text(['status']).stdout, 'no jobs in progress\nroutines: 2 due (aaa, deps)\n');
    assert.ok(Array.isArray(werk('status').out), '--json stays an array');
    assert.equal(werk('routine', 'run', 'aaa').code, 0);
    routine('boom', 'every: 7d\ncommand: exit 1\n');
    assert.equal(werk('routine', 'run', 'boom').code, 1);
    assert.equal(text(['status']).stdout, 'no jobs in progress\nroutines: 1 due (deps)\n', 'ran (noop) and failed ones are not due again');
    assert.equal(werk('routine', 'run', 'deps').code, 0);
    assert.equal(text(['status']).stdout, 'no jobs in progress\n');
  });

  it('a running attempt and an off routine are not due', () => {
    commandRoutine('a', '', []);
    commandRoutine('b', '', []);
    routine('c', 'every: 7d\ncommand: true\nenabled: false\n');
    assert.equal(text(['status']).stdout, 'no jobs in progress\nroutines: 2 due (a, b)\n');
    const [first] = ok('next');
    assert.equal(first.routine, 'a');
    assert.equal(text(['status']).stdout, 'no jobs in progress\nroutines: 1 due (b)\n');
  });

  it('werk log --stats lists a routine that filed, one that failed and one that never ran; closing the issue drops it from open', () => {
    commandRoutine('filer', '', [proposal('Fix it', 'fix')]);
    routine('broken', 'every: 7d\ncommand: exit 1\n');
    routine('never', 'every: 7d\ncommand: true\n');
    assert.equal(werk('routine', 'run', 'filer').code, 0);
    assert.equal(werk('routine', 'run', 'broken').code, 1);
    const t = text(['log', '--stats']).stdout;
    assert.ok(t.trimEnd().endsWith('Routines\n  broken 0m ago, failed; filer 0m ago, filed 1 (1 open); never never'), t);
    const s = werk('log', '--stats').out as { routines: { name: string; outcome: string | null; filed: number; error?: string; open: number[] | null; last_attempt: string | null }[] };
    assert.deepEqual(s.routines.map((r) => [r.name, r.outcome, r.filed, r.open, r.last_attempt === null]), [
      ['broken', 'failed', 0, [], false],
      ['filer', 'filed', 1, [1], false],
      ['never', null, 0, [], true],
    ]);
    assert.equal(s.routines[0]!.error, 'exit 1');
    closeIssue(1, 'completed');
    assert.deepEqual((werk('log', '--stats').out as typeof s).routines.find((r) => r.name === 'filer')!.open, []);
    assert.match(text(['log', '--stats']).stdout, /filer 0m ago, filed 1;/);
    assert.doesNotMatch(text(['log', 'routine:filer', '--stats']).stdout, /Routines/);
  });

  it('werk log --stats has no routines section without routines', () => {
    assert.doesNotMatch(text(['log', '--stats']).stdout, /Routines/);
    assert.equal('routines' in werk('log', '--stats').out, false);
  });
});

describe('the shipped tune routine', () => {
  // No WERK_SHIPPED_ROUTINES: the routine of the package itself.
  const run = (args: string[], bin?: string) =>
    spawnSync(process.execPath, [CLI, '-C', root, ...args], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'claude'), ...(bin ? { PATH: `${bin}:${process.env.PATH}` } : {}) } });
  const rows = () => Object.fromEntries((JSON.parse(run(['--json', 'routines']).stdout) as { name: string }[]).map((x) => [x.name, x])) as Record<string, any>;
  const enable = () => writeFileSync(join(root, '.werk', 'config.toml'), `${CONFIG}[routines]\nenable = ["tune"]\n`);
  const shim = () => {
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'bin', 'werk'), `#!/bin/sh\nexec ${process.execPath} ${CLI} -C ${root} "$@"\n`, { mode: 0o755 });
    return join(root, 'bin');
  };
  const append = (...entries: object[]) => {
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    appendFileSync(join(root, '.werk', 'state', 'journal.jsonl'), entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
  };
  /** `n` jobs that reached done; the first `shared` of them have a finding on src/a.ts. */
  const jobs = (n: number, shared: number) => {
    const at = new Date(Date.now() - 3600e3).toISOString();
    for (let i = 1; i <= n; i++) {
      append({ at, issue: i, kind: 'claimed', title: `Job ${i}` }, { at, issue: i, kind: 'transition', from: 'ready-to-merge', to: 'done', event: 'merged' });
      if (i <= shared) append({ at, issue: i, kind: 'finding', reviewer: 'code', severity: 'must', file: 'src/a.ts', line: 3, summary: `Problem ${i} in a.ts`, to: 'builder' });
    }
  };
  /** `werk next` with `werk` on PATH, as the context command needs it. */
  const next = () => {
    const r = run(['--json', 'next'], shim());
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as any[];
  };
  /** The JSON of the tune context in a dry-run prompt. */
  const context = (bin: string) => {
    const d = run(['routine', 'run', 'tune', '--dry-run'], bin);
    assert.equal(d.status, 0, d.stderr);
    assert.match(d.stdout, /Cheapest durable fix/);
    const start = d.stdout.indexOf('$ werk log --stats --json --since last-routine:tune\n');
    assert.ok(start >= 0, d.stdout);
    const from = d.stdout.indexOf('{', start);
    let depth = 0;
    let end = from;
    for (; end < d.stdout.length; end++) {
      if (d.stdout[end] === '{') depth++;
      else if (d.stdout[end] === '}' && --depth === 0) break;
    }
    return JSON.parse(d.stdout.slice(from, end + 1)) as { jobs: { issue: number; stage: string }[]; recurring: { files: { file: string; jobs: number; issues: number[] }[] } };
  };

  it('is off until enabled, and then on with agent review and no review profile', () => {
    assert.deepEqual([rows().tune.origin, rows().tune.state, rows().tune.reason], ['built-in', 'off', 'not enabled']);
    enable();
    const t = rows().tune;
    assert.deepEqual([t.origin, t.kind, t.agent, t.every, t.state], ['built-in', 'agent', 'review', '2w', 'on']);
    assert.equal(run(['doctor']).stdout.includes('no agent profile'), false);
  });

  it('is overridden by a project file, which routines show prints', () => {
    routine('tune', 'every: 7d\ncommand: true\n');
    assert.equal(rows().tune.origin, 'built-in, overridden');
    assert.equal(rows().tune.state, 'on');
    assert.equal(run(['routines', 'show', 'tune']).stdout, '---\nevery: 7d\ncommand: true\n---\n');
  });

  it('dry-run: the context holds the recurring finding of 3 of 6 finished jobs', () => {
    enable();
    jobs(6, 3);
    const c = context(shim());
    const f = c.recurring.files.find((x) => x.file === 'src/a.ts')!;
    assert.deepEqual([f.jobs, f.issues], [3, [1, 2, 3]]);
    assert.deepEqual(c.jobs.filter((j) => j.stage === 'done').length, 6);
  });

  it('dry-run: 4 finished jobs show 4 in the context', () => {
    enable();
    jobs(4, 3);
    const c = context(shim());
    assert.equal(c.jobs.filter((j) => j.stage === 'done').length, 4);
    assert.equal(c.jobs.length, 4);
  });

  it('started journals the profile review resolves to: the code reviewer\'s', () => {
    enable();
    const [a] = next();
    assert.equal(a.routine, 'tune');
    assert.equal(a.agent.profile, 'fast');
    const started = of('tune')[0]!;
    assert.ok(started.kind === 'started' && started.profile === 'fast' && started.model === 'm-fast');
    assert.equal(rows().tune.agent, 'review');
  });

  it('--since last-routine:<name> starts at the last valid run, skips the running attempt, and is everything before any run', () => {
    enable();
    const old = '2020-01-01T00:00:00.000Z';
    const late = '2099-01-01T00:00:00.000Z';
    const since = () => werk('log', '--since', 'last-routine:tune');
    append({ at: old, issue: 50, kind: 'claimed', title: 'early' });
    assert.equal(since().code, 0, since().stderr);
    assert.equal(since().out.length, 1, 'never ran: everything');
    const [a] = next();
    assert.equal(since().out.length, 1 + 1, 'a running attempt moves nothing: its own started line is the only addition');
    assert.ok(since().out.some((e: { issue?: number }) => e.issue === 50));
    write(a.result_file, { noop: true });
    const rep = werk('report', 'routine:tune');
    assert.equal(rep.code, 0, JSON.stringify(rep.out) + rep.stderr);
    append({ at: late, issue: 51, kind: 'claimed', title: 'later' });
    const out = since().out as { kind: string; issue?: number; routine?: string }[];
    assert.deepEqual(out.map((e) => e.issue ?? e.routine), ['tune', 'tune', 51]);
    assert.ok(!out.some((e) => e.issue === 50));
    assert.equal(werk('status', '--since', 'last-routine:tune').code, 0);
    const bad = run(['log', '--since', 'last-routine:nope']);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--since last-routine:nope: no routine "nope"/);
    assert.equal(run(['status', '--since', 'last-routine:']).status, 2);
    assert.match(run(['log', '--since', 'soon']).stderr, /last-routine:<name>/);
  });
});
