import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ConfigError, deepMerge, parseConfig } from '../src/config.js';
import { doctor, nodeCheck } from '../src/doctor.js';
import { agentSpec, modelCommand } from '../src/engine.js';
import { type IntakeResult, parseResult, resultJsonSchema } from '../src/results.js';
import { reviewerProfile, routeReviewers } from '../src/routing.js';
import { BASE_CONFIG, config } from './helpers.js';

describe('config', () => {
  it('fills defaults', () => {
    const c = parseConfig({ ...BASE_CONFIG, limits: undefined });
    assert.deepEqual(c.limits, { gate_attempts: 3, review_rounds: 2 });
    assert.equal(c.spec.approval, 'none');
    assert.equal(c.merge.auto, 'never');
    assert.equal(c.gate.timeout, 20 * 60e3);
    assert.equal(c.runner, 'auto');
  });

  it('parses durations', () => {
    assert.equal(config({ gate: { command: 'x', timeout: '90s' } }).gate.timeout, 90e3);
    assert.throws(() => config({ gate: { command: 'x', timeout: '20 minutes' } }), ConfigError);
  });

  it('names every reference to a missing profile', () => {
    const bad = { ...BASE_CONFIG, stages: { ...BASE_CONFIG.stages, build: { agent: 'nope' } }, reviewers: [{ name: 'code', agent: 'gone' }] };
    assert.throws(
      () => parseConfig(bad),
      (e: Error) => /stages\.build\.agent: no agent profile named "nope"/.test(e.message) && /reviewers\.0\.agent: no agent profile named "gone"/.test(e.message),
    );
  });

  it('requires exactly one of model and command', () => {
    assert.throws(() => config({ agents: { ...BASE_CONFIG.agents, x: {} } }), /exactly one/);
    assert.throws(() => config({ agents: { ...BASE_CONFIG.agents, x: { model: 'a', command: 'b' } } }), /exactly one/);
    assert.throws(() => config({ agents: { ...BASE_CONFIG.agents, x: { model: 'a', resume: 'b' } } }), /"resume" needs "command"/);
  });

  it('accepts every merge.auto value, and nothing else', () => {
    for (const auto of ['never', 'low-risk', 'always']) assert.equal(config({ merge: { auto } }).merge.auto, auto);
    assert.throws(() => config({ merge: { auto: 'sometimes' } }), ConfigError);
  });

  it('requires the code reviewer', () => {
    assert.throws(() => config({ reviewers: [{ name: 'ux', agent: 'fast' }] }), /reviewer named "code"/);
  });

  it('rejects unknown keys', () => {
    assert.throws(() => config({ concurency: 2 }), /concurency|Unrecognized/);
  });

  it('merges local overrides key by key', () => {
    const merged = deepMerge({ agents: { fast: { model: 'a' }, strong: { model: 'b' } } }, { agents: { fast: { model: 'c' } } });
    assert.deepEqual(merged, { agents: { fast: { model: 'c' }, strong: { model: 'b' } } });
  });
});

describe('run config', () => {
  it('defaults pal_agent and rejects a bad type', () => {
    assert.equal(parseConfig({ ...BASE_CONFIG }).run.pal_agent, 'claude --permission-mode auto');
    assert.equal(parseConfig({ ...BASE_CONFIG, run: {} }).run.pal_agent, 'claude --permission-mode auto');
    assert.equal(parseConfig({ ...BASE_CONFIG, run: { pal_agent: 'x --y' } }).run.pal_agent, 'x --y');
    assert.throws(() => parseConfig({ ...BASE_CONFIG, run: { pal_agent: 3 } }), ConfigError);
    assert.throws(() => parseConfig({ ...BASE_CONFIG, run: { other: 1 } }), ConfigError);
  });
});

