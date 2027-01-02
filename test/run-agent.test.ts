// `werk agent` in sandboxed profiles: handing out, running and reporting an action from a sandboxed job.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { modelSandboxChecks } from '../src/doctor.js';
import { shellQuote } from '../src/engine.js';
import { addIssue, calls, claudeCalls, deleted, env, execs, journal, liveLog, mark, modelSandboxed, name, registerHooks, root, sandboxedBeforeEach, setup, stage, werk, worktree } from './run-harness.js';
import { UX, actions, claudeSandboxed, markerFile, only, pinPrompt, reports, sh, startedE, toBuild, toReview } from './run-agent-harness.js';

registerHooks();

describe('werk run, sandboxed profiles', () => {
  beforeEach(sandboxedBeforeEach);

  describe('werk agent', () => {
    it('hands a sandboxed model build out as exec, runs it in the job container, and journals and reports it itself', () => {
      setup(claudeSandboxed());
      toBuild();
      const a = only(7, 'build');
      assert.equal(a.kind, 'exec');
      assert.equal(a.command, `werk -C ${shellQuote(root)} agent 7`);
      assert.equal(a.cwd, root);
      assert.ok(!('agent' in a), 'an exec action carries no agent to start');
      assert.ok(a.prompt_file!.endsWith('build.prompt.md') && a.result_file!.endsWith('build.result.json'));
      assert.equal(a.worktree, worktree(7));
      assert.match(werk('next', '--only', '7').out, /#7 build: werk -C \S+ agent 7\n {2}prompt .*build\.prompt\.md\n {2}result .*build\.result\.json/);

      const r = sh(a);
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'gate' });
      assert.match(r.err, /#7 +build +started \(model m-x\)/);
      assert.equal(stage(7), 'gate');
      const wt = worktree(7);
      const stubs = execs().filter((c) => c.at(-1)!.startsWith('stub-claude '));
      assert.equal(claudeCalls().length, stubs.length, 'every stub-claude call is a container call');
      const build = stubs.find((c) => c.at(-1)!.includes('build.result.json'))!;
      assert.deepEqual([build[0], build[3], build[4], build[5], build[6], build[7]], ['exec', '-w', wt, name(7), 'sh', '-c']);
      const sid = claudeCalls('build')[0]!.sid;
      assert.deepEqual(startedE().filter((e) => e.stage === 'build').map((e) => e.session), [sid]);
      const report = reports().find((e) => e.stage === 'build' && e.valid)!;
      assert.equal(report.usage?.source, 'stream');
      assert.equal(report.session, sid);
      assert.match(liveLog(7, 'build'), /init {2}session [0-9a-f-]{36} model m-x\n[\s\S]*done {2}success/);
      assert.ok(!existsSync(markerFile(7, 'build')), 'the marker is gone with the process');
      assert.equal(deleted().includes(name(7)), false, 'the job container outlives a normal end');
    });

    it('prints the human report line without --json', () => {
      setup(claudeSandboxed());
      toBuild();
      const a = only(7, 'build');
      const r = spawnSync('sh', ['-c', a.command!], { cwd: a.cwd, encoding: 'utf8', env: env() });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '#7: now gate\n');
    });

    it('runs a sandboxed reviewer: the command carries --reviewer, the round waits for the other, the second closes it', () => {
      setup(claudeSandboxed() + UX);
      toReview();
      const ux = only(7, 'review', 'ux');
      const code = only(7, 'review', 'code');
      assert.equal(code.command, `werk -C ${shellQuote(root)} agent 7 --reviewer code`);
      assert.equal(ux.command, `werk -C ${shellQuote(root)} agent 7 --reviewer ux`);
      assert.ok(!('agent' in ux) && !('agent' in code));
      const first = sh(ux);
      assert.equal(first.code, 0, first.err);
      assert.deepEqual(JSON.parse(first.out), { issue: 7, stage: 'review', waiting_for: ['code'] });
      assert.match(first.err, /#7 +review \(ux\) +started \(model m-x\)/);
      const second = sh(code);
      assert.equal(second.code, 0, second.err);
      assert.deepEqual(JSON.parse(second.out), { issue: 7, stage: 'ready-to-merge' });
      assert.equal(reports().filter((e) => e.stage === 'review' && e.valid).length, 2);
      assert.deepEqual(startedE().filter((e) => e.stage === 'review').map((e) => e.reviewer).sort(), ['code', 'ux']);
      assert.match(liveLog(7, 'review.ux'), /init/);
    });

    it('reports an advisory reviewer failed when its result is invalid twice, and exits 0', () => {
      setup(claudeSandboxed() + UX.replace('always = true', 'always = true\nmode = "advisory"'));
      toReview();
      mark('always-invalid-review.ux');
      const ux = only(7, 'review', 'ux');
      assert.equal(ux.advisory, true);
      const r = sh(ux);
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'review', waiting_for: ['code'] });
      assert.equal(claudeCalls('review.ux').length, 2, 'one rerun');
      const mine = reports().filter((e) => e.reviewer === 'ux');
      assert.deepEqual(mine.map((e) => [e.valid, e.failed ?? false]), [[false, false], [false, false], [true, true]]);
      assert.equal(journal().filter((e) => e.kind === 'abandoned').length, 0);
    });

    it('reruns a rejected result once, continuing the session with the rejection in its brief', () => {
      setup(claudeSandboxed());
      toBuild();
      mark('invalid-first');
      const r = sh(only(7, 'build'));
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'gate' });
      assert.match(r.err, /#7 +build +result rejected, starting again/);
      const [first, again] = claudeCalls('build');
      assert.equal(first!.mode, 'new');
      assert.equal(again!.mode, 'resume');
      assert.equal(again!.sid, first!.sid);
      assert.match(again!.brief, /werk rejected your result: invalid build result for #7: .*Fix the result file, then stop\./);
      assert.deepEqual(reports().filter((e) => e.stage === 'build').map((e) => e.valid), [false, true]);
      assert.equal(startedE().filter((e) => e.stage === 'build').length, 2, 'each run is journaled');
    });

    it('leaves a result rejected twice for a person: exit 2, abandoned, the job stays in build', () => {
      setup(claudeSandboxed());
      toBuild();
      mark('always-invalid');
      const r = sh(only(7, 'build'));
      assert.equal(r.code, 2, r.err);
      assert.match((JSON.parse(r.out) as { error: string }).error, /result rejected twice, left for a person: invalid build result for #7/);
      assert.equal(stage(7), 'build');
      assert.equal(journal().filter((e) => e.kind === 'abandoned').length, 1);
      assert.deepEqual(reports().filter((e) => e.stage === 'build').map((e) => e.valid), [false, false]);
      assert.equal(claudeCalls('build').length, 2);
    });

    it('without model_command next keeps the agent form and werk agent refuses with no container call', () => {
      setup(modelSandboxed(''));
      addIssue(7);
      const [a] = actions();
      assert.equal(a!.kind, 'agent');
      assert.equal(a!.agent!.sandbox, 'box');
      assert.ok(!('command' in a!));
      const before = journal().length;
      const mtime = pinPrompt(a!.prompt_file!);
      const r = sh({ ...a!, command: `werk -C ${shellQuote(root)} agent 7`, cwd: root });
      assert.equal(r.code, 2, r.err);
      assert.match((JSON.parse(r.out) as { error: string }).error, /profile "modeled" uses a model \("m-x"\); set \[run\] model_command/);
      assert.equal(readFileSync(a!.prompt_file!, 'utf8'), "running agent's prompt\n");
      assert.equal(statSync(a!.prompt_file!).mtimeMs, mtime);
      assert.equal(journal().length, before);
      assert.deepEqual(calls(), []);
      const warned = modelSandboxChecks(loadConfig(root));
      assert.deepEqual(warned.map((c) => [c.name, c.warn]), [['profile modeled sandbox', true]]);
    });
  });
});
