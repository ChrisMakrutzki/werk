// `werk run` against a fixture source, with a stub command profile standing in for every agent.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { describe as describeEntry, type JournalEntry } from '../src/journal.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const STUB = `#!/bin/sh
# stub-agent <result_file> <prompt_file>: logs the call, writes a result chosen by the result file's name.
result="$1"; prompt="$2"
name=$(basename "$result" .result.json)
echo "$name" >> "$STUB_LOG"
[ -n "$3" ] && echo "$name $3 $4" >> "$STUB_LOG.args"
if [ "$name" = build ] && [ -e "$FIXTURE/sleep" ]; then sleep 30; fi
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
  review.code) echo '{"verdict":"approve","findings":[]}' > "$result" ;;
esac
`;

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
const procs: ReturnType<typeof spawn>[] = [];

function setup(cfg = config()) {
  root = mkdtempSync(join(tmpdir(), 'werk-run-'));
  fixture = join(root, 'fixture');
  stubLog = join(root, 'stub.log');
  mkdirSync(join(root, '.werk'));
  writeFileSync(join(root, '.werk', 'config.toml'), cfg);
  mkdirSync(join(fixture, 'issues'), { recursive: true });
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'werk'), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  writeFileSync(join(root, 'bin', 'stub-agent'), STUB);
  chmodSync(join(root, 'bin', 'werk'), 0o755);
  chmodSync(join(root, 'bin', 'stub-agent'), 0o755);
}

const env = () => ({ ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(root, 'claude'), STUB_LOG: stubLog, FIXTURE: fixture });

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

  it('with --json prints the touched jobs as an array', () => {
    addIssue(7);
    const r = werk('--json', 'run');
    assert.equal(r.code, 0, r.err);
    const jobs = JSON.parse(r.out) as { issue: number; stage: string }[];
    assert.deepEqual(jobs.map((j) => [j.issue, j.stage]), [[7, 'ready-to-merge']]);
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
    child.kill('SIGTERM');
    assert.equal(await exited, 143);
    assert.match(out, /^#7 build/m);
    assert.equal(spawnSync('pgrep', ['-f', 'sleep 30'], { encoding: 'utf8' }).stdout.trim(), '', 'the stub is gone');
    assert.equal(stage(7), 'build');
    rmSync(join(fixture, 'sleep'));
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
  });
});