describe('results', () => {
  it('requires a message for needs-info, reject and blocked', () => {
    assert.equal(parseResult('intake', '{"verdict":"needs-info"}').ok, false);
    assert.equal(parseResult('intake', '{"verdict":"reject","message":"no"}').ok, true);
    assert.equal(parseResult('build', '{"verdict":"blocked"}').ok, false);
  });

  it('requires type, slug and risk to accept', () => {
    const r = parseResult('intake', '{"verdict":"accept"}');
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : '', /type.*slug.*risk/s);
    assert.equal(parseResult('intake', '{"verdict":"accept","type":"fix","slug":"Bad Slug","risk":"low"}').ok, false);
  });

  it('only must findings force changes', () => {
    const should = '[{"file":"a","line":1,"severity":"should","summary":"s"}]';
    const must = '[{"file":"a","line":1,"severity":"must","summary":"s"}]';
    assert.equal(parseResult('review', `{"verdict":"approve","findings":${should}}`).ok, true);
    assert.equal(parseResult('review', `{"verdict":"changes","findings":${should}}`).ok, false);
    assert.equal(parseResult('review', `{"verdict":"approve","findings":${must}}`).ok, false);
    assert.equal(parseResult('review', `{"verdict":"changes","findings":${must}}`).ok, true);
  });

  it('accepts an optional session on every stage, but never advertises it', () => {
    const valid = {
      intake: { verdict: 'accept', type: 'fix', slug: 's', risk: 'low' },
      spec: { spec_markdown: 'x' },
      build: { verdict: 'done', pr_title: 't', pr_body: 'b' },
      review: { verdict: 'approve', findings: [] },
    } as const;
    for (const stage of ['intake', 'spec', 'build', 'review'] as const) {
      assert.equal(parseResult(stage, JSON.stringify(valid[stage])).ok, true, stage);
      const withSession = parseResult(stage, JSON.stringify({ ...valid[stage], session: ' h1 ' }));
      assert.equal(withSession.ok && (withSession.value as { session?: string }).session, 'h1', stage);
      for (const bad of ['', '  ', 3]) {
        const r = parseResult(stage, JSON.stringify({ ...valid[stage], session: bad }));
        assert.equal(r.ok, false, stage);
        assert.match(!r.ok ? r.error : '', /session/);
      }
      assert.equal('session' in ((resultJsonSchema(stage) as { properties: object }).properties), false, stage);
    }
  });

  it('reports invalid JSON', () => {
    const r = parseResult('spec', '{');
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : '', /not valid JSON/);
  });
});

describe('review routing', () => {
  const cfg = config();
  const intake: IntakeResult = { verdict: 'accept', type: 'fix', slug: 's', risk: 'low', flags: [] };

  it('always runs the code reviewer', () => {
    assert.deepEqual(routeReviewers(cfg, intake, ['README.md']), ['code']);
  });
  it('adds reviewers by flag', () => {
    assert.deepEqual(routeReviewers(cfg, { ...intake, flags: ['security'] }, []), ['code', 'security']);
  });
  it('adds reviewers by path glob on the diff', () => {
    assert.deepEqual(routeReviewers(cfg, intake, ['src/ui/button.tsx']), ['code', 'ux']);
  });
  it('uses agent_high_risk for high-risk jobs', () => {
    const code = cfg.reviewers.find((r) => r.name === 'code')!;
    assert.equal(reviewerProfile(code, intake), 'fast');
    assert.equal(reviewerProfile(code, { ...intake, risk: 'high' }), 'balanced');
  });
});

describe('agent profiles', () => {
  it('passes a model through untouched', () => {
    assert.deepEqual(agentSpec('fast', { model: 'x y' }, {}, null), { profile: 'fast', model: 'x y' });
  });
  it('fills command placeholders, quoted', () => {
    const s = agentSpec('o', { command: 'a --p {prompt_file} {worktree}', resume: 'a r {session} {prompt_file}' }, { prompt_file: '/x y/p.md', worktree: '/w' }, null);
    assert.deepEqual(s, { profile: 'o', command: "a --p '/x y/p.md' /w" });
    const r = agentSpec('o', { command: 'a', resume: 'a r {session} {prompt_file}' }, { prompt_file: '/p.md' }, 'abc');
    assert.equal(r.resume, 'a r abc /p.md');
  });
});

