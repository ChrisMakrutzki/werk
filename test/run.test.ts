// `werk run` against a fixture source, with a stub command profile standing in for every agent.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { continueBrief, freshBrief } from '../src/engine.js';
import { describe as describeEntry, type JournalEntry } from '../src/journal.js';
import { addIssue, claudeCalls, claudeRun, CLI, config, env, fixture, journal, liveLog, mark, procs, registerHooks, root, sessions, setup, stage, stubCalls, stubLog, werk, worktree } from './run-harness.js';

registerHooks();

describe('werk run', () => {
  it('walks a ready issue to ready-to-merge without a driver', () => {
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    const lines = r.out.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^#7 ready-to-merge PR fixture:\/\/pr\/\d+ — waiting for a person to merge the PR$/);
    assert.equal(stage(7), 'ready-to-merge');
    const j = journal();
    for (const [s, reviewer] of [['intake'], ['spec'], ['build'], ['review', 'code']] as const) {
      assert.ok(j.some((e) => e.kind === 'started' && e.stage === s && e.reviewer === reviewer), `started ${s}`);
      assert.ok(j.some((e) => e.kind === 'report' && e.valid && e.stage === s), `valid report ${s}`);
    }
    assert.ok(j.some((e) => e.kind === 'gate' && e.pass));
    assert.match(r.err, /#7 +build +started \(command stub-agent\)/);
    assert.match(r.err, /#7 +gate +started/);
  });

  it('logs each step with a time, a duration and what werk next did, ending in done', () => {
    rmSync(root, { recursive: true, force: true });
    setup(config('stub', '[run]\npoll = "200ms"\n').replace('auto = "never"', 'auto = "always"'));
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'done');
    const at = (re: RegExp) => r.err.search(re);
    const steps = [
      /^\d\d:\d\d:\d\d {2}#7 +build +reported, now gate · \d+s$/m,
      /^\d\d:\d\d:\d\d {2}#7 +gate +passed in \d+s$/m,
      /^\d\d:\d\d:\d\d {2}#7 +pr +opened PR #\d+ \S+$/m,
      /^\d\d:\d\d:\d\d {2}#7 +merge +merged PR #\d+$/m,
      /^\d\d:\d\d:\d\d {2}#7 +done +ready-to-merge → done$/m,
    ];
    for (const re of steps) assert.ok(at(re) >= 0, `${re} in\n${r.err}`);
    assert.deepEqual(steps.map(at), steps.map(at).sort((x, y) => x - y), 'in order');
    assert.ok(!r.err.includes('\u001b'), 'no colour without a terminal');
    assert.doesNotMatch(r.err, /watching:|idle:/, 'a plain run prints no watcher lines');
    // Nothing from before the run is printed again.
    const again = werk('run');
    assert.equal(again.code, 0, again.err);
    assert.doesNotMatch(again.err, /merged PR/);
  });

  it('runs a check reviewer from the CLI beside the agent reviewer, and the round completes', () => {
    rmSync(root, { recursive: true, force: true });
    setup(config('stub', '[[reviewers]]\nname = "size"\ncheck = "echo size ok {pr_url}"\nalways = true\n'));
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const j = journal();
    const check = j.find((e) => e.kind === 'check');
    assert.ok(check && check.kind === 'check' && check.pass && check.reviewer === 'size' && check.exit_code === 0);
    assert.equal(j.filter((e) => e.kind === 'check').length, 1, 'the check runs once, not again while the round waits');
    assert.ok(j.some((e) => e.kind === 'started' && e.stage === 'review' && e.reviewer === 'size' && e.command === 'echo size ok {pr_url}'));
    assert.ok(j.some((e) => e.kind === 'report' && e.valid && e.reviewer === 'size' && e.usage === undefined));
    assert.ok(j.some((e) => e.kind === 'report' && e.valid && e.reviewer === 'code'));
    assert.equal(stubCalls('review.size'), 0, 'no agent ran for the check');
    assert.equal(stubCalls('review.code'), 1);
    assert.match(r.err, /#7 +review +done/);
  });

  it('with --json prints the touched jobs as an array', () => {
    addIssue(7);
    const r = werk('--json', 'run');
    assert.equal(r.code, 0, r.err);
    const jobs = JSON.parse(r.out) as { issue: number; stage: string }[];
    assert.deepEqual(jobs.map((j) => [j.issue, j.stage]), [[7, 'ready-to-merge']]);
  });

  it('prints the findings of an approving reviewer under the job line', () => {
    addIssue(7);
    writeFileSync(join(fixture, 'should-finding'), '');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    const lines = r.out.trimEnd().split('\n');
    assert.match(lines[0]!, /^#7 ready-to-merge/);
    assert.equal(lines[1], '  finding [should] src/a.ts:4 (code): name it better');
    assert.equal(lines.length, 2);
    const j = JSON.parse(werk('--json', 'status', '--all').out) as { findings: unknown[] }[];
    assert.deepEqual(j[0]!.findings, [{ reviewer: 'code', severity: 'should', file: 'src/a.ts', line: 4, summary: 'name it better' }]);
  });

  it('prints a finding outside the diff under the job line, marked', () => {
    addIssue(7);
    writeFileSync(join(fixture, 'outside-finding'), '');
    mkdirSync(join(fixture, 'diff-ranges'), { recursive: true });
    writeFileSync(join(fixture, 'diff-ranges', '7.txt'), 'src/a.ts:3-5\n');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    const lines = r.out.trimEnd().split('\n');
    assert.match(lines[0]!, /^#7 ready-to-merge/);
    assert.equal(lines[1], '  finding [should] src/a.ts:4 (code): name it better');
    assert.equal(lines[2], '  finding [should] src/a.ts:40 (code, outside the diff): far away');
    assert.equal(lines.length, 3);
    const j = JSON.parse(werk('--json', 'status', '--all').out) as { findings: unknown[] }[];
    assert.deepEqual(j[0]!.findings, [
      { reviewer: 'code', severity: 'should', file: 'src/a.ts', line: 4, summary: 'name it better' },
      { reviewer: 'code', severity: 'should', file: 'src/a.ts', line: 40, summary: 'far away', outside_diff: true },
    ]);
  });

  it('reruns a rejected result once, with the rejection in the prompt', () => {
    addIssue(7);
    writeFileSync(join(fixture, 'invalid-first'), '');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const prompt = readFileSync(join(worktree(7), '.werk-job', 'build.prompt.md'), 'utf8');
    assert.match(prompt.trimEnd(), /werk rejected your result: invalid build result for #7: .*Fix the result file, then stop\.$/);
    const builds = journal().filter((e) => e.kind === 'report' && e.stage === 'build');
    assert.deepEqual(builds.map((e) => e.kind === 'report' && e.valid), [false, true]);
    assert.equal(stubCalls('build'), 2);
  });

  it('gives up an action whose prompt file the agent swapped for a symlink, and the run ends normally', () => {
    addIssue(7);
    addIssue(8);
    writeFileSync(join(fixture, 'victim'), 'precious\n');
    writeFileSync(join(fixture, 'always-invalid'), '7');
    writeFileSync(join(fixture, 'swap-prompt'), '7');
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.doesNotMatch(r.err, /at .*\.js:\d+|Uncaught|TypeError/);
    assert.equal(readFileSync(join(fixture, 'victim'), 'utf8'), 'precious\n');
    assert.match(r.err, /#7 +build +.*build\.prompt\.md is not a regular file/);
    assert.doesNotMatch(r.err, /#7 +build +result rejected, starting again/);
    // Not relaunched: the stub ran once for #7, and #8 ran and was reported.
    assert.equal(stubCalls('build'), 2);
    assert.match(r.err, /#8 +build +reported, now /);
    // After #7's invalid report the journal counts it as running with a link as its prompt, so the next pass gives it up.
    assert.equal(stage(7), 'needs-human');
    assert.notEqual(stage(8), 'build');
    // #8 was reported while #7 still ran with its prompt swapped. The stub checked the link while #7 still ran.
    assert.equal(readFileSync(join(fixture, 'prompt-still-link.7'), 'utf8'), 'yes\n', "werk run left the running #7 build's prompt a symlink");
    const reports = journal().filter((e) => e.kind === 'report' && e.stage === 'build');
    assert.deepEqual(reports.map((e) => (e.kind === 'report' ? [e.issue, e.valid] : null)), [[8, true], [7, false]]);
    // The summary still printed.
    assert.match(r.out, /^#7 needs-human .*build\.prompt\.md is not a regular file/m);
  });

  it('leaves an action rejected twice for a person', () => {
    addIssue(7);
    writeFileSync(join(fixture, 'always-invalid'), '');
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.equal(stage(7), 'build');
    assert.equal(stubCalls('build'), 2);
    assert.ok(journal().some((e) => e.kind === 'abandoned' && e.stage === 'build'));
    assert.match(r.err, /#7 +build +result rejected twice, left for a person/);
    assert.match(r.out, /^#7 build/m);
    assert.match(describeEntry(journal().find((e) => e.kind === 'abandoned')!), /build left for a person: invalid build result/);
  });

  it('reports an advisory reviewer with no result twice as failed, and the round completes', () => {
    setup(config('stub', '[[reviewers]]\nname = "docs"\nagent = "stub"\nmode = "advisory"\nalways = true\n'));
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(stubCalls('review.docs'), 2);
    const j = journal();
    assert.ok(j.some((e) => e.kind === 'report' && e.reviewer === 'docs' && e.valid && e.failed === true));
    assert.ok(!j.some((e) => e.kind === 'abandoned'));
    assert.ok(!j.some((e) => e.kind === 'effect' && JSON.stringify(e).includes('pr-comment') && JSON.stringify(e).includes('docs')));
    assert.match(r.err, /#7 +review \(docs\) +no valid result twice, reported failed/);
  });

  it('reports a result file that already exists instead of starting the agent', () => {
    addIssue(7);
    assert.equal(werk('next').code, 0);
    writeFileSync(join(root, '.werk', 'state', '7', 'intake.result.json'), '{"verdict":"accept","type":"fix","slug":"x","risk":"low"}');
    const r = werk('run', '--once');
    assert.equal(r.code, 0, r.err);
    assert.equal(stubCalls('intake'), 0);
    assert.equal(stage(7), 'spec');
    assert.ok(journal().some((e) => e.kind === 'report' && e.valid && e.stage === 'intake'));
  });

  it('without --once, reports an existing result on a command profile and goes on to the next stage', () => {
    addIssue(7);
    assert.equal(werk('next').code, 0);
    writeFileSync(join(root, '.werk', 'state', '7', 'intake.result.json'), '{"verdict":"accept","type":"fix","slug":"x","risk":"low"}');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stubCalls('intake'), 0);
    assert.ok(stubCalls('spec') > 0, 'the spec stub ran');
    assert.ok(journal().some((e) => e.kind === 'report' && e.valid && e.stage === 'intake'));
    assert.equal(stage(7), 'ready-to-merge');
  });

  it('stops with a usage error at a model profile', () => {
    rmSync(root, { recursive: true, force: true });
    setup(config('modeled'));
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 2);
    assert.match(r.err, /profile "modeled" uses a model \("m-x"\); set \[run\] model_command/);
    assert.equal(stubCalls('intake'), 0);
  });

  const MODEL_RUN = '[run]\nmodel_command = "stub-agent {result_file} {prompt_file} {model}"';
  const argsLog = () => (existsSync(`${stubLog}.args`) ? readFileSync(`${stubLog}.args`, 'utf8') : '');

  it('runs a model profile through [run] model_command', () => {
    rmSync(root, { recursive: true, force: true });
    setup(config('modeled', MODEL_RUN));
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.match(argsLog(), /^intake m-x *$/m);
    const started = journal().find((e) => e.kind === 'started' && e.stage === 'intake');
    assert.ok(started && started.kind === 'started' && started.profile === 'modeled' && started.model === 'm-x');
    assert.match(r.err, /#7 +intake +started \(model m-x\)/);
  });

  it('reruns a rejected model action once', () => {
    rmSync(root, { recursive: true, force: true });
    setup(config('modeled', MODEL_RUN));
    addIssue(7);
    writeFileSync(join(fixture, 'intake-invalid-first'), '');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(stubCalls('intake'), 2);
  });

  it('runs model_resume for a model action with a recorded session', () => {
    rmSync(root, { recursive: true, force: true });
    setup(config('modeled', `${MODEL_RUN}\nmodel_resume = "stub-agent {result_file} {prompt_file} {model} {session}"`));
    addIssue(7);
    assert.equal(werk('next').code, 0);
    const file = join(root, '.werk', 'state', '7.json');
    const state = JSON.parse(readFileSync(file, 'utf8')) as { sessions?: Record<string, string> };
    state.sessions = { ...state.sessions, intake: 's-1' };
    writeFileSync(file, JSON.stringify(state));
    const r = werk('run', '--once');
    assert.equal(r.code, 0, r.err);
    assert.match(argsLog(), /^intake m-x s-1$/m);
  });

  it('rejects a bad --only', () => {
    const r = werk('run', '--only', 'x');
    assert.equal(r.code, 2);
    assert.match(r.err, /--only needs an issue number/);
  });

  it('--once --only runs one pass for one issue', () => {
    addIssue(1);
    addIssue(2);
    const r = werk('run', '--once', '--only', '#1');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(1), 'spec');
    assert.equal(stage(2), undefined);
    assert.equal(JSON.parse(readFileSync(join(fixture, 'issues', '2.json'), 'utf8')).status, 'ready');
    assert.equal(r.out.trim().split('\n').length, 1);
    assert.match(r.out, /^#1 spec/);
  });

  it('summarises only the jobs this run touched, not earlier ones', () => {
    addIssue(1);
    assert.equal(werk('run', '--once', '--only', '1').code, 0);
    addIssue(2);
    const r = werk('run', '--once', '--only', '2');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim().split('\n').length, 1);
    assert.match(r.out, /^#2 spec/);
    assert.equal(stage(1), 'spec');
  });

  it('says so when there is nothing to do', () => {
    const r = werk('run');
    assert.equal(r.code, 0);
    assert.equal(r.out.trim(), 'nothing to do');
  });

  it('on SIGTERM stops its agents, exits 143, and a later run picks up', async () => {
    addIssue(7);
    writeFileSync(join(fixture, 'sleep'), '');
    const child = spawn(process.execPath, [CLI, '-C', root, 'run'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(child);
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    for (let i = 0; i < 300 && stubCalls('build') === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(stubCalls('build'), 1, 'build started');
    const pidFile = join(fixture, 'build.pid');
    for (let i = 0; i < 300 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 0, 'the stub wrote its pid');
    child.kill('SIGTERM');
    assert.equal(await exited, 143);
    assert.match(out, /^#7 build/m);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the stub is gone');
    assert.equal(stage(7), 'build');
    rmSync(join(fixture, 'sleep'));
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
  });
});

describe('continuation brief', () => {
  const a = { prompt_file: '/w/p.md', cwd: '/w' };
  const tail = ' Read it again and work from it, not from your earlier answer.';
  it('is the plain brief without a return', () => {
    assert.equal(freshBrief(a), 'Read `/w/p.md` and follow it. Work in `/w`.');
    assert.equal(continueBrief({ ...a, return: null }), freshBrief(a));
  });
  it('adds one sentence naming why', () => {
    const rm = '; werk removed your previous result file, so write it again when you are done';
    const why = {
      gate: 'your work failed the check' + rm,
      review: 'reviewers asked for changes, or for their should findings to be fixed' + rm,
      conflict: 'the pull request conflicts with the base branch and needs a rebase' + rm,
      behind: 'the base branch moved since your branch last passed the check; rebase onto it and run the check again' + rm,
      carried: 'your branch carries another unfinished job\'s commits and needs a rebase onto the base branch without them' + rm,
      repro: 'the check passed, but no test you added or changed fails without your change' + rm,
      mutation: 'the check passed, but mutants of lines you changed survived the tests' + rm,
      answer: 'you stopped with a question and a person answered it',
      rebased: 'werk rebased the branch onto the moved base branch since your last review; no builder changed it. werk removed your previous result file, so check that the change still holds on top of the new base and write the result file again, even if your verdict is unchanged',
      round: 'the builder changed the branch since your last review; werk removed your previous result file, so review the current diff and write the result file again, even if your verdict is unchanged',
    } as const;
    for (const [k, w] of Object.entries(why)) assert.equal(continueBrief({ ...a, return: k as keyof typeof why }), `${freshBrief(a)} The prompt file changed since your last turn: ${w}.${tail}`);
  });
  it('tells a continued builder that werk removed its result file', () => {
    for (const k of ['gate', 'review', 'conflict', 'behind', 'carried', 'repro', 'mutation'] as const) assert.ok(continueBrief({ ...a, return: k }).includes('werk removed your previous result file, so write it again'), k);
  });
});

describe('werk run, model agents with a stream', () => {
  /** Every stage but intake and spec runs a model through stub-claude (the reviewer too, with `reviewer`); the gate fails once while `gate-once` exists. */
  const claudeConfig = (extra = '', reviewer = false) => {
    let c = config('stub', claudeRun(extra))
      .replace('[stages.build]\nagent = "stub"', '[stages.build]\nagent = "modeled"')
      .replace('command = "test ! -e fail"', `command = 'if [ -e "$FIXTURE/gate-once" ]; then rm "$FIXTURE/gate-once"; exit 1; fi'`);
    if (reviewer) c = c.replace('[[reviewers]]\nname = "code"\nagent = "stub"', '[[reviewers]]\nname = "code"\nagent = "modeled"');
    return c;
  };
  const fresh = (cfg: string) => {
    rmSync(root, { recursive: true, force: true });
    setup(cfg);
    addIssue(7);
  };
  const startedOf = (stage: string, reviewer?: string) => journal().filter((e) => e.kind === 'started' && e.stage === stage && e.reviewer === reviewer) as Extract<JournalEntry, { kind: 'started' }>[];
  const stopped = () => journal().filter((e) => e.kind === 'stopped') as Extract<JournalEntry, { kind: 'stopped' }>[];
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const gone = (pid: number) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };

  it('puts the cost of a model action on its report line, and none where the action reports no usage', () => {
    fresh(claudeConfig());
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /^\d\d:\d\d:\d\d {2}#7 +build +reported, now gate · \d+s · \$0\.01$/m);
    assert.match(r.err, /^\d\d:\d\d:\d\d {2}#7 +intake +reported, now spec · \d+s$/m);
    assert.doesNotMatch(r.err, /\$0\.00/);
  });

  it('writes a readable log, records the session id and the stream usage', () => {
    fresh(claudeConfig());
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const build = startedOf('build');
    assert.equal(build.length, 1);
    const sid = build[0]!.session!;
    assert.match(sid, UUID);
    assert.deepEqual(claudeCalls('build').map((c) => [c.sid, c.mode, c.model]), [[sid, 'new', 'm-x']]);
    const log = liveLog(7, 'build').trimEnd().split('\n');
    assert.deepEqual(log.map((l) => l.slice(10).split('  ')[0]), ['init', 'say', 'tool', 'error', 'done']);
    assert.match(log[0]!, /^\d\d:\d\d:\d\d {2}init {2}session [0-9a-f-]{36} model m-x$/);
    assert.match(log[1]!, /^\d\d:\d\d:\d\d {2}say {2}Working on build\. Second line\.$/);
    assert.match(log[2]!, /^\d\d:\d\d:\d\d {2}tool {2}Bash echo hi$/);
    assert.match(log[3]!, /^\d\d:\d\d:\d\d {2}error {2}boom$/);
    assert.match(log[4]!, /^\d\d:\d\d:\d\d {2}done {2}success in 1\.5s, 3 turns, 120 tokens$/);
    assert.match(liveLog(7, 'build'), new RegExp(`session ${sid} model m-x`));
    // Every stdout line is kept unchanged in the run log, and the readable log sits in the host-only job dir.
    assert.match(readFileSync(join(root, '.werk', 'state', '7', 'build.run.log'), 'utf8'), /^\{"type":"system","subtype":"init","session_id":"[0-9a-f-]{36}","model":"m-x"\}$/m);
    assert.ok(!existsSync(join(worktree(7), '.werk-job', 'build.log')));
    const report = journal().find((e) => e.kind === 'report' && e.stage === 'build' && e.valid)!;
    assert.ok(report.kind === 'report' && report.session === sid && report.usage?.source === 'stream' && report.usage.tokens === 120 && report.usage.cost_usd === 0.01);
    assert.equal(sessions(7), sid);
    assert.match(r.err, /#7 +build +started \(model m-x\)/);
  });

  it('strips terminal escape sequences from what an agent says before it writes the readable log', () => {
    fresh(claudeConfig());
    mark('claude-esc');
    assert.equal(werk('run').code, 0);
    const log = liveLog(7, 'build');
    assert.ok(!log.includes('\u001b'), 'no ESC in the readable log');
    assert.match(log, /tool {2}Bash echo \[31mred\[0m$/m);
    assert.doesNotMatch(log, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  });

  it('continues the same session when the gate sends the build back', () => {
    fresh(claudeConfig());
    mark('gate-once');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const builds = claudeCalls('build');
    assert.deepEqual(builds.map((c) => c.mode), ['new', 'resume']);
    assert.equal(builds[1]!.sid, builds[0]!.sid);
    assert.deepEqual(startedOf('build').map((e) => e.session), [builds[0]!.sid, builds[0]!.sid]);
    assert.match(builds[1]!.brief, /The prompt file changed since your last turn: your work failed the check/);
    assert.match(liveLog(7, 'build'), /init {2}session/);
  });

  it('reruns an invalid result once through model_resume, with the rejection in the brief', () => {
    fresh(claudeConfig());
    mark('invalid-first');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const builds = claudeCalls('build');
    assert.deepEqual(builds.map((c) => c.mode), ['new', 'resume']);
    assert.equal(builds[1]!.sid, builds[0]!.sid);
    assert.match(builds[1]!.brief, /werk rejected your result: invalid build result for #7: [\s\S]*Fix the result file, then stop\.$/);
    assert.deepEqual(startedOf('build').map((e) => e.session), [builds[0]!.sid, builds[0]!.sid]);
    assert.match(r.err, /#7 +build +result rejected, starting again/);
  });

  it('a blocked build waits for a person; resume --answer and a second run continue the same session', () => {
    fresh(claudeConfig());
    mark('claude-blocked');
    let r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'needs-human');
    const first = claudeCalls('build')[0]!;
    assert.equal(sessions(7), first.sid);
    assert.match(werk('status').out, /Postgres or SQLite\?/);
    assert.equal(werk('resume', '7', '--answer', '').code, 2, 'an empty answer');
    assert.equal(stage(7), 'needs-human');
    const resumed = werk('resume', '7', '--answer', 'use X');
    assert.equal(resumed.code, 0, resumed.err);
    assert.equal(stage(7), 'build');
    r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const builds = claudeCalls('build');
    assert.deepEqual(builds.map((c) => c.mode), ['new', 'resume']);
    assert.equal(builds[1]!.sid, first.sid);
    assert.match(builds[1]!.brief, /The prompt file changed since your last turn: you stopped with a question and a person answered it\./);
    assert.match(builds[1]!.brief, /\n\nA person answered your question: use X$/);
    assert.ok(builds[1]!.question && builds[1]!.answered, 'the prompt file carries the question and the answer');
    assert.deepEqual(startedOf('build').map((e) => e.session), [first.sid, first.sid]);
  });

  it('refuses --answer for a job that did not leave build', () => {
    fresh(claudeConfig().replace(/command = 'if .*\n/, 'command = "false"\n') + '\n[limits]\ngate_attempts = 1\n');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'needs-human');
    const a = werk('resume', '7', '--answer', 'x');
    assert.equal(a.code, 2);
    assert.match(a.err, /--answer only applies to a job that left build/);
    assert.equal(stage(7), 'needs-human');
  });

  it('stops an agent that stalls: needs-human, the process gone, the reason journaled and logged', () => {
    fresh(claudeConfig('stall_minutes = 0.01\n'));
    mark('claude-stall');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'needs-human');
    const [stop] = stopped();
    assert.ok(stop);
    assert.equal(stop.stage, 'build');
    assert.equal(stop.why, 'stall');
    assert.equal(stop.reason, 'build stalled: no event from the agent for 0.01 minutes; werk stopped it');
    assert.equal(stop.session, claudeCalls('build')[0]!.sid);
    assert.equal(sessions(7), stop.session);
    assert.equal(stopped().length, 1);
    assert.ok(gone(Number(readFileSync(join(fixture, 'claude.pid'), 'utf8'))), 'the agent is gone');
    assert.match(r.err, /#7 +build +stopped \(stall\): build stalled: no event from the agent for 0\.01 minutes; werk stopped it; now needs-human/);
    assert.match(liveLog(7, 'build'), /\d\d:\d\d:\d\d {2}werk {2}stopped: build stalled: no event from the agent for 0\.01 minutes; werk stopped it\n$/);
    assert.ok(journal().some((e) => e.kind === 'transition' && e.to === 'needs-human' && e.event === 'stopped' && e.reason?.includes('stalled')));
    assert.match(werk('log', '7').out, /build stopped \(stall\): build stalled/);
    assert.match(werk('status').out, /#7 needs-human[\s\S]*build stalled/);
  });

  it('stops an agent that repeats a tool call: needs-human with why loop', () => {
    fresh(claudeConfig());
    mark('claude-loop');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'needs-human');
    const [stop] = stopped();
    assert.equal(stop!.why, 'loop');
    assert.equal(stop!.reason, 'build looped: the same tool call (Bash echo loop) 5 times in a row; werk stopped it');
    assert.ok(gone(Number(readFileSync(join(fixture, 'claude.pid'), 'utf8'))));
    assert.equal(liveLog(7, 'build').split('\n').filter((l) => /^\d\d:\d\d:\d\d {2}tool {2}Bash echo loop$/.test(l)).length, 5, 'the sixth call is never read');
    assert.match(liveLog(7, 'build'), /werk {2}stopped: build looped/);
  });

  it('resumes a stopped build into the same session', () => {
    fresh(claudeConfig('stall_minutes = 0.01\n'));
    mark('claude-stall');
    assert.equal(werk('run').code, 0);
    const sid = claudeCalls('build')[0]!.sid;
    rmSync(join(fixture, 'claude-stall'));
    assert.equal(werk('resume', '7').code, 0);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.deepEqual(claudeCalls('build').map((c) => [c.mode, c.sid]), [['new', sid], ['resume', sid]]);
  });

  it('logs prints the readable log; --stage picks another; bad keys and missing logs are usage errors', () => {
    fresh(claudeConfig('', true));
    assert.equal(werk('logs', '7').code, 2);
    assert.match(werk('logs', '7').err, /no agent has run for #7/);
    assert.equal(werk('run').code, 0);
    const latest = werk('logs', '7');
    assert.equal(latest.code, 0, latest.err);
    assert.equal(latest.out, liveLog(7, 'review.code'), 'the latest started agent: the code reviewer');
    assert.equal(werk('logs', '7', '--stage', 'build').out, liveLog(7, 'build'));
    assert.equal(werk('logs', '7', '--stage', 'review.code').out, liveLog(7, 'review.code'));
    assert.match(werk('logs', '7', '--stage', 'review.code').out, /init {2}session/);
    const bad = werk('logs', '7', '--stage', 'gate');
    assert.equal(bad.code, 2);
    assert.match(bad.err, /unknown stage "gate"; use one of: intake, spec, build, review\.code/);
    assert.equal(werk('logs', '7', '--stage', 'review.nope').code, 2);
    const none = werk('logs', '7', '--stage', 'intake');
    assert.equal(none.code, 2);
    assert.match(none.err, new RegExp(`no live log at ${join(root, '.werk', 'state', 'live', '7', 'intake.log').replaceAll('.', '\\.')}; werk run writes one for model profiles`));
    // A file at the old location is ignored.
    writeFileSync(join(root, '.werk', 'state', '7', 'intake.log'), '10:00:00  tool  Bash forged\n');
    const old = werk('logs', '7', '--stage', 'intake');
    assert.equal(old.code, 2);
    assert.match(old.err, /no live log at/);
    // A log that is not clean is printed without terminal escapes.
    mkdirSync(join(root, '.werk', 'state', 'live', '7'), { recursive: true });
    writeFileSync(join(root, '.werk', 'state', 'live', '7', 'intake.log'), '10:00:00  tool  Bash \u001b[31mred\u001b]0;x\u0007\n10:00:01  say  tail \u001b[0m');
    const planted = werk('logs', '7', '--stage', 'intake');
    assert.equal(planted.code, 0, planted.err);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(planted.out));
    assert.match(planted.out, /tool {2}Bash \[31mred\]0;x\n10:00:01 {2}say {2}tail \[0m\n$/);
    const json = werk('--json', 'logs', '7');
    assert.equal(json.code, 2);
    assert.match(json.out + json.err, /logs does not support --json/);
    assert.equal(werk('logs', '7', '-f').code, 0, 'following a finished action ends at once');
  });

  it('logs -f follows a running build and exits when its action has reported', async () => {
    fresh(claudeConfig());
    mark('claude-slow');
    const run = spawn(process.execPath, [CLI, '-C', root, 'run'], { env: env(), stdio: 'ignore' });
    procs.push(run);
    const runDone = new Promise<number | null>((res) => run.on('close', res));
    const until = async (f: () => boolean, ms = 20_000) => {
      const t0 = Date.now();
      while (!f()) {
        if (Date.now() - t0 > ms) throw new Error('timed out');
        await new Promise((res) => setTimeout(res, 50));
      }
    };
    await until(() => existsSync(join(root, '.werk', 'state', 'journal.jsonl')) && startedOf('build').length > 0);
    const follow = spawn(process.execPath, [CLI, '-C', root, 'logs', '-f', '7'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(follow);
    let out = '';
    follow.stdout.on('data', (d: Buffer) => (out += d.toString()));
    const code = await new Promise<number | null>((res) => follow.on('close', res));
    assert.equal(code, 0);
    assert.deepEqual(out.trimEnd().split('\n').map((l) => l.slice(10).split('  ')[0]), ['init', 'tool', 'tool', 'tool', 'done']);
    assert.match(out, /tool {2}Bash echo step 3/);
    assert.equal(await runDone, 0);
  });
});

describe('werk --help', () => {
  it('lists the run command with its description', () => {
    const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^\s+run \[--only <issue>\] \[--once \| --watch\]\s+\S/m);
  });
});
