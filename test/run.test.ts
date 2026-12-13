// `werk run` against a fixture source, with a stub command profile standing in for every agent.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { continueBrief, freshBrief } from '../src/engine.js';
import { describe as describeEntry, type JournalEntry } from '../src/journal.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const STUB = `#!/bin/sh
# stub-agent <result_file> <prompt_file>: logs the call, writes a result chosen by the result file's name.
result="$1"; prompt="$2"
name=$(basename "$result" .result.json)
echo "$name" >> "$STUB_LOG"
[ -n "$3" ] && echo "$name $3 $4" >> "$STUB_LOG.args"
if [ "$name" = build ] && [ -e "$FIXTURE/sleep" ]; then echo $$ > "$FIXTURE/build.pid"; sleep 30; fi
case "$name" in
  intake)
    if [ -e "$FIXTURE/intake-invalid-first" ] && ! grep -q 'werk rejected your result' "$prompt"; then
      echo '{"verdict":"accept"}' > "$result"
    else
      echo '{"verdict":"accept","type":"feature","slug":"thing","risk":"low"}' > "$result"
    fi ;;
  spec) echo '{"spec_markdown":"# Spec"}' > "$result" ;;
  build)
    if [ -e "$FIXTURE/always-invalid" ] || { [ -e "$FIXTURE/invalid-first" ] && ! grep -q 'werk rejected your result' "$prompt"; }; then
      echo '{"verdict":"done"}' > "$result"
    else
      echo '{"verdict":"done","pr_title":"Add thing","pr_body":"It adds the thing."}' > "$result"
    fi ;;
  review.code)
    if [ -e "$FIXTURE/should-finding" ]; then
      echo '{"verdict":"approve","findings":[{"file":"src/a.ts","line":4,"severity":"should","summary":"name it better"}]}' > "$result"
    else
      echo '{"verdict":"approve","findings":[]}' > "$result"
    fi ;;
