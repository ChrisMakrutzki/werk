import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, describe, it } from 'node:test';
import { agentInJobContainer, buildSandbox, builderInContainer, ConfigError, deepMerge, parseConfig, repoSlug, sandboxImage, sinceMs } from '../src/config.js';
import { conventionsCheck, doctor, fileCountCheck, flagCheck, ignoredCheck, issuesCheck, mergeChecks, modelSandboxChecks, mutationCheck, nodeCheck, sandboxChecks } from '../src/doctor.js';
import { agentSpec, dependsOn, modelCommand, resolveRunner } from '../src/engine.js';
import { which } from '../src/exec.js';
import { FixtureGit } from '../src/fixture.js';
import { type IntakeResult, parseResult, resultJsonSchema } from '../src/results.js';
import { intakeFlagsLine, reviewerProfile, routeReviewers } from '../src/routing.js';
import { parseListeners } from '../src/sandbox.js';
import { issueRef, newJob, parseIssueRef } from '../src/types.js';
import { BASE_CONFIG, config } from './helpers.js';

// `doctor(dir)` reads the token store from process.env: keep it off the developer's real one (this file runs in its own process).
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'werk-xdg-'));
after(() => rmSync(process.env.XDG_CONFIG_HOME!, { recursive: true, force: true }));