describe('[run] config', () => {
  it('is optional and strict', () => {
    assert.deepEqual(config().run, { pal_agent: 'claude --permission-mode auto' });
    assert.equal(config({ run: { model_command: 'a {model}' } }).run.model_command, 'a {model}');
    assert.throws(() => config({ run: { model_resume: 'a {session}' } }), (e) => e instanceof ConfigError && /"model_resume" needs "model_command"/.test(e.message));
    assert.throws(() => config({ run: { model_command: 'a', other: 'x' } }), ConfigError);
    assert.throws(() => config({ run: { model_command: '' } }), ConfigError);
  });
  it('fills a model command, quoted, and resumes only with a session', () => {
    const run = { model_command: 'a --m {model} {prompt_file}', model_resume: 'a r {session} --m {model}' };
    assert.deepEqual(modelCommand(run, 'x y', { prompt_file: '/p.md' }, null), { command: "a --m 'x y' /p.md" });
    assert.deepEqual(modelCommand(run, 'x', { prompt_file: '/p.md' }, 's1'), { command: 'a --m x /p.md', resume: 'a r s1 --m x' });
    assert.equal(modelCommand({ model_command: 'a' }, 'x', {}, 's1')!.resume, undefined);
    assert.equal(modelCommand({}, 'x', {}, null), null);
  });
  it('is checked by doctor only when model_command is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-doctor-'));
    try {
      mkdirSync(join(dir, '.werk'));
      const base = 'concurrency = 1\n[agents.m]\nmodel = "m"\n[source]\nkind = "fixture"\ndir = "f"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n';
      const check = async (extra: string) => {
        writeFileSync(join(dir, '.werk', 'config.toml'), base + extra);
        return (await doctor(dir)).find((c) => c.name === 'run model_command');
      };
      const bad = await check('[run]\nmodel_command = "no-such-cmd-xyz {prompt_file}"\n');
      assert.equal(bad?.ok, false);
      assert.match(bad!.detail, /no-such-cmd-xyz/);
      assert.equal((await check('[run]\nmodel_command = "sh -c true"\n'))?.ok, true);
      assert.equal(await check(''), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('exec helpers', () => {
  it('reads the first word of a command line', async () => {
    const { firstWord } = await import('../src/exec.js');
    assert.equal(firstWord('  codex exec --x'), 'codex');
    assert.equal(firstWord("'/opt/my agent' run"), '/opt/my agent');
    assert.equal(firstWord('./checks.sh'), './checks.sh');
  });
});

describe('state locks', () => {
  it('takes over a lock left by a dead process, and waits on a live one', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { StateStore, lockIsStale } = await import('../src/state.js');
    const root = mkdtempSync(join(tmpdir(), 'werk-lock-'));
    const store = new StateStore(root);
    const lock = join(store.dir, '5.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'pid'), '999999');
    assert.equal(lockIsStale(lock), true);
    assert.equal(await store.withLock(5, async () => 'ran'), 'ran');
    assert.equal(existsSync(lock), false);
    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), String(process.pid));
    assert.equal(lockIsStale(lock), false);
  });
});

describe('worktree exchange folder', () => {
  it('is excluded from git once, through the shared info/exclude', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const { excludeExchangeDir } = await import('../src/engine.js');
    const base = mkdtempSync(join(tmpdir(), 'werk-ex-'));
    const repo = join(base, 'repo');
    const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = join(base, 'wt');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feature');
    await excludeExchangeDir(wt);
    await excludeExchangeDir(wt);
    mkdirSync(join(wt, '.werk-job'));
    writeFileSync(join(wt, '.werk-job', 'build.prompt.md'), 'x');
    assert.equal(git(wt, 'status', '--porcelain'), '');
    assert.equal(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((l) => l === '/.werk-job/').length, 1);
  });
});

describe('doctor node check', () => {
  it('passes on the minimum and fails by name below it', () => {
    assert.equal(nodeCheck('26.0.0').ok, true);
    const old = nodeCheck('22.20.0');
    assert.equal(old.ok, false);
    assert.equal(old.name, 'node');
    assert.match(old.detail, /Node 22\.20\.0 is too old; werk needs Node 26 or later/);
  });
});