esac
`;

const FAKE_PAL = `const fs = require('fs');
const path = require('path');
const F = process.env.FIXTURE;
const dir = path.join(F, 'pal', 'agents');
fs.mkdirSync(dir, { recursive: true });
let args = process.argv.slice(2);
fs.appendFileSync(process.env.PAL_LOG, JSON.stringify(args) + '\\n');
let cwd = null;
if (args[0] === '-C') { cwd = args[1]; args = args.slice(2); }
const out = (o, code = 0) => { console.log(JSON.stringify(o)); process.exit(code); };
const ok = (result) => out({ ok: true, result });
const marker = (n) => fs.existsSync(path.join(F, n));
const consume = (n) => { if (!marker(n)) return false; fs.rmSync(path.join(F, n)); return true; };
const file = (id) => path.join(dir, id + '.json');
const load = (id) => (fs.existsSync(file(id)) ? JSON.parse(fs.readFileSync(file(id), 'utf8')) : null);
const save = (a) => fs.writeFileSync(file(a.id), JSON.stringify(a));
const flag = (n) => { const i = args.indexOf(n); return i < 0 ? undefined : args[i + 1]; };
function writeResult(a) {
  if (consume('pal-no-result-first')) return;
  const bad = marker('pal-always-invalid') || consume('pal-invalid-first');
  fs.writeFileSync(path.join(a.dir, '.werk-job', 'build.result.json'), JSON.stringify(bad ? { verdict: 'done' } : { verdict: 'done', pr_title: 'Add thing', pr_body: 'It adds the thing.' }));
}
const [group, cmd] = args;
if (group !== 'agent') out({ ok: false, error: 'unknown ' + group }, 1);
if (cmd === 'list') {
  const agents = fs.readdirSync(dir).map((f) => load(f.replace('.json', '')));
  const want = flag('--label');
  const mine = agents.filter((a) => a.dir === flag('--dir') && (!want || a.label.endsWith(want)));
  for (const a of mine) {
    if (a.needs_you) { a.polls = (a.polls || 0) + 1; const report = { ...a }; if (a.polls > 2) a.needs_you = false; save(a); Object.assign(a, report); }
  }
  while (marker('pal-block-list')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  ok(mine.map(({ id, label, dir, status, needs_you }) => ({ id, label, dir, status, needs_you: !!needs_you })));
}
if (cmd === 'start') {
  const id = 'ag' + (fs.readdirSync(dir).length + 1);
  const a = { id, label: 'space / ' + flag('--label'), dir: cwd, status: 'idle', needs_you: false };
  save(a);
  writeResult(a);
  ok({ id });
}
const id = args[2];
const a = load(id);
if (!a) out({ ok: false, error: 'no agent ' + id }, 1);
if (cmd === 'send') { writeResult(a); ok({ id }); }
if (cmd === 'read') ok({ id, text: 'a prompt' });
if (cmd === 'wait') {
  if (consume('pal-timeout-first')) out({ ok: false, error: 'still working after 3600s', result: { id, status: 'working' } }, 1);
  if (consume('pal-needs-you')) { a.needs_you = true; a.polls = 0; save(a); ok({ id, status: 'blocked', needs_you: true }); }
  const wait = () => {
    if (marker('pal-block')) return setTimeout(wait, 50);
    if (a.result_on_wait) writeResult(a);
    ok({ id, status: 'idle', needs_you: false });
  };
  wait();
} else if (cmd !== 'send' && cmd !== 'read') out({ ok: false, error: 'unknown ' + cmd }, 1);
`;

const palConfig = () =>
  config()
    .replace('concurrency = 2', 'concurrency = 2\nrunner = "pal"')
    .replace('[agents.stub]', '[agents.builder]\nmodel = "m-build"\n[agents.stub]')
    .replace('[stages.build]\nagent = "stub"', '[stages.build]\nagent = "builder"')
    .replace('command = "test ! -e fail"', `command = 'if [ -e "$FIXTURE/gate-once" ]; then rm "$FIXTURE/gate-once"; exit 1; fi'`) +
  '\n[run]\npal_agent = "fake-claude --permission-mode auto"\n';

const config = (profile = 'stub', run = '') => `
concurrency = 2
[agents.stub]
command = "stub-agent {result_file} {prompt_file}"
[agents.modeled]
model = "m-x"
[source]
kind = "fixture"
dir = "fixture"
[gate]
command = "test ! -e fail"
timeout = "10s"
[spec]
approval = "none"
[merge]
auto = "never"
[stages.intake]
agent = "${profile}"
[stages.spec]
agent = "stub"
[stages.build]
agent = "stub"
[[reviewers]]
name = "code"
agent = "stub"
${run}
`;

let root: string;
let fixture: string;
let stubLog: string;
let palLog: string;
const procs: ReturnType<typeof spawn>[] = [];

function setup(cfg = config()) {
  root = mkdtempSync(join(tmpdir(), 'werk-run-'));
  fixture = join(root, 'fixture');
  stubLog = join(root, 'stub.log');
  palLog = join(root, 'pal.log');
  mkdirSync(join(root, '.werk'));
  writeFileSync(join(root, '.werk', 'config.toml'), cfg);
  mkdirSync(join(fixture, 'issues'), { recursive: true });
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'werk'), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  writeFileSync(join(root, 'bin', 'stub-agent'), STUB);
  writeFileSync(join(root, 'bin', 'pal.js'), FAKE_PAL);
  writeFileSync(join(root, 'bin', 'pal'), `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'bin', 'pal.js')}" "$@"\n`);
  chmodSync(join(root, 'bin', 'pal'), 0o755);
  chmodSync(join(root, 'bin', 'werk'), 0o755);
  chmodSync(join(root, 'bin', 'stub-agent'), 0o755);
}

const env = () => ({ ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(root, 'claude'), STUB_LOG: stubLog, FIXTURE: fixture, PAL_LOG: palLog, WERK_PAL_POLL_MS: '50' });

function addIssue(n: number, status = 'ready') {
  writeFileSync(join(fixture, 'issues', `${n}.json`), JSON.stringify({ title: `Issue ${n}`, body: 'Do it.', author: 'alice', labels: [], comments: [], status }));
}

function werk(...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, '-C', root, ...args], { encoding: 'utf8', env: env() });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const journal = (): JournalEntry[] =>
  readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as JournalEntry);