describe('config', () => {
  it('fills defaults', () => {
    const c = parseConfig({ ...BASE_CONFIG, limits: undefined });
    assert.deepEqual(c.limits, { gate_attempts: 3, review_rounds: 2, stop_on_repeated_must: false, serialize_overlapping: true });
    assert.equal(c.spec.approval, 'none');
    assert.equal(c.merge.auto, 'never');
    assert.equal(c.gate.timeout, 20 * 60e3);
    assert.equal(c.runner, 'auto');
  });

  it('limits.serialize_overlapping defaults to true, accepts false, rejects a non-boolean', () => {
    assert.equal(config().limits.serialize_overlapping, true);
    assert.equal(config({ limits: { serialize_overlapping: false } }).limits.serialize_overlapping, false);
    for (const bad of ['no', 0, null]) assert.throws(() => config({ limits: { serialize_overlapping: bad } }), ConfigError);
  });

  it('limits.awaiting_review is optional and a positive integer', () => {
    assert.equal(parseConfig(BASE_CONFIG).limits.awaiting_review, undefined);
    assert.equal(config({ limits: { awaiting_review: 3 } }).limits.awaiting_review, 3);
    for (const bad of [0, -1, 1.5]) assert.throws(() => config({ limits: { awaiting_review: bad } }), ConfigError);
  });

  it('parses durations', () => {
    assert.equal(config({ gate: { command: 'x', timeout: '90s' } }).gate.timeout, 90e3);
    assert.throws(() => config({ gate: { command: 'x', timeout: '20 minutes' } }), ConfigError);
  });

  describe('reviewer flags', () => {
    const withFlags = (flags: unknown[]) => config({ reviewers: [{ name: 'code', agent: 'fast' }, { name: 'db', agent: 'fast', flags }] }).reviewers[1]!.flags;
    it('takes plain strings and tables, normalised to { name, when? }', () => {
      assert.deepEqual(withFlags(['ui', { name: 'db', when: 'touches the schema or migrations' }]), [{ name: 'ui' }, { name: 'db', when: 'touches the schema or migrations' }]);
    });
    it('rejects a table without name or when, with an empty one, or with an unknown key', () => {
      for (const bad of [{ name: 'db' }, { name: 'db', when: '' }, { when: 'x' }, { name: '', when: 'x' }, { name: 'db', when: 'x', extra: 1 }]) {
        assert.throws(() => withFlags([bad]), ConfigError, JSON.stringify(bad));
      }
    });
    it('names the path of a bad flag', () => {
      assert.throws(() => withFlags([{ name: 'db' }]), /reviewers\.1\.flags\.0\.when/);
      assert.throws(() => withFlags([{ when: 'x' }]), /reviewers\.1\.flags\.0\.name/);
    });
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

  it('merge.after_update is unset by default, takes a command, and is not empty', () => {
    assert.equal(config({}).merge.after_update, undefined);
    assert.equal(config({ merge: { after_update: 'npm run build' } }).merge.after_update, 'npm run build');
    assert.throws(() => config({ merge: { after_update: '' } }), ConfigError);
  });

  it('merge.via is pr or local and merge.push is none or main; push = "main" needs via = "local"', () => {
    assert.equal(config({}).merge.via, 'pr');
    assert.equal(config({}).merge.push, 'none');
    assert.equal(config({ merge: { via: 'local' } }).merge.via, 'local');
    assert.equal(config({ merge: { via: 'local', push: 'main' } }).merge.push, 'main');
    assert.throws(() => config({ merge: { via: 'sometimes' } }), ConfigError);
    assert.throws(() => config({ merge: { via: 'local', push: 'all' } }), ConfigError);
    assert.throws(() => config({ merge: { push: 'main' } }), /"push" needs via = "local"/);
    assert.throws(() => config({ merge: { via: 'pr', push: 'main' } }), ConfigError);
  });

  it('requires the code reviewer', () => {
    assert.throws(() => config({ reviewers: [{ name: 'ux', agent: 'fast' }] }), /reviewer named "code"/);
  });

  describe('reviewer mode', () => {
    const withMode = (mode?: unknown, name = 'ux') =>
      config({ reviewers: [{ name: 'code', agent: 'fast' }, { name, agent: 'fast', ...(mode === undefined ? {} : { mode }) }] });
    it('defaults to blocking', () => {
      assert.equal(withMode().reviewers[1]!.mode, 'blocking');
    });
    it('accepts advisory on a reviewer other than code', () => {
      assert.equal(withMode('advisory').reviewers[1]!.mode, 'advisory');
    });
    it('rejects an advisory code reviewer, naming it', () => {
      assert.throws(
        () => config({ reviewers: [{ name: 'code', agent: 'fast', mode: 'advisory' }] }),
        (e: Error) => /reviewers\.0\.mode: the "code" reviewer must be blocking/.test(e.message),
      );
    });
    it('rejects an unknown mode', () => {
      assert.throws(() => withMode('loud'), /reviewers\.1\.mode/);
    });
  });

  describe('check reviewers', () => {
    const code = { name: 'code', agent: 'fast' };
    const rev = (extra: Record<string, unknown>) => () => config({ reviewers: [code, { name: 'a11y', ...extra }] });
    it('parses a check reviewer with a timeout, flags and paths', () => {
      const r = rev({ check: 'npx axe-ci {pr_url}', timeout: '5m', flags: ['ui'], paths: ['src/ui/**'] })().reviewers[1]!;
      assert.deepEqual([r.agent, r.check, r.timeout, r.flags, r.paths], [undefined, 'npx axe-ci {pr_url}', 300e3, [{ name: 'ui' }], ['src/ui/**']]);
    });
    it('needs exactly one of agent and check, at the reviewer', () => {
      assert.throws(rev({ agent: 'fast', check: 'true' }), /reviewers\.1: a reviewer has exactly one of "agent" and "check"/);
      assert.throws(rev({}), /reviewers\.1: a reviewer has exactly one of "agent" and "check"/);
      assert.throws(rev({ check: '' }), /reviewers\.1\.check/);
    });
    it('agent_high_risk and skills need agent; timeout needs check', () => {
      assert.throws(rev({ check: 'true', agent_high_risk: 'strong' }), /reviewers\.1\.agent_high_risk: "agent_high_risk" needs "agent"/);
      assert.throws(rev({ check: 'true', skills: ['x'] }), /reviewers\.1\.skills: "skills" needs "agent"/);
      assert.throws(rev({ agent: 'fast', timeout: '5m' }), /reviewers\.1\.timeout: "timeout" needs "check"/);
      assert.throws(rev({ check: 'true', timeout: 'soon' }), /reviewers\.1\.timeout/);
    });
    it('the code reviewer cannot be a check', () => {
      assert.throws(() => config({ reviewers: [{ name: 'code', check: 'true' }] }), /the "code" reviewer needs "agent"; it cannot be a check/);
    });
    it('is routed by flag, path and trigger like an agent reviewer', () => {
      const c = config({ reviewers: [code, { name: 'a11y', check: 'true', flags: ['ui'] }, { name: 'size', check: 'true', paths: ['dist/**'] }, { name: 'lic', check: 'true', always: true }] });
      const intake: IntakeResult = { verdict: 'accept', type: 'fix', slug: 'x', risk: 'low', flags: ['ui'] };
      assert.deepEqual(routeReviewers(c, intake, []), ['code', 'a11y', 'lic']);
      assert.deepEqual(routeReviewers(c, undefined, ['dist/a.js']), ['code', 'size', 'lic']);
    });
  });

  describe('verify', () => {
    it('defaults to the test globs, no reproduction command and the gate timeout', () => {
      const v = config().verify;
      assert.deepEqual(v.tests, ['**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*.*', '**/__tests__/**', 'test/**', 'tests/**']);
      assert.deepEqual([v.repro, v.timeout], [undefined, undefined]);
    });
    it('parses its keys', () => {
      assert.deepEqual(config({ verify: { tests: ['t/**'], repro: 'npm test', mutation: 'npx stryker {out}', timeout: '10m' } }).verify, { tests: ['t/**'], repro: 'npm test', mutation: 'npx stryker {out}', timeout: 600e3 });
    });
    it('rejects a timeout that is not a duration, and an unknown key', () => {
      assert.throws(() => config({ verify: { timeout: 'ten minutes' } }), /verify\.timeout/);
      assert.throws(() => config({ verify: { nope: 'x' } }), /verify/);
    });
  });

  it('rejects unknown keys', () => {
    assert.throws(() => config({ concurency: 2 }), /concurency|Unrecognized/);
  });

  it('merges local overrides key by key', () => {
    const merged = deepMerge({ agents: { fast: { model: 'a' }, strong: { model: 'b' } } }, { agents: { fast: { model: 'c' } } });
    assert.deepEqual(merged, { agents: { fast: { model: 'c' }, strong: { model: 'b' } } });
  });
});

describe('review.should config', () => {
  const status = { ready: 'Ready', in_progress: 'In progress', needs_info: 'Needs info', spec_review: 'Spec review', approved: 'Approved', needs_human: 'Needs human', ready_to_merge: 'Ready to merge', done: 'Done', rejected: 'Rejected' };
  const project = (extra: Record<string, unknown> = {}) => ({ kind: 'github-project', owner: 'o', number: 1, status, ...extra });
  const errorOf = (over: Record<string, unknown>) => {
    try {
      config(over);
    } catch (e) {
      return (e as Error).message;
    }
    assert.fail('expected a ConfigError');
  };

  it('defaults to comment and accepts the three values', () => {
    assert.equal(config().review.should, 'comment');
    for (const should of ['comment', 'fix', 'file']) assert.equal(config({ review: { should } }).review.should, should);
  });
  it('rejects any other value and an unknown key, naming the path', () => {
    assert.match(errorOf({ review: { should: 'ignore' } }), /review\.should/);
    assert.match(errorOf({ review: { shoud: 'fix' } }), /review/);
  });
  it('"file" with a github-project source needs source.backlog', () => {
    assert.match(errorOf({ source: project(), review: { should: 'file' } }), /source\.backlog/);
    assert.equal(config({ source: project({ backlog: 'Backlog' }), review: { should: 'file' } }).source.kind, 'github-project');
    assert.equal(config({ source: project() }).review.should, 'comment');
  });
  it('source.backlog must differ from the ready and approved options', () => {
    for (const same of ['Ready', 'Approved']) assert.match(errorOf({ source: project({ backlog: same }) }), /source\.backlog/);
  });
  it('a fixture source with "file" needs no backlog', () => {
    assert.equal(config({ review: { should: 'file' } }).review.should, 'file');
  });
});

describe('files source config', () => {
  it('kind = "files" parses and takes no other key', () => {
    assert.deepEqual(config({ source: { kind: 'files' } }).source, { kind: 'files' });
    assert.throws(() => config({ source: { kind: 'files', dir: 'issues' } }), ConfigError);
    assert.throws(() => config({ source: { kind: 'files', backlog: 'Backlog' } }), ConfigError);
  });
  it('review.should = "file" is valid without a backlog', () => {
    assert.equal(config({ source: { kind: 'files' }, review: { should: 'file' } }).review.should, 'file');
  });
  it('the branch default is W-based for files and #-based otherwise; a custom template is kept', () => {
    assert.equal(config({ source: { kind: 'files' } }).branch, '{type}/{slug}-W-{issue}');
    assert.equal(config().branch, '{type}/{slug}-#{issue}');
    assert.equal(config({ source: { kind: 'github-project', owner: 'o', number: 1, status: Object.fromEntries(['ready', 'in_progress', 'needs_info', 'spec_review', 'approved', 'needs_human', 'ready_to_merge', 'done', 'rejected'].map((k) => [k, k])) } }).branch, '{type}/{slug}-#{issue}');
    assert.equal(config({ source: { kind: 'files' }, branch: 'w/{issue}' }).branch, 'w/{issue}');
    assert.equal(config({ branch: '{type}-{issue}' }).branch, '{type}-{issue}');
  });
});

describe('issue refs', () => {
  it('issueRef is W-n for files and #n otherwise', () => {
    assert.equal(issueRef({ kind: 'files' }, 12), 'W-12');
    assert.equal(issueRef({ kind: 'github-project' }, 12), '#12');
    assert.equal(issueRef({ kind: 'fixture' }, 12), '#12');
  });
  it('parseIssueRef reads 12, #12, W-12 and w-12, and nothing else', () => {
    for (const raw of ['12', '#12', 'W-12', 'w-12']) assert.equal(parseIssueRef(raw), 12);
    for (const raw of ['', '0', 'x', '#', 'W-', '1.5', '-3', 'W12', 'W-1-2', '12abc']) assert.equal(parseIssueRef(raw), null, raw);
  });
});

describe('doctor files source', () => {
  const withDir = (fn: (root: string, issues: string) => void | Promise<void>) => async () => {
    const root = mkdtempSync(join(tmpdir(), 'werk-doctor-files-'));
    const issues = join(root, '.werk', 'issues');
    mkdirSync(issues, { recursive: true });
    try {
      await fn(root, issues);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const issue = (status: string, extra = '') => `---\nstatus: ${status}\n${extra}---\n# T\n`;

  it('a missing directory is green', () => {
    const root = mkdtempSync(join(tmpdir(), 'werk-doctor-files-'));
    try {
      assert.deepEqual(issuesCheck(root), { name: 'issues', ok: true, detail: 'no issues yet' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('passes a valid directory, with logs and temp files', withDir((root, issues) => {
    writeFileSync(join(issues, '1-a.md'), issue('ready'));
    writeFileSync(join(issues, '2-b.md'), issue('done', 'closed_as: completed\n'));
    writeFileSync(join(issues, '2.log.md'), 'x');
    writeFileSync(join(issues, '.tmp-1-x'), 'x');
    assert.deepEqual(issuesCheck(root), { name: 'issues', ok: true, detail: '2 issues in .werk/issues/' });
  }));
  it('fails an invalid status, a bad closed_as and missing frontmatter, naming each file', withDir((root, issues) => {
    writeFileSync(join(issues, '1-a.md'), issue('nope'));
    writeFileSync(join(issues, '2-b.md'), issue('done', 'closed_as: maybe\n'));
    writeFileSync(join(issues, '3-c.md'), '# no frontmatter\n');
    const c = issuesCheck(root);
    assert.equal(c.ok, false);
    for (const f of ['1-a.md', '2-b.md', '3-c.md']) assert.match(c.detail, new RegExp(f.replace('.', '\\.')));
  }));
  it('fails a duplicate number and a file without a number', withDir((root, issues) => {
    writeFileSync(join(issues, '1-a.md'), issue('ready'));
    writeFileSync(join(issues, '1-b.md'), issue('ready'));
    writeFileSync(join(issues, 'notes.md'), 'x');
    const c = issuesCheck(root);
    assert.equal(c.ok, false);
    assert.match(c.detail, /1-a\.md and 1-b\.md/);
    assert.match(c.detail, /notes\.md/);
  }));
  it('fails closed_as on an open status', withDir((root, issues) => {
    writeFileSync(join(issues, '1-a.md'), issue('ready', 'closed_as: completed\n'));
    const c = issuesCheck(root);
    assert.equal(c.ok, false);
    assert.match(c.detail, /1-a\.md.*closed_as/);
  }));
  it('warns about a log without an issue file', withDir((root, issues) => {
    writeFileSync(join(issues, '7.log.md'), 'x');
    const c = issuesCheck(root);
    assert.equal(c.ok, true);
    assert.equal(c.warn, true);
    assert.match(c.detail, /7\.log\.md/);
  }));
  it('warns about a ready issue whose number has a finished job, and only then', withDir((root, issues) => {
    const state = (n: number, job: object) => {
      mkdirSync(join(root, '.werk', 'state'), { recursive: true });
      writeFileSync(join(root, '.werk', 'state', `${n}.json`), JSON.stringify({ issue: n, ...job }));
    };
    writeFileSync(join(issues, '3-a.md'), issue('ready'));
    state(3, { stage: 'done', pr: { number: 13, url: 'u' } });
    writeFileSync(join(root, '.werk', 'state', '9.json'), 'not json');
    const c = issuesCheck(root);
    assert.equal(c.ok, true);
    assert.equal(c.warn, true);
    assert.match(c.detail, /3-a\.md: ready, but .*finished job W-3 \(done, PR #13\)/);
    state(3, { stage: 'rejected' });
    assert.match(issuesCheck(root).detail, /W-3 \(rejected\);/);
    state(3, { stage: 'build' });
    assert.deepEqual(issuesCheck(root), { name: 'issues', ok: true, detail: '1 issues in .werk/issues/' });
    state(3, { stage: 'done' });
    writeFileSync(join(issues, '3-a.md'), issue('backlog'));
    assert.deepEqual(issuesCheck(root), { name: 'issues', ok: true, detail: '1 issues in .werk/issues/' });
  }));
  it('the gitignore check wants .werk/issues/ ignored for files only', withDir(async (root) => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), '.werk/state/\n.werk/config.local.toml\n');
    assert.equal((await ignoredCheck(root)).ok, true);
    const files = await ignoredCheck(root, true);
    assert.equal(files.ok, false);
    assert.match(files.detail, /\.werk\/issues\//);
    writeFileSync(join(root, '.gitignore'), '.werk/state/\n.werk/issues/\n.werk/config.local.toml\n');
    assert.equal((await ignoredCheck(root, true)).ok, true);
  }));
});

describe('run config', () => {
  it('has no pal_agent: the key is refused, whatever its value', () => {
    for (const v of ['x --y', 3, '']) assert.throws(() => parseConfig({ ...BASE_CONFIG, run: { pal_agent: v } }), (e) => e instanceof ConfigError && /run\.pal_agent is no longer supported/.test(e.message));
    assert.equal('pal_agent' in parseConfig({ ...BASE_CONFIG }).run, false);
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

describe('spec result files', () => {
  const spec = (extra: object) => parseResult('spec', JSON.stringify({ spec_markdown: '# S', ...extra })).ok;
  it('is optional and a list of non-blank strings', () => {
    assert.equal(spec({}), true);
    assert.equal(spec({ files: [] }), true);
    assert.equal(spec({ files: ['src/a.ts', 'README.md'] }), true);
    for (const bad of ['src/a.ts', { a: 1 }, [1], ['src/a.ts', ''], ['  ']]) assert.equal(spec({ files: bad }), false, JSON.stringify(bad));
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
  describe('with a configured flag', () => {
    const db = { name: 'db', agent: 'fast', flags: [{ name: 'db', when: 'touches the schema or migrations' }] };
    const withDb = config({ reviewers: [...BASE_CONFIG.reviewers, db] });
    it('routes a result with that flag', () => {
      assert.deepEqual(routeReviewers(withDb, { ...intake, flags: ['db'] }, []), ['code', 'db']);
    });
    it('accepts and ignores a flag no reviewer uses', () => {
      const r = parseResult('intake', JSON.stringify({ verdict: 'accept', type: 'fix', slug: 's', risk: 'low', flags: ['perf'] }));
      assert.equal(r.ok, true);
      assert.deepEqual(routeReviewers(withDb, { ...intake, flags: ['perf'] }, []), ['code']);
    });
    it('lists each flag once, in reviewer order, with its meaning', () => {
      const line = intakeFlagsLine(withDb);
      assert.ok(line.indexOf('`ui`') < line.indexOf('`security`') && line.indexOf('`security`') < line.indexOf('`db`'));
      assert.match(line, /`db`: touches the schema or migrations\./);
      assert.match(line, /`ui`: users will see the change\./);
      assert.match(line, /`security`: it touches auth, secrets or untrusted input\./);
      assert.equal(line.match(/`ui`/g)!.length, 1);
    });
    it('says flags are always empty when no reviewer has one', () => {
      assert.equal(intakeFlagsLine(config({ reviewers: [{ name: 'code', agent: 'fast' }] })), '  - `flags`: always empty; no reviewer is routed by flags.');
    });
    it('lets a configured when replace the built-in one, and lists an unexplained flag by name', () => {
      const c = config({ reviewers: [{ name: 'code', agent: 'fast' }, { name: 'ux', agent: 'fast', flags: [{ name: 'ui', when: 'the UI changes' }, 'a11y'] }] });
      const line = intakeFlagsLine(c);
      assert.match(line, /`ui`: the UI changes\./);
      assert.doesNotMatch(line, /users will see/);
      assert.match(intakeFlagsLine(config({ reviewers: [{ name: 'code', agent: 'fast' }, { name: 'x', agent: 'fast', flags: [{ name: 'db', when: 'the schema.' }] }] })), /`db`: the schema\.$/);
      assert.match(line, /\n {4}- `a11y`$/);
    });
  });
  it('adds reviewers by path glob on the diff', () => {
    assert.deepEqual(routeReviewers(cfg, intake, ['src/ui/button.tsx']), ['code', 'ux']);
  });
  describe('triggers', () => {
    const only = (extra: Record<string, unknown>) => config({ reviewers: [...BASE_CONFIG.reviewers.filter((r) => r.name === 'code'), { name: 'x', agent: 'fast', ...extra }] });
    it('always adds the reviewer', () => {
      assert.deepEqual(routeReviewers(only({ always: true }), undefined, []), ['code', 'x']);
    });
    it('risk adds the reviewer on high risk only', () => {
      const c = only({ risk: 'high' });
      assert.deepEqual(routeReviewers(c, { ...intake, risk: 'high' }, []), ['code', 'x']);
      assert.deepEqual(routeReviewers(c, intake, []), ['code']);
      assert.deepEqual(routeReviewers(c, undefined, []), ['code']);
    });
    it('labels add the reviewer, ignoring case', () => {
      const c = only({ labels: ['needs-a11y'] });
      assert.deepEqual(routeReviewers(c, intake, [], { labels: ['needs-a11y'] }), ['code', 'x']);
      assert.deepEqual(routeReviewers(c, intake, [], { labels: ['Needs-A11y'] }), ['code', 'x']);
      assert.deepEqual(routeReviewers(c, intake, [], { labels: ['bug'] }), ['code']);
      assert.deepEqual(routeReviewers(c, intake, []), ['code']);
    });
    it('min_diff_lines adds the reviewer at the threshold and above', () => {
      const c = only({ min_diff_lines: 100 });
      assert.deepEqual(routeReviewers(c, intake, [], { lines: 100 }), ['code', 'x']);
      assert.deepEqual(routeReviewers(c, intake, [], { lines: 150 }), ['code', 'x']);
      assert.deepEqual(routeReviewers(c, intake, [], { lines: 99 }), ['code']);
    });
    it('any one matching trigger is enough, and config order holds', () => {
      const c = config({ reviewers: [...BASE_CONFIG.reviewers.filter((r) => r.name === 'code'), { name: 'a', agent: 'fast', risk: 'high', labels: ['perf'], min_diff_lines: 500, paths: ['x/**'] }, { name: 'b', agent: 'fast', always: true }] });
      assert.deepEqual(routeReviewers(c, intake, [], { labels: ['perf'], lines: 1 }), ['code', 'a', 'b']);
    });
    it('parseConfig takes the four keys and rejects bad values', () => {
      const ok = only({ always: true, risk: 'high', labels: ['a'], min_diff_lines: 5 });
      assert.equal(ok.reviewers[1]?.min_diff_lines, 5);
      for (const bad of [{ risk: 'low' }, { min_diff_lines: 0 }, { min_diff_lines: -1 }, { min_diff_lines: 1.5 }, { always: 'yes' }, { labels: 'bug' }]) {
        assert.throws(() => only(bad), /reviewers/, JSON.stringify(bad));
      }
    });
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
    assert.deepEqual(agentSpec('fast', { model: 'x y', sandbox: 'box' }, {}, null), { profile: 'fast', model: 'x y', sandbox: 'box' });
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
    assert.deepEqual(config().run, { stall_minutes: 15, loop_repeats: 5, poll: 120_000, max_backoff: 1_800_000, notify_batch: 60_000 });
    assert.equal(config({ run: { model_command: 'a {model}' } }).run.model_command, 'a {model}');
    assert.throws(() => config({ run: { model_resume: 'a {session}' } }), (e) => e instanceof ConfigError && /"model_resume" needs "model_command"/.test(e.message));
    assert.throws(() => config({ run: { model_command: 'a', other: 'x' } }), ConfigError);
    assert.throws(() => config({ run: { model_command: '' } }), ConfigError);
  });
  it('has poll and max_backoff as durations (defaults 2m and 30m)', () => {
    assert.equal(config({ run: { poll: '30s' } }).run.poll, 30_000);
    assert.equal(config({ run: { max_backoff: '1h' } }).run.max_backoff, 3_600_000);
    assert.throws(() => config({ run: { poll: 30 } }), ConfigError);
    assert.throws(() => config({ run: { max_backoff: 'soon' } }), ConfigError);
  });
  it('has stall_minutes (positive, fractions allowed, default 15) and loop_repeats (an integer, 2 or more, default 5)', () => {
    assert.equal(config().run.stall_minutes, 15);
    assert.equal(config().run.loop_repeats, 5);
    assert.equal(config({ run: { stall_minutes: 0.5 } }).run.stall_minutes, 0.5);
    assert.equal(config({ run: { loop_repeats: 2 } }).run.loop_repeats, 2);
    for (const bad of [0, -1, '15']) assert.throws(() => config({ run: { stall_minutes: bad } }), (e) => e instanceof ConfigError && /run\.stall_minutes/.test(e.message), `stall_minutes ${bad}`);
    for (const bad of [1, 0, -2, 2.5]) assert.throws(() => config({ run: { loop_repeats: bad } }), (e) => e instanceof ConfigError && /run\.loop_repeats/.test(e.message), `loop_repeats ${bad}`);
  });
  it('refuses the removed pal keys with their own messages', () => {
    assert.throws(() => config({ run: { pal_agent: 'claude' } }), (e) => e instanceof ConfigError && e.message.includes('run.pal_agent is no longer supported: werk runs without pal; remove it'));
    assert.throws(() => config({ runner: 'pal' }), (e) => e instanceof ConfigError && e.message.includes('runner "pal" is no longer supported: werk runs without pal; use "auto" or "plain", or drop the key'));
    assert.throws(() => config({ runner: 'screen' }), (e) => e instanceof ConfigError && /runner: expected "auto" or "plain"/.test(e.message));
  });
  it('takes runner auto and plain, auto by default; both pick worktrees alike', () => {
    assert.equal(config().runner, 'auto');
    assert.equal(config({ runner: 'auto' }).runner, 'auto');
    assert.equal(config({ runner: 'plain' }).runner, 'plain');
    const bin = mkdtempSync(join(tmpdir(), 'werk-bin-'));
    try {
      writeFileSync(join(bin, 'wt'), '#!/bin/sh\n');
      chmodSync(join(bin, 'wt'), 0o755);
      assert.deepEqual(resolveRunner(config({ runner: 'auto' }), bin), { name: 'plain', worktrees: 'wt', why: 'auto → plain, wt on PATH' });
      assert.deepEqual(resolveRunner(config({ runner: 'plain' }), bin), { name: 'plain', worktrees: 'wt', why: 'plain, wt on PATH' });
      assert.deepEqual(resolveRunner(config({ runner: 'auto' }), '/nonexistent'), { name: 'plain', worktrees: 'git', why: 'auto → plain, wt not on PATH, git worktree' });
      assert.equal(resolveRunner(config({ runner: 'plain' }), '/nonexistent').why, 'plain, wt not on PATH, git worktree');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
  it('fills {session} and {brief} in model_command and in model_resume', () => {
    const run = { model_command: 'a --session-id {session} --m {model} {brief}', model_resume: 'a --resume {session} --m {model} {brief}' };
    const briefs = { fresh: { session: 'new-id', brief: 'Read it.' }, continued: "Read it again. It's changed." };
    assert.deepEqual(modelCommand(run, 'x', {}, null, briefs), { command: "a --session-id new-id --m x 'Read it.'" });
    assert.deepEqual(modelCommand(run, 'x', {}, 'old-id', briefs), { command: "a --session-id new-id --m x 'Read it.'", resume: "a --resume old-id --m x 'Read it again. It'\\''s changed.'" });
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
      assert.deepEqual(await check(''), { name: 'run model_command', ok: true, warn: true, detail: 'not set: werk run, and /werk (which starts werk run --watch), cannot run the model profiles (m); only /werk loop can' });
      // Two warnings, never failures: no stream, and no session to continue.
      const warns = async (extra: string) => {
        writeFileSync(join(dir, '.werk', 'config.toml'), base + extra);
        return (await doctor(dir)).filter((c) => c.name === 'run model_command stream' || c.name === 'run model_command session');
      };
      const both = await warns('[run]\nmodel_command = "sh -c true"\n');
      assert.deepEqual(both.map((c) => [c.name, c.ok, c.warn]), [['run model_command stream', true, true], ['run model_command session', true, true]]);
      assert.equal(both[0]!.detail, 'no live log, stall or loop detection under werk run; use --output-format stream-json --verbose');
      assert.equal(both[1]!.detail, "werk cannot continue an agent's session; returns start fresh");
      assert.deepEqual((await warns('[run]\nmodel_command = "sh -c true --output-format stream-json {session}"\n')).map((c) => c.name), []);
      assert.deepEqual((await warns('[run]\nmodel_command = "sh -c true stream-json"\n')).map((c) => c.name), ['run model_command session']);
      assert.deepEqual((await warns('[run]\nmodel_command = "sh -c true {session}"\n')).map((c) => c.name), ['run model_command stream']);
      assert.deepEqual(await warns(''), [], 'nothing without model_command');
      // notify: checked on its own, with or without model_command.
      const notify = async (extra: string) => {
        writeFileSync(join(dir, '.werk', 'config.toml'), base + extra);
        return (await doctor(dir)).find((c) => c.name === 'run notify');
      };
      assert.deepEqual(await notify('[run]\nnotify = "no-such-notifier-xyz --to me"\n'), { name: 'run notify', ok: false, detail: 'not on PATH: no-such-notifier-xyz' });
      assert.equal((await notify('[run]\nnotify = "sh -c true"\nmodel_command = "sh -c true"\n'))?.ok, true);
      assert.equal(await notify(''), undefined);
      // launch: its program is on PATH, and it carries the watcher command in.
      const launch = async (extra: string) => {
        writeFileSync(join(dir, '.werk', 'config.toml'), base + extra);
        return (await doctor(dir)).find((c) => c.name === 'run launch');
      };
      assert.deepEqual(await launch('[run]\nlaunch = "no-such-launcher-xyz {command}"\n'), { name: 'run launch', ok: false, detail: 'not on PATH: no-such-launcher-xyz' });
      const neither = await launch('[run]\nlaunch = "sh -c true"\n');
      assert.equal(neither?.ok, false);
      assert.match(neither!.detail, /\{command\}.*\$WERK_COMMAND/);
      assert.equal((await launch('[run]\nlaunch = "sh -c {command}"\n'))?.ok, true);
      assert.equal((await launch('[run]\nlaunch = \'sh -c "$WERK_COMMAND"\'\n'))?.ok, true);
      assert.equal((await launch('[run]\nlaunch = "sh -c {command}"\nmodel_command = "sh -c true"\n'))?.ok, true);
      assert.equal(await launch(''), undefined);
      assert.equal(await launch('[run]\nmodel_command = "sh -c true"\n'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('doctor without pal', () => {
  it('has no pal rows, and its runner row passes with a PATH that has neither pal nor wt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-doctor-'));
    const bin = mkdtempSync(join(tmpdir(), 'werk-doctor-bin-'));
    const savedPath = process.env.PATH;
    try {
      const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      symlinkSync(git, join(bin, 'git'));
      mkdirSync(join(dir, '.werk'));
      writeFileSync(join(dir, '.werk', 'config.toml'), 'concurrency = 1\nrunner = "plain"\n[agents.m]\nmodel = "m"\n[source]\nkind = "github-project"\nowner = "o"\nnumber = 1\n[source.status]\nready = "R"\nin_progress = "I"\nneeds_info = "N"\nspec_review = "S"\napproved = "A"\nneeds_human = "H"\nready_to_merge = "M"\ndone = "D"\nrejected = "X"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n');
      process.env.PATH = bin;
      const checks = await doctor(dir);
      assert.deepEqual(checks.filter((c) => /pal/i.test(c.name)), []);
      const runner = checks.find((c) => c.name === 'runner');
      assert.equal(runner?.ok, true);
      assert.equal(runner?.detail, 'plain, wt not on PATH, git worktree');
    } finally {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
  it('fails the config row on runner = "pal" and on run.pal_agent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-doctor-'));
    try {
      mkdirSync(join(dir, '.werk'));
      const base = 'concurrency = 1\n[agents.m]\nmodel = "m"\n[source]\nkind = "fixture"\ndir = "f"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n';
      writeFileSync(join(dir, '.werk', 'config.toml'), `runner = "pal"\n${base}`);
      const row = (await doctor(dir)).find((c) => c.name === 'config');
      assert.equal(row?.ok, false);
      assert.match(row!.detail, /runner "pal" is no longer supported/);
      writeFileSync(join(dir, '.werk', 'config.toml'), `${base}[run]\npal_agent = "claude"\n`);
      assert.match((await doctor(dir)).find((c) => c.name === 'config')!.detail, /run\.pal_agent is no longer supported/);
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
    assert.equal(await store.withLock({ issue: 5 }, async () => 'ran'), 'ran');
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

describe('doctor with check reviewers', () => {
  const run = async (checks: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-doctor-'));
    try {
      mkdirSync(join(dir, '.werk'));
      const base = 'concurrency = 1\n[agents.m]\nmodel = "m"\n[source]\nkind = "fixture"\ndir = "f"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n';
      const lanes = checks.map((c, i) => `[[reviewers]]\nname = "chk${i}"\ncheck = ${JSON.stringify(c)}\n`).join('');
      writeFileSync(join(dir, '.werk', 'config.toml'), base + lanes);
      return await doctor(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it('is ok without check reviewers', async () => {
    const c = (await run([])).find((x) => x.name === 'reviewer checks')!;
    assert.deepEqual([c.ok, c.detail], [true, 'no check reviewers']);
  });
  it('lists good checks, and needs no prompt template for them', async () => {
    const checks = await run(['sh -c true {pr_url} {pr_number} {worktree} {branch} {base} {issue}']);
    assert.equal(checks.find((x) => x.name === 'reviewer checks')?.ok, true);
    assert.equal(checks.find((x) => x.name === 'prompts')?.ok, true);
  });
  it('names a missing executable and an unknown placeholder', async () => {
    const c = (await run(['no-such-prog-xyz {pr_url}', 'sh -c {nope}'])).find((x) => x.name === 'reviewer checks')!;
    assert.equal(c.ok, false);
    assert.match(c.detail, /reviewer chk0: no-such-prog-xyz is not on PATH/);
    assert.match(c.detail, /reviewer chk1: unknown placeholder \{nope\}/);
  });
});

describe('doctor with verify.repro', () => {
  const run = async (repro?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-doctor-'));
    try {
      mkdirSync(join(dir, '.werk'));
      const base = 'concurrency = 1\n[agents.m]\nmodel = "m"\n[source]\nkind = "fixture"\ndir = "f"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n';
      writeFileSync(join(dir, '.werk', 'config.toml'), base + (repro === undefined ? '' : `[verify]\nrepro = ${JSON.stringify(repro)}\n`));
      return (await doctor(dir)).find((x) => x.name === 'verify repro');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it('has no check while repro is unset', async () => {
    assert.equal(await run(), undefined);
  });
  it('accepts a command on PATH with {files}', async () => {
    assert.equal((await run('sh -c true {files}'))?.ok, true);
  });
  it('names a program that is not on PATH and an unknown placeholder', async () => {
    const c = (await run('no-such-prog-xyz {nope} {files}'))!;
    assert.equal(c.ok, false);
    assert.match(c.detail, /no-such-prog-xyz is not on PATH/);
    assert.match(c.detail, /unknown placeholder \{nope\}/);
    assert.doesNotMatch(c.detail, /placeholder[^;]*\{files\},/);
  });
});

describe('mutationCheck', () => {
  const check = (mutation?: string) => mutationCheck(config(mutation === undefined ? {} : { verify: { mutation } }), process.cwd());
  it('returns nothing while verify.mutation is unset', () => {
    assert.deepEqual(check(), []);
  });
  it('accepts a command on PATH that uses {out}', () => {
    const [c] = check('sh -c true {files} {ranges} {out}');
    assert.equal(c!.name, 'verify mutation');
    assert.equal(c!.ok, true);
  });
  it('flags an unknown placeholder, a missing {out} and a program not on PATH', () => {
    const [c] = check('no-such-prog-xyz {nope} {files}');
    assert.equal(c!.ok, false);
    assert.match(c!.detail, /no-such-prog-xyz is not on PATH/);
    assert.match(c!.detail, /unknown placeholder \{nope\} \(use \{files\}, \{ranges\}, \{out\}\)/);
    assert.match(c!.detail, /does not use \{out\}: werk reads the result from it/);
    assert.doesNotMatch(c!.detail, /placeholder \{files\}/);
  });
});

describe('doctor flag check', () => {
  const withFlags = (...reviewers: { name: string; flags: unknown[] }[]) => config({ reviewers: [{ name: 'code', agent: 'fast' }, ...reviewers.map((r) => ({ ...r, agent: 'fast' }))] });
  it('warns about a flag without a meaning, naming flag and reviewer', () => {
    const c = flagCheck(withFlags({ name: 'ux', flags: ['a11y'] }));
    assert.equal(c.ok, true);
    assert.equal(c.warn, true);
    assert.match(c.detail, /"a11y".*ux/);
  });
  it('does not warn for built-in flags, or a flag another reviewer explains', () => {
    assert.equal(flagCheck(withFlags({ name: 'a', flags: ['ui', 'security'] })).warn, undefined);
    assert.equal(flagCheck(withFlags({ name: 'a', flags: ['a11y'] }, { name: 'b', flags: [{ name: 'a11y', when: 'x' }] })).warn, undefined);
  });
  it('is ok when no reviewer uses flags', () => {
    assert.deepEqual(flagCheck(withFlags()), { name: 'flags', ok: true, detail: 'no reviewer uses flags' });
  });
});

describe('fixture changed lines', () => {
  it('reads changed/<issue>.lines and returns 0 when it is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-lines-'));
    try {
      mkdirSync(join(dir, 'changed'));
      writeFileSync(join(dir, 'changed', '4.lines'), '120\n');
      const local = new FixtureGit(dir);
      assert.equal(await local.changedLines('/w/feat-#4'), 120);
      assert.equal(await local.changedLines('/w/feat-#5'), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dependsOn', () => {
  const deps = (body: string, self = 1) => dependsOn(body, self);

  it('reads one or several numbers after the phrase, in any case', () => {
    assert.deepEqual(deps('Depends on #2'), [2]);
    assert.deepEqual(deps('depends on #2 and #4'), [2, 4]);
    assert.deepEqual(deps('Depends on #2, #4'), [2, 4]);
    assert.deepEqual(deps('DEPENDS ON #2 & #4'), [2, 4]);
    assert.deepEqual(deps('Depends on #2 #4'), [2, 4]);
    assert.deepEqual(deps('Depends on #4\n\nDepends on #2'), [2, 4]);
  });

  it('ignores other phrasings and other repos', () => {
    assert.deepEqual(deps('See #5. Fixes #6.'), []);
    assert.deepEqual(deps('Depends on owner/repo#3'), []);
    assert.deepEqual(deps('Depends on issue 3'), []);
    assert.deepEqual(deps('Depends on #2/x'), []);
  });

  it('reads W-n like #n, in any case, and mixes both forms', () => {
    assert.deepEqual(deps('Depends on W-3 and W-5'), [3, 5]);
    assert.deepEqual(deps('depends on w-3, #4'), [3, 4]);
    assert.deepEqual(deps('Depends on #4 and W-3 and W-3'), [3, 4]);
    assert.deepEqual(deps('Depends on W-2/x'), []);
    assert.deepEqual(deps('See W-5.'), []);
  });

  it('drops the issue itself and duplicates, and sorts', () => {
    assert.deepEqual(deps('Depends on #1 and #9 and #3\nDepends on #3', 1), [3, 9]);
  });
});

describe('sinceMs', () => {
  const now = Date.UTC(2026, 11, 12, 22, 0);
  it('takes a duration back from now', () => {
    assert.equal(sinceMs('1h', now), now - 3600e3);
    assert.equal(sinceMs('0s', now), now);
  });
  it('honours Z and an offset, with optional seconds and fractions', () => {
    assert.equal(sinceMs('2026-12-12T09:30:00Z', now), Date.UTC(2026, 11, 12, 9, 30));
    assert.equal(sinceMs('2026-12-12T09:30:00.123Z', now), Date.UTC(2026, 11, 12, 9, 30, 0, 123));
    assert.equal(sinceMs('2026-12-12T10:30:00+01:00', now), Date.UTC(2026, 11, 12, 9, 30));
    assert.equal(sinceMs('2026-12-12T21:04Z', now), Date.UTC(2026, 11, 12, 21, 4));
  });
  it('reads a date or a date-time without an offset as local time', () => {
    assert.equal(sinceMs('2026-12-12', now), new Date(2026, 11, 12).getTime());
    assert.equal(sinceMs('2026-12-12T21:04', now), new Date(2026, 11, 12, 21, 4).getTime());
    assert.equal(sinceMs('2026-12-12T09:30:00', now), new Date(2026, 11, 12, 9, 30).getTime());
    assert.equal(sinceMs('2026-12-12T09:30:00.123', now), new Date(2026, 11, 12, 9, 30, 0, 123).getTime());
    assert.equal(sinceMs('2026-12-12 22:15:13', now), new Date(2026, 11, 12, 22, 15, 13).getTime());
    assert.equal(sinceMs('2026-12-12 21:04', now), new Date(2026, 11, 12, 21, 4).getTime());
  });
  it('rejects anything else', () => {
    for (const s of ['yesterday', '12:00', '1', 'Dec 12', '2026-12-12T21', '2026-13-01', '2026-12-12  21:04', ' 2026-12-12', '2026-12-12t21:04', '2026-13-40T00:00:00Z', '2026-12-12T25:00:00Z', '']) {
      assert.equal(sinceMs(s, now), null, s);
    }
  });
});

describe('conventions', () => {
  it('defaults to [] and takes a relative path', () => {
    assert.deepEqual(config().conventions, []);
    assert.deepEqual(config({ conventions: ['CLAUDE.md'] }).conventions, ['CLAUDE.md']);
  });
  it('rejects an absolute path and a .. segment, under conventions', () => {
    for (const bad of ['/etc/x', '../x', 'a/../x']) {
      assert.throws(() => config({ conventions: [bad] }), (e) => e instanceof ConfigError && /conventions/.test(e.message));
    }
  });
  describe('doctor check', () => {
    const tmp = () => mkdtempSync(join(tmpdir(), 'werk-conv-'));
    it('is ok with no files configured', () => {
      assert.deepEqual(conventionsCheck(config(), tmp()), { name: 'conventions', ok: true, detail: 'no conventions files' });
    });
    it('is ok when every file exists', () => {
      const r = tmp();
      writeFileSync(join(r, 'CLAUDE.md'), 'x');
      const c = conventionsCheck(config({ conventions: ['CLAUDE.md'] }), r);
      assert.equal(c.ok, true);
      assert.equal(c.warn, undefined);
      assert.equal(c.detail, 'CLAUDE.md');
      rmSync(r, { recursive: true, force: true });
    });
    it('warns, naming a missing file', () => {
      const r = tmp();
      writeFileSync(join(r, 'CLAUDE.md'), 'x');
      const c = conventionsCheck(config({ conventions: ['CLAUDE.md', 'docs/STYLE.md'] }), r);
      assert.equal(c.ok, true);
      assert.equal(c.warn, true);
      assert.match(c.detail, /docs\/STYLE\.md/);
      assert.doesNotMatch(c.detail, /CLAUDE/);
      rmSync(r, { recursive: true, force: true });
    });
  });
});

describe('sandboxes', () => {
  const withSandbox = (sb: Record<string, unknown> = {}, profile: Record<string, unknown> = { command: 'x', sandbox: 'agent' }) => ({
    sandboxes: { agent: sb },
    agents: { ...BASE_CONFIG.agents, cli: profile },
  });
  const refused = (over: Record<string, unknown>, re: RegExp) => assert.throws(() => config(over), (e) => e instanceof ConfigError && re.test(e.message));

  it('parses with defaults', () => {
    const c = config(withSandbox({ env: ['NPM_TOKEN'], mounts: [{ path: '/opt/cache' }] }));
    const sb = c.sandboxes.agent!;
    assert.equal(sb.runtime, 'apple');
    assert.equal(sb.containerfile, '.werk/Containerfile');
    assert.equal(sb.mounts[0]!.readonly, true);
    for (const k of ['image', 'setup', 'cpus', 'memory'] as const) assert.equal(sb[k], undefined);
    assert.equal(c.agents.cli!.sandbox, 'agent');
    assert.deepEqual(config(withSandbox()).sandboxes.agent!.env, []);
    assert.deepEqual(config().sandboxes, {});
  });
  describe('the build sandbox', () => {
    const agents = (build: Record<string, unknown>, review: Record<string, unknown> = { model: 'm-fast' }) => ({
      agents: { ...BASE_CONFIG.agents, builder: build, fast: review },
      stages: { ...BASE_CONFIG.stages, build: { agent: 'builder' } },
      sandboxes: { box: {} },
    });
    it('names the sandbox of the build profile whatever the runner: the job is sandboxed', () => {
      assert.equal(buildSandbox(config(agents({ command: 'x', sandbox: 'box' }))), 'box');
      assert.equal(buildSandbox(config(agents({ model: 'm', sandbox: 'box' }))), 'box');
      assert.equal(buildSandbox(config(agents({ command: 'x' }))), undefined);
      assert.equal(buildSandbox(config(agents({ command: 'x' }, { model: 'm', sandbox: 'box' }))), undefined, 'a reviewer profile alone does not count');
    });
    it('runs the builder in werk\'s container when its profile has a sandbox', () => {
      assert.equal(builderInContainer(config(agents({ model: 'm', sandbox: 'box' }))), true);
      assert.equal(builderInContainer(config(agents({ command: 'x', sandbox: 'box' }))), true);
      assert.equal(builderInContainer(config(agents({ model: 'm' }))), false);
    });
    it('needs the token in the container when a builder or a sandboxed reviewer runs in it', () => {
      assert.equal(agentInJobContainer(config(agents({ model: 'm', sandbox: 'box' }))), true);
      assert.equal(agentInJobContainer(config(agents({ model: 'm' }, { model: 'm', sandbox: 'box' }))), true, 'the code reviewer is sandboxed');
      assert.equal(agentInJobContainer(config(agents({ command: 'x' }))), false);
    });
  });
  it('refuses bad combinations and values', () => {
    assert.equal(config({ agents: { ...BASE_CONFIG.agents, fast: { model: 'm', sandbox: 'agent' } }, sandboxes: { agent: {} } }).agents.fast!.sandbox, 'agent');
    refused({ agents: { ...BASE_CONFIG.agents, fast: { model: 'm', sandbox: 'nope' } }, sandboxes: { agent: {} } }, /agents\.fast\.sandbox: no sandbox named "nope"/);
    refused(withSandbox({}, { command: 'x', sandbox: 'nope' }), /agents\.cli\.sandbox: no sandbox named "nope"/);
    refused(withSandbox({ runtime: 'docker' }), /sandboxes\.agent\.runtime/);
    refused(withSandbox({ bogus: 1 }), /sandboxes\.agent/);
    refused(withSandbox({ mounts: [{ path: '/a', bogus: 1 }] }), /sandboxes\.agent\.mounts/);
    refused(withSandbox({ image: '-v' }), /sandboxes\.agent\.image/);
    refused(withSandbox({ image: '--help' }), /sandboxes\.agent\.image/);
    refused(withSandbox({ cpus: 0 }), /sandboxes\.agent\.cpus/);
    refused(withSandbox({ cpus: 1.5 }), /sandboxes\.agent\.cpus/);
    refused(withSandbox({ memory: 'lots' }), /memory like "4G" or "2048M"/);
    refused(withSandbox({ env: ['A-B'] }), /sandboxes\.agent\.env/);
    refused(withSandbox({ env: ['A', 'A'] }), /duplicate env name "A"/);
    refused(withSandbox({ mounts: [{ path: 'rel' }] }), /sandboxes\.agent\.mounts\.0\.path/);
    refused(withSandbox({ mounts: [{ path: '/a' }, { path: '/a' }] }), /duplicate mount path "\/a"/);
    refused(withSandbox({ containerfile: '../x' }), /containerfile: a path inside the repo/);
    refused(withSandbox({ containerfile: '/abs' }), /containerfile: a path inside the repo/);
    refused({ sandboxes: { Bad_Name: {} } }, /sandbox name must be lowercase letters, digits and dashes/);
  });
  it('treats an empty sandbox as unset, and a local "" switches it off', () => {
    assert.equal(config(withSandbox({}, { command: 'x', sandbox: '' })).agents.cli!.sandbox, undefined);
    assert.equal(config({ agents: { ...BASE_CONFIG.agents, fast: { model: 'm', sandbox: '' } } }).agents.fast!.sandbox, undefined);
    const merged = deepMerge({ ...structuredClone(BASE_CONFIG), ...withSandbox() }, { agents: { cli: { sandbox: '' } } });
    assert.equal(parseConfig(merged).agents.cli!.sandbox, undefined);
  });
  it('names the default image after the project root', () => {
    const sb = config(withSandbox()).sandboxes.agent!;
    assert.equal(sandboxImage('agent', sb, '/x/My Repo'), 'werk-my-repo');
    assert.equal(sandboxImage('agent', { ...sb, image: 'mine' }, '/x/My Repo'), 'mine');
    for (const image of ['werk-myrepo', 'docker.io/library/node:22', 'localhost:5000/img', 'img@sha256:abc123']) {
      assert.equal(sandboxImage('agent', config(withSandbox({ image })).sandboxes.agent!, '/x/r'), image);
    }
  });

  describe('doctor', () => {
    const tool = (dir: string, name: string, body: string) => {
      mkdirSync(join(dir, 'bin'), { recursive: true });
      writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, 'bin', name), 0o755);
    };
    const setup = () => {
      const dir = mkdtempSync(join(tmpdir(), 'werk-sandbox-'));
      const git = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
      git('init', '-q');
      writeFileSync(join(dir, 'a'), '1');
      writeFileSync(join(dir, 'b'), '2');
      git('add', '.');
      git('commit', '-q', '-m', 'x');
      mkdirSync(join(dir, '.werk'));
      writeFileSync(join(dir, '.werk', 'Containerfile'), 'FROM werk-base\n');
      // `container` fails for a subcommand named in the FAIL file
      tool(dir, 'lsof', `echo "$*" >> "${dir}/LSOF_CALLS"; exit 1`);
      tool(dir, 'container', `case "$(cat "${dir}/FAIL" 2>/dev/null)" in "$1 $2"*) echo "$*" >> "${dir}/CALLS"; exit 1;; esac; echo "$*" >> "${dir}/CALLS"; exit 0`);
      const env = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH: `${join(dir, 'bin')}:${process.env.PATH}`, CLAUDE_CODE_OAUTH_TOKEN: 'sekrit-token', XDG_CONFIG_HOME: join(dir, 'config'), ...over });
      return { dir, env };
    };
    const find = (cs: { name: string }[], name: string) => cs.find((c) => c.name === name) as { name: string; ok: boolean; warn?: boolean; detail: string };
    const withDir = async (fn: (t: ReturnType<typeof setup>) => Promise<void>) => {
      const t = setup();
      try {
        await fn(t);
      } finally {
        rmSync(t.dir, { recursive: true, force: true });
      }
    };

    const LSOF = 'pf\\nf1\\ncnode\\nn*:5173\\np502\\ncpostgres\\nn*:5432\\nn[::]:5432\\np503\\ncredis-server\\nn127.0.0.1:6379';
    const hostRows = (cs: { name: string }[]) => cs.filter((c) => c.name.startsWith('host port')) as { name: string; ok: boolean; warn?: boolean; detail: string }[];

    it('warns about each host process listening on all interfaces', async () => {
      await withDir(async ({ dir, env }) => {
        tool(dir, 'lsof', `printf '${LSOF.replace('pf', 'p501\\nf')}\\n'`);
        const checks = await sandboxChecks(config(withSandbox()), dir, env());
        assert.equal(checks.at(-1)!.name, 'host port');
        const rows = hostRows(checks);
        assert.equal(rows.length, 2);
        assert.ok(rows.every((r) => r.name === 'host port' && r.ok && r.warn && r.detail.includes('127.0.0.1')));
        assert.equal(rows[0]!.detail, 'node (pid 501) listens on all interfaces on port 5173; a sandbox can reach it, bind it to 127.0.0.1');
        assert.equal(rows[1]!.detail, 'postgres (pid 502) listens on all interfaces on port 5432; a sandbox can reach it, bind it to 127.0.0.1');
        assert.ok(!rows.some((r) => /redis|6379/.test(r.detail)));
      });
    });
    it('adds no host port row when nothing listens on all interfaces', async () => {
      await withDir(async ({ dir, env }) => {
        tool(dir, 'lsof', `printf 'p503\\ncredis-server\\nn127.0.0.1:6379\\n'`);
        assert.deepEqual(hostRows(await sandboxChecks(config(withSandbox()), dir, env())), []);
        tool(dir, 'lsof', 'exit 1');
        assert.deepEqual(hostRows(await sandboxChecks(config(withSandbox()), dir, env())), []);
      });
    });
    it('warns once that the host ports could not be listed', async () => {
      await withDir(async ({ dir, env }) => {
        for (const code of [1, 2]) {
          tool(dir, 'lsof', `echo 'lsof: boom' >&2; echo second >&2; exit ${code}`);
          const rows = hostRows(await sandboxChecks(config(withSandbox()), dir, env()));
          assert.equal(rows.length, 1);
          assert.equal(rows[0]!.name, 'host ports');
          assert.ok(rows[0]!.ok && rows[0]!.warn);
          assert.match(rows[0]!.detail, /could not list host services/);
          assert.ok(rows[0]!.detail.endsWith(': lsof: boom'), rows[0]!.detail);
        }
        tool(dir, 'lsof', 'exit 3');
        assert.match(hostRows(await sandboxChecks(config(withSandbox()), dir, env()))[0]!.detail, /: exit 3$/);
        rmSync(join(dir, 'bin', 'lsof'));
        const only = join(dir, 'only');
        mkdirSync(only);
        symlinkSync(join(dir, 'bin', 'container'), join(only, 'container'));
        const rows = hostRows(await sandboxChecks(config(withSandbox()), dir, { ...env(), PATH: only }));
        assert.equal(rows.length, 1);
        assert.match(rows[0]!.detail, /not on PATH/);
      });
    });
    it('parses the host interfaces lsof reports', () => {
      const out = ['p10', 'cnode', 'f3', 'n*:80', 'n0.0.0.0:80', 'n[::]:80', 'n127.0.0.1:81', 'n[::1]:82', 'n192.168.1.5:83', 'p11', 'cself', 'n*:90', 'p12', 'cpg', 'n*:443', 'n*:5432', 'p13', 'cv6bare', 'n::5432', 'junk', ''].join('\n');
      assert.deepEqual(parseListeners(out, 11), [
        { command: 'node', pid: 10, ports: [80] },
        { command: 'pg', pid: 12, ports: [443, 5432] },
      ]);
    });

    it('returns nothing when no profile uses a sandbox', async () => {
      await withDir(async ({ dir, env }) => {
        assert.deepEqual(await sandboxChecks(config({ sandboxes: { agent: {} } }), dir, env()), []);
        assert.ok(!existsSync(join(dir, 'LSOF_CALLS')));
      });
    });
    it('passes when everything is in place', async () => {
      await withDir(async ({ dir, env }) => {
        const checks = await sandboxChecks(config(withSandbox({ mounts: [{ path: dir }] })), dir, env());
        assert.deepEqual(checks.map((c) => c.name), ['container', 'sandbox agent', 'sandbox token', 'sandbox files']);
        assert.ok(checks.every((c) => c.ok && !c.warn), JSON.stringify(checks));
        assert.equal(find(checks, 'sandbox files').detail, '2 tracked files');
        assert.match(find(checks, 'sandbox agent').detail, /^image werk-werk-sandbox-\S+ \(profiles: cli\)$/);
        assert.ok(!checks.some((c) => c.detail.includes('sekrit-token')));
      });
    });
    it('fails a sandbox whose Containerfile is missing, naming the path and /werk-setup', async () => {
      await withDir(async ({ dir, env }) => {
        rmSync(join(dir, '.werk', 'Containerfile'));
        const c = find(await sandboxChecks(config(withSandbox()), dir, env()), 'sandbox agent');
        assert.equal(c.ok, false);
        assert.ok(c.detail.includes(join(dir, '.werk', 'Containerfile')), c.detail);
        assert.match(c.detail, /\/werk-setup writes a starter/);
      });
    });
    it('checks the Containerfile the sandbox names', async () => {
      await withDir(async ({ dir, env }) => {
        const c = find(await sandboxChecks(config(withSandbox({ containerfile: 'ci/Containerfile' })), dir, env()), 'sandbox agent');
        assert.equal(c.ok, false);
        assert.match(c.detail, /ci\/Containerfile is missing/);
      });
    });
    it('fails without the container CLI, and does not run it for the sandbox', async () => {
      await withDir(async ({ dir }) => {
        const checks = await sandboxChecks(config(withSandbox()), dir, { PATH: '/nonexistent', CLAUDE_CODE_OAUTH_TOKEN: 'x' });
        assert.equal(find(checks, 'container').ok, false);
        assert.match(find(checks, 'container').detail, /not on PATH/);
        assert.equal(find(checks, 'sandbox agent').ok, false);
        assert.match(find(checks, 'sandbox agent').detail, /container unavailable/);
      });
    });
    it('fails when the container system is not running', async () => {
      await withDir(async ({ dir, env }) => {
        writeFileSync(join(dir, 'FAIL'), 'system status');
        const checks = await sandboxChecks(config(withSandbox()), dir, env());
        assert.match(find(checks, 'container').detail, /container system start/);
        assert.equal(find(checks, 'sandbox agent').ok, false);
        assert.ok(!(await import('node:fs')).readFileSync(join(dir, 'CALLS'), 'utf8').includes('image inspect'));
      });
    });
    it('fails when the image is missing', async () => {
      await withDir(async ({ dir, env }) => {
        writeFileSync(join(dir, 'FAIL'), 'image inspect');
        const c = find(await sandboxChecks(config(withSandbox()), dir, env()), 'sandbox agent');
        assert.equal(c.ok, false);
        assert.match(c.detail, /image "werk-[^"]+" not found; build it with: werk sandbox build agent/);
      });
    });
    it('fails on a missing mount path', async () => {
      await withDir(async ({ dir, env }) => {
        const c = find(await sandboxChecks(config(withSandbox({ mounts: [{ path: join(dir, 'nope') }] })), dir, env()), 'sandbox agent');
        assert.equal(c.ok, false);
        assert.match(c.detail, /mount .*nope does not exist/);
      });
    });
    it('says the token comes from the environment, and never prints it', async () => {
      await withDir(async ({ dir, env }) => {
        const c = find(await sandboxChecks(config(withSandbox()), dir, env()), 'sandbox token');
        assert.equal(c.ok, true);
        assert.match(c.detail, /from the environment/);
        assert.ok(!c.detail.includes('sekrit-token'));
      });
    });
    it('says the token comes from the werk login file, and never prints it', async () => {
      await withDir(async ({ dir, env }) => {
        const path = join(dir, 'config', 'werk', 'claude-token');
        mkdirSync(join(dir, 'config', 'werk'), { recursive: true });
        writeFileSync(path, 'stored-sekrit\n', { mode: 0o600 });
        const c = find(await sandboxChecks(config(withSandbox()), dir, env({ CLAUDE_CODE_OAUTH_TOKEN: '' })), 'sandbox token');
        assert.equal(c.ok, true);
        assert.equal(c.detail, `from werk login (${path})`);
      });
    });
    it('fails without a token, pointing at werk login', async () => {
      await withDir(async ({ dir, env }) => {
        const c = find(await sandboxChecks(config(withSandbox()), dir, env({ CLAUDE_CODE_OAUTH_TOKEN: '' })), 'sandbox token');
        assert.equal(c.ok, false);
        assert.match(c.detail, /run werk login/);
      });
    });
    it('fails on an unsafe token file without printing the token', async () => {
      await withDir(async ({ dir, env }) => {
        mkdirSync(join(dir, 'config', 'werk'), { recursive: true });
        writeFileSync(join(dir, 'config', 'werk', 'claude-token'), 'stored-sekrit\n', { mode: 0o644 });
        chmodSync(join(dir, 'config', 'werk', 'claude-token'), 0o644);
        const c = find(await sandboxChecks(config(withSandbox()), dir, env({ CLAUDE_CODE_OAUTH_TOKEN: '' })), 'sandbox token');
        assert.equal(c.ok, false);
        assert.match(c.detail, /mode 0600/);
        assert.ok(!c.detail.includes('stored-sekrit'));
      });
    });
    it('warns about an unset or credential env name', async () => {
      await withDir(async ({ dir, env }) => {
        const c = find(await sandboxChecks(config(withSandbox({ env: ['UNSET_X', 'GH_TOKEN'] })), dir, env({ GH_TOKEN: 'ghp_secret' })), 'sandbox agent');
        assert.equal(c.ok, true);
        assert.equal(c.warn, true);
        assert.match(c.detail, /env UNSET_X is not set on the host/);
        assert.match(c.detail, /env GH_TOKEN gives the sandboxed agent GitHub credentials/);
        assert.doesNotMatch(c.detail, /ghp_secret/);
      });
    });
    describe('orphaned containers', () => {
      const listing = (dir: string, names: string[], jobs: Record<number, string> = {}) => {
        const prefix = `werk-${repoSlug(dir)}`;
        tool(dir, 'container', `[ "$1" = list ] && { cat "${dir}/LIST"; exit 0; }; exit 0`);
        writeFileSync(join(dir, 'LIST'), JSON.stringify(names.map((n) => ({ status: 'running', configuration: { id: n.replace('PFX', prefix) } }))));
        mkdirSync(join(dir, '.werk', 'state'), { recursive: true });
        for (const [n, stage] of Object.entries(jobs)) writeFileSync(join(dir, '.werk', 'state', `${n}.json`), JSON.stringify({ ...newJob(Number(n)), stage }));
        return prefix;
      };
      const orphans = async (dir: string, env: () => NodeJS.ProcessEnv) => find(await sandboxChecks(config(withSandbox()), dir, env()), 'sandbox containers');

      it('warns about a one-shot leftover and a container of a done or missing job, naming the fix', async () => {
        await withDir(async ({ dir, env }) => {
          const prefix = listing(dir, ['PFX-7', 'PFX-8', 'PFX-9', 'PFX-9-spec', 'PFX-10'], { 7: 'build', 8: 'done', 9: 'review' });
          const c = await orphans(dir, env);
          assert.equal(c.ok, true);
          assert.equal(c.warn, true);
          assert.equal(c.detail, `orphaned: ${prefix}-8, ${prefix}-9-spec, ${prefix}-10; remove with: container delete --force ${prefix}-8 ${prefix}-9-spec ${prefix}-10`);
        });
      });
      it('also names a container of a rejected job', async () => {
        await withDir(async ({ dir, env }) => {
          const prefix = listing(dir, ['PFX-3'], { 3: 'rejected' });
          assert.match((await orphans(dir, env)).detail, new RegExp(`orphaned: ${prefix}-3;`));
        });
      });
      it('lists orphaned job networks beside the containers, naming both fixes', async () => {
        await withDir(async ({ dir, env }) => {
          const prefix = listing(dir, ['PFX-8'], { 7: 'build', 8: 'done', 9: 'rejected' });
          tool(dir, 'container', `[ "$1" = list ] && { cat "${dir}/LIST"; exit 0; }; [ "$1" = network ] && [ "$2" = list ] && { cat "${dir}/NETS"; exit 0; }; exit 0`);
          writeFileSync(join(dir, 'NETS'), JSON.stringify([`${prefix}-7`, `${prefix}-9`, `${prefix}-10`, 'default', 'werk-other-9'].map((id) => ({ id }))));
          const c = await orphans(dir, env);
          assert.equal(c.warn, true);
          assert.equal(c.detail, `orphaned: ${prefix}-8, network ${prefix}-9, network ${prefix}-10; remove with: container delete --force ${prefix}-8; container network delete ${prefix}-9 ${prefix}-10`);
        });
      });
      it('warns about a network alone', async () => {
        await withDir(async ({ dir, env }) => {
          const prefix = listing(dir, [], { 3: 'done' });
          tool(dir, 'container', `[ "$1" = list ] && { echo '[]'; exit 0; }; [ "$1" = network ] && [ "$2" = list ] && { echo '[{"id":"${prefix}-3"}]'; exit 0; }; exit 0`);
          assert.equal((await orphans(dir, env)).detail, `orphaned: network ${prefix}-3; remove with: container network delete ${prefix}-3`);
        });
      });
      it('adds nothing for active jobs, and ignores other repos and unrelated containers', async () => {
        await withDir(async ({ dir, env }) => {
          listing(dir, ['PFX-7', 'werk-other-5', 'werk-other-5-spec', 'PFX-x-9', 'buildkit'], { 7: 'needs-human' });
          const checks = await sandboxChecks(config(withSandbox()), dir, env());
          assert.deepEqual(checks.map((c) => c.name), ['container', 'sandbox agent', 'sandbox token', 'sandbox files']);
        });
      });
    });
    it('warns above 50,000 tracked files only', () => {
      assert.equal(fileCountCheck(50001).warn, true);
      assert.match(fileCountCheck(50001).detail, /^50001 tracked files; /);
      assert.equal(fileCountCheck(50000).warn, undefined);
      assert.equal(fileCountCheck(50000).detail, '50000 tracked files');
    });
    it('adds no check to doctor when no sandbox is used', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'werk-doctor-'));
      try {
        mkdirSync(join(dir, '.werk'));
        writeFileSync(join(dir, '.werk', 'config.toml'), 'concurrency = 1\n[agents.m]\nmodel = "m"\n[source]\nkind = "fixture"\ndir = "f"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n');
        const names = (await doctor(dir)).map((c) => c.name);
        assert.ok(!names.some((n) => n === 'container' || n.startsWith('sandbox')));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    describe('a sandboxed model profile', () => {
      const modelCfg = (run: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
        config({
          agents: { ...BASE_CONFIG.agents, fast: { model: 'm', sandbox: 'agent' } },
          sandboxes: { agent: {} },
          stages: { ...BASE_CONFIG.stages, build: { agent: 'fast' } },
          run,
          ...over,
        });
      it('warns without model_command', () => {
        const [c, ...more] = modelSandboxChecks(modelCfg());
        assert.equal(more.length, 0);
        assert.equal(c!.ok, true);
        assert.equal(c!.warn, true);
        assert.match(c!.detail, /no \[run\] model_command/);
      });
      it('gives no row with model_command', () => {
        assert.deepEqual(modelSandboxChecks(modelCfg({ model_command: 'a {model}' })), []);
      });
      it('gives no row when the profile has no sandbox', () => {
        assert.deepEqual(modelSandboxChecks(config({ agents: { ...BASE_CONFIG.agents, fast: { model: 'm' } } })), []);
      });
      it('shows the sandbox in its profile row', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'werk-doctor-'));
        try {
          mkdirSync(join(dir, '.werk'));
          writeFileSync(join(dir, '.werk', 'config.toml'), 'concurrency = 1\n[agents.m]\nmodel = "m"\nsandbox = "box"\n[sandboxes.box]\n[source]\nkind = "fixture"\ndir = "f"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n');
          const checks = await doctor(dir);
          assert.equal(checks.find((c) => c.name === 'profile m')?.detail, 'model m, sandbox box');
          assert.equal(checks.find((c) => c.name === 'profile m sandbox')?.warn, true);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });
});

describe('durations with d and w, and the [routines] table', () => {
  it('takes d and w in sinceMs and in duration keys', () => {
    const now = Date.UTC(2026, 11, 31);
    assert.equal(sinceMs('2d', now), now - 2 * 86400e3);
    assert.equal(sinceMs('1w', now), now - 7 * 86400e3);
    assert.equal(parseConfig({ ...BASE_CONFIG, gate: { command: 'true', timeout: '1d' } }).gate.timeout, 86400e3);
    assert.throws(() => parseConfig({ ...BASE_CONFIG, gate: { command: 'true', timeout: '1y' } }), /duration like "90s", "20m", "1h", "2d" or "1w"/);
  });

  it('defaults [routines] and refuses unknown keys and a negative per_run', () => {
    const c = parseConfig(BASE_CONFIG);
    assert.deepEqual(c.routines, { enabled: true, per_run: 1, enable: [], disabled: [] });
    assert.equal(parseConfig({ ...BASE_CONFIG, routines: { per_run: 0 } }).routines.per_run, 0);
    assert.throws(() => parseConfig({ ...BASE_CONFIG, routines: { per_run: -1 } }), /per_run/);
    assert.throws(() => parseConfig({ ...BASE_CONFIG, routines: { every: '1d' } }), /routines/);
    assert.throws(() => parseConfig({ ...BASE_CONFIG, routines: { enable: 'x' } }), /enable/);
  });
});

describe('doctor: merge via', () => {
  const repo = (withOrigin: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-merge-doctor-'));
    execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
    if (withOrigin) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', join(dir, 'nowhere.git')]);
    return dir;
  };
  const project = { kind: 'github-project', owner: 'o', number: 1, status: Object.fromEntries(['ready', 'in_progress', 'needs_info', 'spec_review', 'approved', 'needs_human', 'ready_to_merge', 'done', 'rejected'].map((k) => [k, k])) };

  it('needs no origin and no gh with the files source, via = "local" and push = "none"', async () => {
    const dir = repo(false);
    try {
      mkdirSync(join(dir, '.werk'));
      const base = 'concurrency = 1\n[agents.m]\nmodel = "m"\n[source]\nkind = "files"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n';
      writeFileSync(join(dir, '.werk', 'config.toml'), `${base}[merge]\nvia = "local"\n`);
      const local = await doctor(dir);
      assert.deepEqual(local.find((c) => c.name === 'git remote'), { name: 'git remote', ok: true, detail: 'no remote origin; not needed with merge.via = "local", push = "none"' });
      assert.deepEqual(local.filter((c) => ['gh', 'gh auth', 'repo'].includes(c.name)), []);
      writeFileSync(join(dir, '.werk', 'config.toml'), base);
      assert.equal((await doctor(dir)).find((c) => c.name === 'git remote')?.ok, false, 'via = "pr" still needs origin');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says pull requests on GitHub for via = "pr"', async () => {
    assert.deepEqual(await mergeChecks(config({}), '/nonexistent'), [{ name: 'merge via', ok: true, detail: 'pull requests on GitHub' }]);
  });

  it('names the base branch and the push mode for via = "local"', async () => {
    const dir = repo(true);
    try {
      const checks = await mergeChecks(config({ merge: { via: 'local' }, source: { kind: 'files' } }), dir);
      assert.deepEqual(checks, [{ name: 'merge via', ok: true, detail: 'lands on main locally, push = none' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A bare repo holding `main` of `dir`, made origin of it. */
  const bareOrigin = (dir: string): string => {
    const bare = mkdtempSync(join(tmpdir(), 'werk-merge-origin-'));
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', bare]);
    execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'main']);
    return bare;
  };
  const localMain = config({ merge: { via: 'local', push: 'main' }, source: { kind: 'files' } });

  it('fails push = "main" without a remote named origin, and passes with a bare one taking a dry-run push', async () => {
    const without = repo(false);
    const withRemote = repo(false);
    const bare = bareOrigin(withRemote);
    try {
      const failing = await mergeChecks(localMain, without);
      assert.deepEqual(failing.find((c) => c.name === 'merge push'), { name: 'merge push', ok: false, detail: 'merge.push = "main" needs a remote named origin' });
      const passing = await mergeChecks(localMain, withRemote);
      assert.deepEqual(passing.find((c) => c.name === 'merge push'), { name: 'merge push', ok: true, detail: `${bare}; dry-run push accepted` });
    } finally {
      for (const d of [without, withRemote, bare]) rmSync(d, { recursive: true, force: true });
    }
  });

  it('fails push = "main" when origin is unreachable', async () => {
    const dir = repo(true);
    try {
      const push = (await mergeChecks(localMain, dir)).find((c) => c.name === 'merge push')!;
      assert.equal(push.ok, false);
      assert.ok(push.detail.length > 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns, and passes, when origin is ahead of the local base', async () => {
    const dir = repo(false);
    const bare = bareOrigin(dir);
    const other = mkdtempSync(join(tmpdir(), 'werk-merge-other-'));
    try {
      execFileSync('git', ['clone', '-q', bare, other]);
      execFileSync('git', ['-C', other, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'ahead']);
      execFileSync('git', ['-C', other, 'push', '-q', 'origin', 'main']);
      const push = (await mergeChecks(localMain, dir)).find((c) => c.name === 'merge push')!;
      assert.equal(push.ok, true);
      assert.equal(push.warn, true);
      assert.match(push.detail, /behind origin/);
    } finally {
      for (const d of [dir, bare, other]) rmSync(d, { recursive: true, force: true });
    }
  });

  it('warns when commit.gpgsign is set and signing fails without a terminal, and prints no row without it', async () => {
    const dir = repo(false);
    const saved = { ...process.env };
    try {
      const local = config({ merge: { via: 'local' }, source: { kind: 'files' } });
      assert.equal((await mergeChecks(local, dir)).some((c) => c.name === 'merge sign'), false);
      Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true', GIT_CONFIG_KEY_1: 'gpg.program', GIT_CONFIG_VALUE_1: 'false' });
      const sign = (await mergeChecks(local, dir)).find((c) => c.name === 'merge sign')!;
      assert.equal(sign.ok, true);
      assert.equal(sign.warn, true);
      assert.match(sign.detail, /signing failed/);
    } finally {
      for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('gh only when the board or PR mode needs it', () => {
    const base = 'concurrency = 1\n[agents.m]\nmodel = "m"\n[gate]\ncommand = "true"\n[stages.intake]\nagent = "m"\n[stages.spec]\nagent = "m"\n[stages.build]\nagent = "m"\n[[reviewers]]\nname = "code"\nagent = "m"\n';
    const board = '[source]\nkind = "github-project"\nowner = "o"\nnumber = 1\n';
    const files = '[source]\nkind = "files"\n';

    /** A bin dir with git (and a stub gh when given), and PATH set to it plus /usr/bin:/bin for the body. */
    async function withPath(stub: string | null, body: () => Promise<void>): Promise<void> {
      const bin = mkdtempSync(join(tmpdir(), 'werk-bin-'));
      const saved = process.env.PATH;
      try {
        symlinkSync(which('git')!, join(bin, 'git'));
        if (stub !== null) {
          writeFileSync(join(bin, 'gh'), stub);
          chmodSync(join(bin, 'gh'), 0o755);
        }
        process.env.PATH = `${bin}:/usr/bin:/bin`;
        await body();
      } finally {
        process.env.PATH = saved;
        rmSync(bin, { recursive: true, force: true });
      }
    }
    const configure = (dir: string, toml: string) => {
      mkdirSync(join(dir, '.werk'), { recursive: true });
      writeFileSync(join(dir, '.werk', 'config.toml'), `${base}${toml}`);
    };
    const GH_STUB = '#!/bin/sh\ncase "$1 $2" in\n  "api -i") printf "HTTP/2.0 200 OK\\nx-oauth-scopes: repo\\n\\n{}" ;;\n  "repo view") echo o/r ;;\nesac\n';
    const ghFree = existsSync('/usr/bin/gh') || existsSync('/bin/gh') ? { skip: 'gh is in /usr/bin or /bin' } : {};

    it('prints no gh, gh auth or repo row for files + via = "local", push = "none" or "main"', ghFree, async () => {
      await withPath(null, async () => {
        assert.equal(which('gh'), null);
        for (const push of ['none', 'main']) {
          const dir = repo(false);
          const bare = push === 'main' ? bareOrigin(dir) : null;
          try {
            configure(dir, `${files}[merge]\nvia = "local"\npush = "${push}"\n`);
            const checks = await doctor(dir);
            assert.deepEqual(checks.filter((c) => ['gh', 'gh auth', 'repo'].includes(c.name)), [], push);
            assert.deepEqual(checks.filter((c) => ['git remote', 'merge via', 'merge push'].includes(c.name) && !c.ok), [], push);
          } finally {
            rmSync(dir, { recursive: true, force: true });
            if (bare) rmSync(bare, { recursive: true, force: true });
          }
        }
      });
    });

    it('still needs gh for files + via = "pr"', ghFree, async () => {
      await withPath(null, async () => {
        const dir = repo(true);
        try {
          configure(dir, `${files}[merge]\nvia = "pr"\n`);
          assert.deepEqual((await doctor(dir)).find((c) => c.name === 'gh'), { name: 'gh', ok: false, detail: 'gh is not on PATH' });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });

    it('needs the project scope only for the board', async () => {
      await withPath(GH_STUB, async () => {
        const dir = repo(true);
        try {
          configure(dir, `${files}[merge]\nvia = "pr"\n`);
          const filesAuth = (await doctor(dir)).find((c) => c.name === 'gh auth')!;
          assert.equal(filesAuth.ok, true);
          assert.match(filesAuth.detail, /scopes: repo/);
          for (const via of ['pr', 'local']) {
            configure(dir, `${board}[merge]\nvia = "${via}"\n`);
            const boardAuth = (await doctor(dir)).find((c) => c.name === 'gh auth')!;
            assert.equal(boardAuth.ok, false, via);
            assert.match(boardAuth.detail, /project scope/);
            assert.match(boardAuth.detail, /gh auth refresh -s project/);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });

  it('warns that a github-project issue stays open with push = "none", and not with push = "main"', async () => {
    const dir = repo(true);
    try {
      const none = await mergeChecks(config({ merge: { via: 'local' }, source: project }), dir);
      assert.equal(none.find((c) => c.warn)?.ok, true);
      assert.match(none.find((c) => c.warn)!.detail, /issues are not closed on GitHub/);
      const main = await mergeChecks(config({ merge: { via: 'local', push: 'main' }, source: project }), dir);
      assert.equal(main.some((c) => c.warn), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
