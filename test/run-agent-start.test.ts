// `werk agent` in sandboxed profiles: one-shot containers, usage errors, existing results, the token check and agents started together.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { shellQuote } from '../src/engine.js';
import { addIssue, calls, claudeCalls, config, deleted, envs, execs, extraEnv, fixture, isJobEnv, jobEnvFiles, journal, mark, name, registerHooks, root, runD, runRm, sandboxedBeforeEach, setup, sleepUntil, stage, storeToken, stubCalls, werk } from './run-harness.js';
import { UX, actions, claudeSandboxed, only, pinPrompt, reports, sh, spawnAgent, startedE, step, toBuild, toReview } from './run-agent-harness.js';

registerHooks();

describe('werk run, sandboxed profiles', () => {
  beforeEach(sandboxedBeforeEach);

  describe('werk agent', () => {
    it('runs a sandboxed command profile in a one-shot container, gone afterwards', () => {
      addIssue(7);
      const [a] = actions();
      assert.equal(a!.kind, 'exec');
      assert.equal(a!.command, `werk -C ${shellQuote(root)} agent 7`);
      assert.equal(a!.worktree, null);
      assert.ok(!('agent' in a!));
      const r = sh(a!);
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'spec' });
      assert.deepEqual(runRm().map((c) => c[c.indexOf('--name') + 1]), [name(7, '-intake')]);
      assert.equal(execs().filter((c) => c[5] === name(7, '-intake') && c.at(-1)!.startsWith('stub-agent ')).length, 1);
      assert.equal(stubCalls('intake'), 1);
      assert.deepEqual(deleted(), [name(7, '-intake')]);
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.deepEqual(startedE().map((e) => e.stage), ['intake']);
      assert.equal(runD().length, 0, 'no job container for a stage without a worktree');
    });

    it('is a usage error, with nothing journaled and no container call, for what it cannot run', () => {
      setup(claudeSandboxed() + '\n[[reviewers]]\nname = "size"\ncheck = "true"\nalways = true\n' + UX);
      toReview();
      const agent = (...args: string[]) => werk('--json', 'agent', ...args);
      const rejects = (r: ReturnType<typeof werk>, message: RegExp) => {
        assert.equal(r.code, 2, r.err);
        assert.match((JSON.parse(r.out) as { error: string }).error, message);
      };
      const entries = journal().length;
      const callsBefore = calls().length;
      rejects(agent('99'), /no job for issue #99/);
      rejects(agent('7'), /needs --reviewer with one of: /);
      rejects(agent('7', '--reviewer', 'nope'), /needs --reviewer with one of: /);
      rejects(agent('7', '--reviewer', 'size'), /reviewer "size" is a check; werk check runs and reports it/);
      rejects(agent(), /agent needs an issue number/);
      assert.equal(stage(7), 'review');
      assert.equal(journal().length, entries);
      assert.equal(calls().length, callsBefore);
    });

    it('is a usage error in a stage that runs no agent, or with --reviewer outside review', () => {
      setup(claudeSandboxed());
      toBuild();
      const unchanged = (args: string[], message: RegExp) => {
        const entries = journal().length;
        const callsBefore = calls().length;
        const r = werk('--json', 'agent', ...args);
        assert.equal(r.code, 2, r.err);
        assert.match((JSON.parse(r.out) as { error: string }).error, message);
        assert.equal(journal().length, entries);
        assert.equal(calls().length, callsBefore);
      };
      unchanged(['7', '--reviewer', 'code'], /--reviewer only applies to the review stage; issue #7 is in "build"/);
      step('build');
      unchanged(['7'], /issue #7 is in stage "gate", which runs no agent/);
    });

    it('refuses a profile without a sandbox: a driver runs it itself', () => {
      setup(config());
      addIssue(7);
      const [a] = actions();
      assert.equal(a!.kind, 'agent');
      const mtime = pinPrompt(a!.prompt_file!);
      const r = werk('--json', 'agent', '7');
      assert.equal(r.code, 2, r.err);
      assert.match((JSON.parse(r.out) as { error: string }).error, /profile "stub" has no sandbox; a driver runs it itself/);
      assert.equal(readFileSync(a!.prompt_file!, 'utf8'), "running agent's prompt\n");
      assert.equal(statSync(a!.prompt_file!).mtimeMs, mtime);
      assert.equal(stubCalls('intake'), 0);
      assert.ok(!journal().some((e) => e.kind === 'started'));
    });

    it('reports an existing valid result file without starting the agent', () => {
      setup(claudeSandboxed());
      toBuild();
      const a = only(7, 'build');
      writeFileSync(a.result_file!, JSON.stringify({ verdict: 'done', pr_title: 'T', pr_body: 'B.' }));
      const before = calls().length;
      const r = sh(a);
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'gate' });
      assert.equal(claudeCalls('build').length, 0);
      assert.equal(calls().length, before, 'no container call');
      assert.ok(!startedE().some((e) => e.stage === 'build'));
      assert.deepEqual(reports().filter((e) => e.stage === 'build').map((e) => e.valid), [true]);
    });

    it('counts an existing invalid result file as the first rejection', () => {
      setup(claudeSandboxed());
      toBuild();
      const a = only(7, 'build');
      writeFileSync(a.result_file!, '{"verdict":"done"}');
      const r = sh(a);
      assert.equal(r.code, 0, r.err);
      assert.equal(claudeCalls('build').length, 1, 'started once, to rerun');
      assert.deepEqual(reports().filter((e) => e.stage === 'build').map((e) => e.valid), [false, true]);
    });

    it('refuses without a Claude token: exit 1, sandbox box on stderr, nothing journaled as started', () => {
      setup(claudeSandboxed());
      addIssue(7);
      extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
      const a = only(7, 'intake');
      const r = sh(a);
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, /sandbox box: no Claude token/);
      assert.match((JSON.parse(r.out) as { error: string }).error, /^sandbox box: no Claude token/);
      assert.ok(!journal().some((e) => e.kind === 'started'));
      assert.equal(claudeCalls().length, 0);
      assert.equal(stage(7), 'intake');
    });

    it('takes the token from the werk login file when the environment has none (the /werk case)', () => {
      setup(claudeSandboxed());
      addIssue(7);
      extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
      storeToken('stored-token-value');
      const r = sh(only(7, 'intake'));
      assert.equal(r.code, 0, r.err);
      assert.equal(claudeCalls().length, 1);
      assert.ok(envs().length > 0);
      for (const e of envs()) assert.ok(e.content.startsWith('CLAUDE_CODE_OAUTH_TOKEN=stored-token-value\n'), e.content);
    });

    it('starts the job container once for reviewers started together, and both report', async () => {
      setup(claudeSandboxed() + UX);
      toReview();
      rmSync(join(fixture, 'container', 'containers', name(7)));
      rmSync(join(root, 'container.log'));
      const ux = only(7, 'review', 'ux');
      const code = only(7, 'review', 'code');
      const [a, b] = await Promise.all([spawnAgent(ux).exited, spawnAgent(code).exited]);
      assert.equal(a.code, 0, a.err);
      assert.equal(b.code, 0, b.err);
      assert.equal(runD().length, 1, JSON.stringify(runD()));
      assert.equal(stage(7), 'ready-to-merge');
      assert.equal(reports().filter((e) => e.stage === 'review' && e.valid).length, 2);
      assert.ok(!existsSync(join(root, '.werk', 'state', '7.start.lock')), 'the lock is released');
    });

    it('reports a reviewer whose result the closing round already used: counted, with its session and usage', async () => {
      setup(claudeSandboxed() + UX);
      toReview();
      mark('claude-wait-review.ux');
      const ux = only(7, 'review', 'ux');
      const running = spawnAgent(ux);
      try {
        await sleepUntil(() => existsSync(join(fixture, 'claude-waiting-review.ux')));
        assert.ok(existsSync(join(fixture, 'claude-waiting-review.ux')), 'the ux reviewer runs and waits');
        writeFileSync(ux.result_file!, '{"verdict":"changes","findings":[{"file":"src/a.ts","line":4,"severity":"must","summary":"fix it"}]}');
        const closing = sh(only(7, 'review', 'code'));
        assert.equal(closing.code, 0, closing.err);
        assert.equal(stage(7), 'build');
      } finally {
        rmSync(join(fixture, 'claude-wait-review.ux'), { force: true });
      }
      const r = await running.exited;
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'build', counted: true });
      const sid = claudeCalls('review.ux')[0]!.sid;
      const mine = reports().filter((e) => e.reviewer === 'ux');
      assert.equal(mine.length, 1, JSON.stringify(mine));
      assert.equal(mine[0]!.valid, true);
      assert.equal(mine[0]!.counted, true);
      assert.equal(mine[0]!.session, sid);
      assert.ok(mine[0]!.usage);
      assert.equal(journal().filter((e) => e.kind === 'abandoned').length, 0);
      const state = JSON.parse(readFileSync(join(root, '.werk', 'state', '7.json'), 'utf8')) as { sessions: Record<string, string>; review: { counted?: string[] } };
      assert.equal(state.sessions['review:ux'], sid);
      assert.ok(!state.review.counted?.includes('ux'));
      step('build');
      assert.equal(werk('gate', '7').code, 0);
      assert.equal(stage(7), 'review');
      const again = sh(only(7, 'review', 'ux'));
      assert.equal(again.code, 0, again.err);
      const calls = claudeCalls('review.ux');
      assert.equal(calls.at(-1)!.mode, 'resume');
      assert.equal(calls.at(-1)!.sid, sid);
    });

    it('still treats a reviewer neither pending nor counted as moved: nothing journaled', async () => {
      setup(claudeSandboxed() + UX);
      toReview();
      mark('claude-wait-review.ux');
      const ux = only(7, 'review', 'ux');
      const running = spawnAgent(ux);
      try {
        await sleepUntil(() => existsSync(join(fixture, 'claude-waiting-review.ux')));
        writeFileSync(ux.result_file!, '{"verdict":"approve","findings":[]}');
        assert.equal(sh(only(7, 'review', 'code')).code, 0);
        // A second report for ux's result would leave `counted` too: drop it, as if ux had been reported already.
        const f = join(root, '.werk', 'state', '7.json');
        const st = JSON.parse(readFileSync(f, 'utf8')) as { review: { counted?: string[] } };
        delete st.review.counted;
        writeFileSync(f, JSON.stringify(st));
      } finally {
        rmSync(join(fixture, 'claude-wait-review.ux'), { force: true });
      }
      const r = await running.exited;
      assert.equal(r.code, 0, r.err);
      assert.equal(JSON.parse(r.out).counted, undefined);
      assert.equal(reports().filter((e) => e.reviewer === 'ux').length, 0);
    });

    it('gives each agent process of a job its own env file and proxy, which outlive a sibling that exits', async () => {
      setup(claudeSandboxed() + UX);
      toReview();
      rmSync(join(fixture, 'container', 'containers', name(7)));
      rmSync(join(root, 'container.log'));
      rmSync(join(root, 'container.log.envs'), { force: true });
      mark('claude-wait-review.code');
      const ux = spawnAgent(only(7, 'review', 'ux'));
      const code = spawnAgent(only(7, 'review', 'code'));
      try {
        await sleepUntil(() => existsSync(join(fixture, 'claude-waiting-review.code')));
        assert.ok(existsSync(join(fixture, 'claude-waiting-review.code')), 'the code reviewer runs and waits');
        const a = await ux.exited;
        assert.equal(a.code, 0, a.err);
        const agentExecs = execs().filter((c) => c.at(-1)!.includes('stub-claude'));
        assert.equal(agentExecs.length, 2);
        const files = agentExecs.map((c) => c[2]!);
        assert.notEqual(files[0], files[1]);
        for (const f of files) assert.ok(isJobEnv(7, f), f);
        const portOf = (f: string) => /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:(\d+)$/m.exec(envs().find((e) => e.file === f)!.content)![1]!;
        const [p1, p2] = files.map(portOf);
        assert.notEqual(p1, p2);
        const codeFile = agentExecs.find((c) => c.at(-1)!.includes('review.code'))![2]!;
        const uxFile = agentExecs.find((c) => c.at(-1)!.includes('review.ux'))![2]!;
        assert.ok(!existsSync(uxFile), 'the first process removed its file');
        assert.ok(existsSync(codeFile), 'the second keeps its own');
        await new Promise<void>((res, rej) => {
          const socket = connect({ host: '127.0.0.1', port: Number(portOf(codeFile)) });
          socket.once('connect', () => (socket.destroy(), res()));
          socket.once('error', rej);
        });
      } finally {
        rmSync(join(fixture, 'claude-wait-review.code'), { force: true });
      }
      const b = await code.exited;
      assert.equal(b.code, 0, b.err);
      assert.deepEqual(jobEnvFiles(7), []);
      assert.equal(runD().length, 1, JSON.stringify(runD()));
    });
  });
});