const stubCalls = (name: string) => (existsSync(stubLog) ? readFileSync(stubLog, 'utf8').split('\n').filter((l) => l === name).length : 0);
const worktree = (n: number) => (JSON.parse(werk('--json', 'status', '--all').out) as { issue: number; worktree: string }[]).find((j) => j.issue === n)!.worktree;
const stage = (n: number) => (JSON.parse(werk('--json', 'status', '--all').out) as { issue: number; stage: string }[]).find((j) => j.issue === n)?.stage;

const palCalls = (): string[][] => (existsSync(palLog) ? readFileSync(palLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
const palCmd = (verb: string) => palCalls().filter((c) => (c[0] === '-C' ? c[3] : c[1]) === verb);
const mark = (name: string) => writeFileSync(join(fixture, name), '');
const palSetup = () => {
  rmSync(root, { recursive: true, force: true });
  setup(palConfig());
};
const sessions = (n: number): string | undefined =>
  (JSON.parse(readFileSync(join(root, '.werk', 'state', `${n}.json`), 'utf8')) as { sessions?: Record<string, string> }).sessions?.build;

beforeEach(() => setup());
afterEach(() => {
  for (const p of procs.splice(0)) p.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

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
    assert.match(r.err, /#7 build: started \(command stub-agent\)/);
    assert.match(r.err, /#7 gate: started/);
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
    assert.match(r.err, /#7 review: done/);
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

  it('leaves an action rejected twice for a person', () => {
    addIssue(7);
    writeFileSync(join(fixture, 'always-invalid'), '');
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.equal(stage(7), 'build');
    assert.equal(stubCalls('build'), 2);
    assert.ok(journal().some((e) => e.kind === 'abandoned' && e.stage === 'build'));
    assert.match(r.err, /#7 build: result rejected twice, left for a person/);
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
    assert.match(r.err, /#7 review \(docs\): no valid result twice, reported failed/);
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
    assert.match(r.err, /#7 intake: started \(model m-x\)/);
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

describe('werk run, builders in pal spaces', () => {
  beforeEach(palSetup);

  it('starts the build in the job\'s space and reports with the pal id', () => {
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const wt = worktree(7);
    const list = palCmd('list')[0]!;
    assert.deepEqual(list, ['agent', 'list', '--dir', wt, '--label', 'werk #7 build', '--json']);
    const [start] = palCmd('start');
    assert.deepEqual(start!.slice(0, 5), ['-C', wt, 'agent', 'start', 'fake-claude --permission-mode auto']);
    assert.deepEqual(start!.slice(5, 7), ['--model', 'm-build']);
    assert.match(start![8]!, /^Read `.*build\.prompt\.md` and follow it\. Work in `.*`\.$/);
    assert.deepEqual(start!.slice(9), ['--label', 'werk #7 build', '--json']);
    assert.deepEqual(palCmd('wait')[0], ['agent', 'wait', 'ag1', '--after-start', '--timeout', '3600', '--json']);
    const j = journal();
    assert.ok(j.some((e) => e.kind === 'started' && e.stage === 'build' && e.session === 'ag1'));
    assert.ok(j.some((e) => e.kind === 'report' && e.stage === 'build' && e.valid && e.session === 'ag1'));
    assert.equal(sessions(7), 'ag1');
    assert.equal(stubCalls('build'), 0);
    assert.match(r.err, /#7 build: started in pal \(ag1\)/);
  });

  it('continues the same agent for the next build', () => {
    addIssue(7);
    mark('gate-once');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(palCmd('start').length, 1);
    const sends = palCmd('send');
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0]!.slice(0, 3), ['agent', 'send', 'ag1']);
    assert.match(sends[0]![3]!, /^Read `.*build\.prompt\.md` and follow it\. Work in `.*`\. The prompt file changed since your last turn: your work failed the check; werk removed your previous result file, so write it again when you are done\. Read it again and work from it, not from your earlier answer\.$/);
    assert.doesNotMatch(palCmd('start')[0]![8]!, /changed since your last turn/);
    assert.match(r.err, /#7 build: continued in pal \(ag1\)/);
    assert.equal(sessions(7), 'ag1');
  });

  it('awaits a builder it finds working, without --after-start', () => {
    addIssue(7);
    for (let i = 0; i < 5 && stage(7) !== 'build'; i++) assert.equal(werk('run', '--once').code, 0);
    assert.equal(stage(7), 'build');
    mkdirSync(join(fixture, 'pal', 'agents'), { recursive: true });
    writeFileSync(join(fixture, 'pal', 'agents', 'ag9.json'), JSON.stringify({ id: 'ag9', label: 'space / werk #7 build', dir: worktree(7), status: 'working', needs_you: false, result_on_wait: true }));
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(palCmd('start').length, 0);
    assert.equal(palCmd('send').length, 0);
    assert.deepEqual(palCmd('wait')[0], ['agent', 'wait', 'ag9', '--timeout', '3600', '--json']);
    assert.match(r.err, /#7 build: awaiting builder in pal \(ag9\)/);
    assert.ok(journal().some((e) => e.kind === 'report' && e.stage === 'build' && e.valid && e.session === 'ag9'));
    assert.equal(stage(7), 'ready-to-merge');
  });

  it('journals needs-you once, polls until answered, then awaits again', () => {
    addIssue(7);
    mark('pal-needs-you');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const needs = journal().filter((e) => e.kind === 'needs-you');
    assert.equal(needs.length, 1);
    assert.ok(needs[0]!.kind === 'needs-you' && needs[0]!.session === 'ag1' && needs[0]!.stage === 'build');
    assert.match(r.err, /#7 build: needs you in pal \(ag1\); pal agent read ag1 shows the prompt/);
    assert.ok(palCmd('list').length >= 4, 'polled until answered');
    const waits = palCmd('wait');
    assert.equal(waits.length, 2);
    assert.ok(!waits[1]!.includes('--after-start'));
  });

  it('sends one nudge when the turn ends without a result file', () => {
    addIssue(7);
    mark('pal-no-result-first');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const sends = palCmd('send');
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0], ['agent', 'send', 'ag1', 'Write the result file as the prompt says, then stop.', '--json']);
    assert.match(r.err, /#7 build: nudged \(no result file\)/);
  });

  it('sends a rejection to the same agent, once', () => {
    addIssue(7);
    mark('pal-invalid-first');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(palCmd('start').length, 1);
    const sends = palCmd('send');
    assert.equal(sends.length, 1);
    assert.match(sends[0]![3]!, /^werk rejected your result: invalid build result for #7: .*\. Fix the result file, then stop\.$/);
    assert.ok(!readFileSync(join(worktree(7), '.werk-job', 'build.prompt.md'), 'utf8').includes('werk rejected'));
    assert.match(r.err, /#7 build: result rejected, sent to the builder/);
  });

  it('leaves a builder whose results stay invalid for a person', () => {
    addIssue(7);
    mark('pal-always-invalid');
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.equal(stage(7), 'build');
    assert.equal(palCmd('send').length, 1);
    assert.equal(journal().filter((e) => e.kind === 'abandoned').length, 1);
    assert.match(r.err, /#7 build: result rejected twice, left for a person/);
  });

  it('waits again after pal\'s own timeout', () => {
    addIssue(7);
    mark('pal-timeout-first');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const waits = palCmd('wait');
    assert.equal(waits.length, 2);
    assert.ok(waits[0]!.includes('--after-start') && !waits[1]!.includes('--after-start'));
  });

  it('gives a build up when the wait fails otherwise', () => {
    addIssue(7);
    mark('pal-gone');
    writeFileSync(join(root, 'bin', 'pal'), `#!/bin/sh\ncase "$*" in *"agent wait"*) echo '{"ok":false,"error":"no such agent"}'; exit 1;; esac\nexec "${process.execPath}" "${join(root, 'bin', 'pal.js')}" "$@"\n`);
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /#7 build: pal agent wait ag1 failed: no such agent/);
    assert.equal(stage(7), 'build');
  });

  it('on SIGTERM leaves the agent in its space, and the next run finds it', async () => {
    addIssue(7);
    mark('pal-block');
    const child = spawn(process.execPath, [CLI, '-C', root, 'run'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(child);
    const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    for (let i = 0; i < 300 && palCmd('wait').length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(palCmd('wait').length, 1, 'waiting on the builder');
    child.kill('SIGTERM');
    assert.equal(await exited, 143);
    assert.equal(stage(7), 'build');
    assert.ok(palCalls().every((c) => !['stop', 'close', 'kill'].includes((c[0] === '-C' ? c[3]! : c[1]!))), 'the agent is never stopped');
    rmSync(join(fixture, 'pal-block'));
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(palCmd('start').length, 1);
    assert.ok(journal().some((e) => e.kind === 'report' && e.stage === 'build' && e.valid && e.session === 'ag1'));
    assert.equal(stage(7), 'ready-to-merge');
  });

  it('on SIGTERM while looking up the builder for an existing result, stops the pal call and reports nothing', async () => {
    addIssue(7);
    for (let i = 0; i < 5 && stage(7) !== 'build'; i++) assert.equal(werk('run', '--once').code, 0);
    assert.equal(stage(7), 'build');
    const wt = worktree(7);
    mkdirSync(join(fixture, 'pal', 'agents'), { recursive: true });
    writeFileSync(join(fixture, 'pal', 'agents', 'ag9.json'), JSON.stringify({ id: 'ag9', label: 'space / werk #7 build', dir: wt, status: 'idle', needs_you: false }));
    mkdirSync(join(wt, '.werk-job'), { recursive: true });
    writeFileSync(join(wt, '.werk-job', 'build.result.json'), JSON.stringify({ verdict: 'done', pr_title: 'Add thing', pr_body: 'It adds the thing.' }));
    mark('pal-block-list');
    const listsBefore = palCmd('list').length;
    const child = spawn(process.execPath, [CLI, '-C', root, 'run'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(child);
    const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    for (let i = 0; i < 100 && palCmd('list').length === listsBefore; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(palCmd('list').length > listsBefore, 'looking up the builder');
    child.kill('SIGTERM');
    const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r('hung'), 10_000))]);
    assert.equal(code, 143);
    assert.equal(stage(7), 'build');
    assert.ok(!journal().some((e) => e.kind === 'report' && e.stage === 'build' && e.valid));
    rmSync(join(fixture, 'pal-block-list'));
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.ok(journal().some((e) => e.kind === 'report' && e.stage === 'build' && e.valid));
    assert.equal(stage(7), 'ready-to-merge');
  });

  it('runs no pal call without the pal runner', () => {
    rmSync(root, { recursive: true, force: true });
    setup(palConfig().replace('runner = "pal"\n', ''));
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 2);
    assert.match(r.err, /profile "builder" uses a model \("m-build"\)/);
    assert.deepEqual(palCalls(), []);
  });

  it('describes a needs-you entry', () => {
    assert.match(describeEntry({ at: '2026-01-01T10:00:00Z', issue: 7, kind: 'needs-you', stage: 'build', session: 'ag1' }), /#7  build needs you in pal \(ag1\)$/);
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
      rebased: 'werk rebased the branch onto the moved base branch since your last review; no builder changed it. werk removed your previous result file, so check that the change still holds on top of the new base and write the result file again, even if your verdict is unchanged',
      round: 'the builder changed the branch since your last review; werk removed your previous result file, so review the current diff and write the result file again, even if your verdict is unchanged',
    } as const;
    for (const [k, w] of Object.entries(why)) assert.equal(continueBrief({ ...a, return: k as keyof typeof why }), `${freshBrief(a)} The prompt file changed since your last turn: ${w}.${tail}`);
  });
  it('tells a continued builder that werk removed its result file', () => {
    for (const k of ['gate', 'review', 'conflict', 'behind', 'carried', 'repro', 'mutation'] as const) assert.ok(continueBrief({ ...a, return: k }).includes('werk removed your previous result file, so write it again'), k);
  });
});

describe('werk --help', () => {
  it('lists the run command with its description', () => {
    const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^\s+run \[--only <issue>\] \[--once\]\s+\S/m);
  });
});
