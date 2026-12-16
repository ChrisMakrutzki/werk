// `werk run` against a fixture source, with a stub command profile standing in for every agent.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, repoSlug } from '../src/config.js';
import { modelSandboxChecks } from '../src/doctor.js';
import { continueBrief, freshBrief, makeCtx, shellQuote, stopped } from '../src/engine.js';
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
  spec)
    for d in claude verify; do
      if [ -e "$FIXTURE/link-$d" ]; then rm -rf "$(dirname "$result")/$d"; ln -s "$(cat "$FIXTURE/link-$d")" "$(dirname "$result")/$d"; fi
    done
    echo '{"spec_markdown":"# Spec"}' > "$result" ;;
  build)
    # A marker file holding an issue number applies only to that issue's build.
    scoped() { [ ! -s "$FIXTURE/$1" ] || echo "$result" | grep -q "#$(cat "$FIXTURE/$1")/"; }
    if [ -e "$FIXTURE/swap-prompt" ] && scoped swap-prompt; then
      rm -f "$prompt"; ln -s "$FIXTURE/victim" "$prompt"
      # Waits (up to 10 s) until werk journaled the other build's gate. The pass that follows that build's report calls engine.next (which would rewrite this prompt if it were not running) and starts the gate, so the gate entry comes after that call.
      i=0
      until grep -q '"issue":8,"kind":"gate"' "$FIXTURE/../.werk/state/journal.jsonl" 2>/dev/null || [ $i -ge 200 ]; do sleep 0.05; i=$((i + 1)); done
      if [ -L "$prompt" ]; then echo yes; else echo no; fi > "$FIXTURE/prompt-still-link.7"
    fi
    if { [ -e "$FIXTURE/always-invalid" ] && scoped always-invalid; } || { [ -e "$FIXTURE/invalid-first" ] && ! grep -q 'werk rejected your result' "$prompt"; }; then
      echo '{"verdict":"done"}' > "$result"
    else
      echo '{"verdict":"done","pr_title":"Add thing","pr_body":"It adds the thing."}' > "$result"
    fi ;;
  review.code)
    if [ -e "$FIXTURE/changes-once" ]; then
      rm "$FIXTURE/changes-once"
      echo '{"verdict":"changes","findings":[{"file":"src/a.ts","line":4,"severity":"must","summary":"fix it"}]}' > "$result"
    elif [ -e "$FIXTURE/outside-finding" ]; then
      echo '{"verdict":"approve","findings":[{"file":"src/a.ts","line":4,"severity":"should","summary":"name it better"},{"file":"src/a.ts","line":40,"severity":"should","summary":"far away"}]}' > "$result"
    elif [ -e "$FIXTURE/should-finding" ]; then
      echo '{"verdict":"approve","findings":[{"file":"src/a.ts","line":4,"severity":"should","summary":"name it better"}]}' > "$result"
    else
      echo '{"verdict":"approve","findings":[]}' > "$result"
    fi ;;
esac
`;

const STUB_CLAUDE = `const fs = require('fs');
const path = require('path');
// stub-claude [--session-id <id> | --resume <id>] --model <m> --result <file> --prompt <file> <brief>: prints stream-json like
// \`claude -p --output-format stream-json --verbose\` and writes the result file; marker files in $FIXTURE pick its behaviour.
const F = process.env.FIXTURE;
const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i < 0 ? undefined : argv[i + 1]; };
const resume = flag('--resume');
const sid = resume ?? flag('--session-id');
const model = flag('--model');
const result = flag('--result');
const prompt = flag('--prompt');
const brief = argv[argv.length - 1];
const name = path.basename(result).replace('.result.json', '');
const marker = (n) => fs.existsSync(path.join(F, n));
const consume = (n) => { if (!marker(n)) return false; fs.rmSync(path.join(F, n)); return true; };
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const tool = (command) => send({ type: 'assistant', session_id: sid, message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }] } });
const promptText = fs.existsSync(prompt) ? fs.readFileSync(prompt, 'utf8') : '';
fs.appendFileSync(process.env.STUB_LOG + '.claude', JSON.stringify({ name, sid, mode: resume ? 'resume' : 'new', model, brief, answered: promptText.includes('The answer: use X'), question: promptText.includes('<question>') }) + '\\n');
send({ type: 'system', subtype: 'init', session_id: sid, model });
fs.writeFileSync(path.join(F, 'claude.pid'), String(process.pid));
// A \`claude-wait-<name>\` marker holds this agent (up to 30 s) until the test removes it.
if (marker('claude-wait-' + name)) {
  fs.writeFileSync(path.join(F, 'claude-waiting-' + name), '');
  for (let i = 0; i < 600 && marker('claude-wait-' + name); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
const hang = () => setInterval(() => {}, 1000);
const finish = () => {
  if (name === 'intake') fs.writeFileSync(result, '{"verdict":"accept","type":"feature","slug":"thing","risk":"low"}');
  else if (name === 'spec') fs.writeFileSync(result, '{"spec_markdown":"# Spec"}');
  else if (name === 'build') {
    if (consume('claude-blocked')) fs.writeFileSync(result, '{"verdict":"blocked","message":"Postgres or SQLite?"}');
    else if (marker('always-invalid') || (marker('invalid-first') && !promptText.includes('werk rejected your result'))) fs.writeFileSync(result, '{"verdict":"done"}');
    else fs.writeFileSync(result, '{"verdict":"done","pr_title":"Add thing","pr_body":"It adds the thing."}');
  } else if (marker('always-invalid-' + name)) fs.writeFileSync(result, '{"verdict":"nonsense"}');
  else fs.writeFileSync(result, '{"verdict":"approve","findings":[]}');
  send({ type: 'result', subtype: 'success', session_id: sid, duration_ms: 1500, num_turns: 3, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } });
};
if (marker('claude-hang') || (name === 'build' && marker('claude-stall'))) hang();
else if (name === 'build' && marker('claude-loop')) {
  for (let i = 0; i < 6; i++) tool('echo loop');
  hang();
} else if (name === 'build' && marker('claude-slow')) {
  let i = 0;
  const step = () => {
    if (i < 3) { tool('echo step ' + ++i); setTimeout(step, 400); } else finish();
  };
  step();
} else {
  send({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'Working on ' + name + '.\\nSecond line.' }] } });
  tool(marker('claude-esc') ? 'echo \\u001b[31mred\\u001b[0m' : 'echo hi');
  send({ type: 'user', session_id: sid, message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'boom\\nmore' }] } });
  finish();
}
`;

const FAKE_CONTAINER = `const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const F = process.env.FIXTURE;
const D = path.join(F, 'container');
for (const d of ['containers', 'volumes', 'networks']) fs.mkdirSync(path.join(D, d), { recursive: true });
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CONTAINER_LOG, JSON.stringify(args) + '\\n');
const e = args.indexOf('--env-file');
let envFile;
if (e >= 0) {
  const f = args[e + 1];
  envFile = fs.readFileSync(f, 'utf8');
  fs.appendFileSync(process.env.CONTAINER_LOG + '.envs', JSON.stringify({ cmd: args[0], file: f, mode: (fs.statSync(f).mode & 0o777).toString(8), content: envFile }) + '\\n');
}
const fail = (m) => { console.error(m); process.exit(1); };
const flag = (n) => { const i = args.indexOf(n); return i < 0 ? undefined : args[i + 1]; };
const box = (n) => path.join(D, 'containers', n);
const net = (n) => path.join(D, 'networks', n);
const shell = () => {
  const env = { ...process.env };
  const m = envFile && /^HTTPS_PROXY=(.*)$/m.exec(envFile);
  if (m) env.HTTPS_PROXY = m[1];
  const r = cp.spawnSync('sh', ['-c', args[args.length - 1]], { cwd: flag('-w'), stdio: 'inherit', env });
  process.exit(r.status === null ? 143 : r.status);
};
// exec: the host env overlaid with the env the container started with, then the exec's own --env-file, then each -e in order, plus IN_CONTAINER=1.
const exec = () => {
  const env = { ...process.env };
  let cwd;
  let name;
  let rest = [];
  const parse = (text) => { for (const l of text.split('\\n')) if (l.includes('=')) env[l.slice(0, l.indexOf('='))] = l.slice(l.indexOf('=') + 1); };
  const own = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--env-file') own.push(fs.readFileSync(args[++i], 'utf8'));
    else if (args[i] === '-e') own.push(args[++i]);
    else if (args[i] === '-w') cwd = args[++i];
    else { name = args[i]; rest = args.slice(i + 1); break; }
  }
  if (!fs.existsSync(box(name))) fail('container not found');
  const b = JSON.parse(fs.readFileSync(box(name), 'utf8'));
  parse(b.env || '');
  for (const o of own) parse(o);
  env.IN_CONTAINER = '1';
  if (rest[0] === 'node' && rest[1] === '-e') {
    const mode = process.env.FAKE_PROBE || 'blocked';
    if (mode === 'garbage') console.log('not json at all');
    else console.log(JSON.stringify({ internet: mode === 'open' ? 'open' : 'blocked', host: mode === 'host-open' ? 'open' : 'blocked' }));
    process.exit(0);
  }
  if (rest[0] === 'test' && b.hide) process.exit(1);
  if (rest[0] === 'timeout') rest = rest.slice(4);
  const r = cp.spawnSync(rest[0], rest.slice(1), { cwd, env, stdio: 'inherit' });
  process.exit(r.status === null ? 143 : r.status);
};
const [cmd, sub] = args;
if (cmd === 'run') {
  if (!args.includes('-d')) fail('foreground run is not used any more');
  const n = flag('--name');
  if (fs.existsSync(box(n))) fail('exists');
  const nw = flag('--network');
  if (nw && !fs.existsSync(net(nw))) fail('network not found: ' + nw);
  if (!args.includes('--no-dns')) fail('--no-dns missing');
  if (process.env.FAKE_RUN_SWAP && !args.includes('--rm')) {
    fs.rmSync(process.env.FAKE_RUN_SWAP, { recursive: true, force: true });
    fs.symlinkSync(process.env.FAKE_RUN_OUTSIDE, process.env.FAKE_RUN_SWAP);
  }
  fs.writeFileSync(box(n), JSON.stringify({ status: 'running' }));
} else if (cmd === 'exec') exec();
else if (cmd === 'inspect') {
  if (!fs.existsSync(box(sub))) fail('container not found: ' + sub);
  console.log(JSON.stringify([{ status: JSON.parse(fs.readFileSync(box(sub), 'utf8')).status, configuration: { id: sub } }]));
} else if (cmd === 'delete') {
  const journal = path.join(F, '..', '.werk', 'state', 'journal.jsonl');
  fs.appendFileSync(process.env.CONTAINER_LOG + '.deletes', JSON.stringify({ name: args[args.length - 1], stopped: fs.existsSync(journal) && fs.readFileSync(journal, 'utf8').includes('"kind":"stopped"') }) + '\\n');
  fs.rmSync(box(args[args.length - 1]), { force: true });
}
else if (cmd === 'volume') {
  const v = path.join(D, 'volumes', args[2]);
  if (sub === 'create') fs.writeFileSync(v, '');
  else if (sub === 'delete') fs.rmSync(v, { force: true });
  else if (sub === 'inspect' && !fs.existsSync(v)) fail('volume not found');
} else if (cmd === 'network') {
  const n = args[args.length - 1];
  if (sub === 'create') {
    if (process.env.FAKE_NET === 'fail') fail('boom: cannot create network');
    if (!args.includes('--internal')) fail('--internal missing');
    if (fs.existsSync(net(n))) fail('network exists');
    fs.writeFileSync(net(n), process.env.FAKE_NET_MODE || 'hostOnly');
  } else if (sub === 'inspect') {
    if (!fs.existsSync(net(n))) fail('network not found: ' + n);
    console.log(JSON.stringify([{ id: n, config: { mode: fs.readFileSync(net(n), 'utf8') || 'hostOnly' }, status: { ipv4Gateway: '127.0.0.1', ipv4Subnet: '127.0.0.0/8' } }]));
  } else if (sub === 'delete') {
    if (!fs.existsSync(net(n))) fail('network not found: ' + n);
    fs.rmSync(net(n));
  } else if (sub === 'list') console.log(JSON.stringify(fs.readdirSync(path.join(D, 'networks')).map((id) => ({ id }))));
} else if (cmd === 'list') console.log(JSON.stringify(fs.readdirSync(path.join(D, 'containers')).map((id) => ({ status: 'running', configuration: { id } }))));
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
  writeFileSync(join(root, 'bin', 'stub-claude.js'), STUB_CLAUDE);
  writeFileSync(join(root, 'bin', 'stub-claude'), `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'bin', 'stub-claude.js')}" "$@"\n`);
  chmodSync(join(root, 'bin', 'stub-claude'), 0o755);
  writeFileSync(join(root, 'bin', 'container.js'), FAKE_CONTAINER);
  writeFileSync(join(root, 'bin', 'container'), `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'bin', 'container.js')}" "$@"\n`);
  chmodSync(join(root, 'bin', 'container'), 0o755);
  writeFileSync(join(root, 'bin', 'lsof'), `#!/bin/sh\nif [ -n "$FAKE_LSOF" ]; then printf '%b' "$FAKE_LSOF"; exit 0; fi\nexit 1\n`);
  chmodSync(join(root, 'bin', 'lsof'), 0o755);
  chmodSync(join(root, 'bin', 'werk'), 0o755);
  chmodSync(join(root, 'bin', 'stub-agent'), 0o755);
}

/** Extra variables for the next werk processes; reset after each test. */
let extraEnv: Record<string, string> = {};
const env = () => ({ ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(root, 'claude'), STUB_LOG: stubLog, FIXTURE: fixture, CONTAINER_LOG: join(root, 'container.log'), XDG_CACHE_HOME: cacheRoot, ...extraEnv });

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

const mark = (name: string) => writeFileSync(join(fixture, name), '');
const sessions = (n: number): string | undefined =>
  (JSON.parse(readFileSync(join(root, '.werk', 'state', `${n}.json`), 'utf8')) as { sessions?: Record<string, string> }).sessions?.build;

const CMD = (flag: string) => `stub-claude ${flag} {session} --model {model} --result {result_file} --prompt {prompt_file} {brief}`;
/** `[run]` for model profiles through stub-claude: a fresh run takes `{session}`, a resume continues it. */
const claudeRun = (extra = '') => `[run]\nmodel_command = "${CMD('--session-id')}"\nmodel_resume = "${CMD('--resume')}"\n${extra}`;
type Call = { name: string; sid: string; mode: 'new' | 'resume'; model: string; brief: string; answered: boolean; question: boolean };
const claudeCalls = (name?: string): Call[] =>
  (existsSync(`${stubLog}.claude`) ? readFileSync(`${stubLog}.claude`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Call) : []).filter((c) => name === undefined || c.name === name);
const liveLog = (n: number, key: string) => readFileSync(join(root, '.werk', 'state', 'live', String(n), `${key}.log`), 'utf8');

let cacheRoot: string;
/** A job's env file of the fake cache dir every test runs with (`XDG_CACHE_HOME`). */
const cache = (n: number, f: string) => join(cacheRoot, 'werk', repoSlug(root), String(n), f);
/** The per-process job env files (`container.<pid>.env`) in a job's cache folder. */
const jobEnvFiles = (n: number): string[] => {
  try {
    return readdirSync(dirname(cache(n, 'x'))).filter((f) => /^container\.\d+\.env$/.test(f));
  } catch {
    return [];
  }
};
/** Whether a path is a per-process job env file of issue `n`. */
const isJobEnv = (n: number, f: string): boolean => dirname(f) === dirname(cache(n, 'x')) && /^container\.\d+\.env$/.test(basename(f));
beforeEach(() => {
  cacheRoot = mkdtempSync(join(tmpdir(), 'werk-cache-'));
  setup();
});
afterEach(() => {
  rmSync(cacheRoot, { recursive: true, force: true });
  extraEnv = {};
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
    assert.match(r.err, /#7 build: .*build\.prompt\.md is not a regular file/);
    assert.doesNotMatch(r.err, /#7 build: result rejected, starting again/);
    // Not relaunched: the stub ran once for #7, and #8 ran and was reported.
    assert.equal(stubCalls('build'), 2);
    assert.match(r.err, /#8 build: reported, now /);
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

describe('werk run, sandboxed profiles', () => {
  const TOKEN = 'tok-sekrit-123';
  const sandboxed = (setup = 'echo setup >> "$FIXTURE/setup.log"') =>
    config()
      .replace('command = "stub-agent {result_file} {prompt_file}"', 'command = "stub-agent {result_file} {prompt_file}"\nsandbox = "box"') +
    `\n[sandboxes.box]\nsetup = ${JSON.stringify(setup)}\n`;
  const calls = (): string[][] => (existsSync(join(root, 'container.log')) ? readFileSync(join(root, 'container.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
  const envs = (): { cmd: string; file: string; mode: string; content: string }[] =>
    existsSync(join(root, 'container.log.envs')) ? readFileSync(join(root, 'container.log.envs'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const name = (n: number, suffix = '') => `werk-${repoSlug(root)}-${n}${suffix}`;
  const verb = (v: string, ...rest: string[]) => calls().filter((c) => c[0] === v && rest.every((r, i) => c[1 + i] === r));
  const runD = () => calls().filter((c) => c[0] === 'run' && !c.includes('--rm'));
  const runRm = () => calls().filter((c) => c[0] === 'run' && c.includes('--rm'));
  const isProbe = (c: string[]) => c[0] === 'exec' && c[2] === 'node' && c[3] === '-e';
  const probes = (container?: string) => calls().filter((c) => isProbe(c) && (container === undefined || c[1] === container));
  const execs = () => calls().filter((c) => c[0] === 'exec' && !isProbe(c));
  const networks = () => readdirSync(join(fixture, 'container', 'networks'));
  const deleted = () => verb('delete', '--force').map((c) => c[2]);
  const refusedWith = (probe: string, reason: RegExp) => {
    extraEnv.FAKE_PROBE = probe;
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, reason);
    assert.ok(r.err.includes('#7 intake: sandbox box: '), r.err);
    assert.equal(stubCalls('intake'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started'));
    assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
    assert.ok(!existsSync(cache(7, 'container.intake.env')));
    assert.deepEqual(networks(), []);
    assert.equal(execs().length, 0, 'nothing ran after the probe');
  };
  const state = (n: number, f: string) => join(root, '.werk', 'state', String(n), f);
  const noStateEnvs = (n: number) => assert.deepEqual(readdirSync(join(root, '.werk', 'state', String(n))).filter((f) => /^container.*\.env$/.test(f)), []);
  const bind = (p: string, ro = false) => `type=bind,source=${p},target=${p}${ro ? ',readonly' : ''}`;
  const sleepUntil = async (ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 100));
  };

  beforeEach(() => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed());
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
    extraEnv = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GH_TOKEN: 'ghp_nope', GITHUB_TOKEN: 'ghs_nope', SSH_AUTH_SOCK: '/tmp/agent.sock' };
  });

  it('walks an issue to ready-to-merge: detached one-shots for intake and spec, one job container for build and review, one network', () => {
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const wt = worktree(7);

    const shots = runRm();
    assert.deepEqual(shots.map((c) => c[c.indexOf('--name') + 1]), [name(7, '-intake'), name(7, '-spec')]);
    for (const c of shots) {
      assert.ok(!c.includes('--env-file'), 'a one-shot only sleeps; its exec brings the env file');
      assert.ok(c.includes('-d'));
      assert.deepEqual([c[c.indexOf('--network') + 1], c[c.indexOf('--network') + 2]], [name(7), '--no-dns']);
      assert.equal(c[c.indexOf('-w') + 1], root);
      const mounts = c.filter((_, i) => c[i - 1] === '--mount');
      assert.deepEqual(mounts, [bind(root, true), bind(join(root, '.werk', 'state', '7'))]);
      assert.deepEqual(c.slice(-3), [`werk-${repoSlug(root)}`, 'sleep', 'infinity']);
    }
    for (const stg of ['intake', 'spec']) {
      const ex = execs().filter((c) => c[c.indexOf('-w') + 2] === name(7, `-${stg}`));
      assert.deepEqual(ex.map((c) => c.slice(0, 8)), [['exec', '--env-file', cache(7, `container.${stg}.env`), '-w', root, name(7, `-${stg}`), 'sh', '-c']]);
      assert.match(ex[0]!.at(-1)!, /^stub-agent /);
    }
    assert.deepEqual(deleted().filter((n) => n !== name(7)), [name(7, '-intake'), name(7, '-spec')], 'each one-shot is deleted when its exec ends');

    const [up, ...more] = runD();
    assert.equal(more.length, 0, 'one run -d for the job container');
    assert.equal(up![up!.indexOf('--name') + 1], name(7));
    assert.ok(!up!.includes('--env-file'));
    assert.deepEqual([up![up!.indexOf('--network') + 1], up![up!.indexOf('--network') + 2]], [name(7), '--no-dns']);
    assert.deepEqual(up!.slice(-3), [`werk-${repoSlug(root)}`, 'sleep', 'infinity']);
    assert.deepEqual(up!.filter((_, i) => up![i - 1] === '--mount'), [bind(wt), bind(join(root, '.werk', 'state', '7', 'claude')), bind(join(root, '.werk', 'state', '7', 'verify'))], 'a fixture worktree has no git mounts');
    assert.deepEqual(up!.filter((_, i) => up![i - 1] === '-v'), [`${name(7)}-node_modules:${join(wt, 'node_modules')}`]);
    assert.deepEqual(verb('volume', 'create'), [['volume', 'create', `${name(7)}-node_modules`]]);

    assert.deepEqual(verb('network', 'create'), [['network', 'create', '--internal', name(7)]], 'one network per job, shared by every container');
    assert.deepEqual(networks(), [name(7)]);
    for (const c of [...shots, up!]) assert.equal(c[c.indexOf('--network') + 1], name(7));

    const ex = execs();
    const setupCalls = ex.filter((c) => c.at(-1)!.startsWith('echo setup'));
    const envFile = setupCalls[0]![2]!;
    assert.ok(isJobEnv(7, envFile), envFile);
    assert.deepEqual(setupCalls, [['exec', '--env-file', envFile, '-w', wt, name(7), 'sh', '-c', 'echo setup >> "$FIXTURE/setup.log"']]);
    assert.equal(readFileSync(join(fixture, 'setup.log'), 'utf8'), 'setup\n');
    const agents = ex.filter((c) => c.at(-1)!.startsWith('stub-agent ') && c[5] === name(7));
    assert.equal(agents.length, 2, 'build and review');
    for (const c of agents) assert.deepEqual(c.slice(0, 8), ['exec', '--env-file', envFile, '-w', wt, name(7), 'sh', '-c']);
    assert.ok(agents[0]!.at(-1)!.startsWith(`stub-agent '${wt}/.werk-job/build.result.json' `), agents[0]!.at(-1));
    assert.match(agents[1]!.at(-1)!, /review\.code\.result\.json' /);
    assert.ok(journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.equal(ex.length, 6, 'intake, spec, setup, build, the gate command, review');

    // The probe runs once per container and werk process (the gate runs in a process of its own), with no env file, before anything else runs in it.
    assert.deepEqual(probes().map((c) => c[1]), [name(7, '-intake'), name(7, '-spec'), name(7), name(7)]);
    for (const c of probes()) assert.ok(!c.includes('--env-file') && c.includes('1.1.1.1:443') && c.includes('[2606:4700:4700::1111]:443'), c.join(' '));
    const all = calls();
    const at = (pred: (c: string[]) => boolean) => all.findIndex(pred);
    const probeAt = at((c) => isProbe(c) && c[1] === name(7));
    assert.ok(probeAt > at((c) => c[0] === 'run' && c.includes(name(7))));
    assert.ok(probeAt < at((c) => c.at(-1)!.startsWith('echo setup')));
    assert.ok(probeAt < at((c) => c.at(-1)!.startsWith(`stub-agent '${wt}`)));
    assert.equal(deleted().includes(name(7)), false, 'the job container outlives the run');
    assert.deepEqual(verb('network', 'delete'), []);
  });

  it('puts the proxy URL of a live proxy in every env file, and the proxy logs what the container asks for', () => {
    rmSync(root, { recursive: true, force: true });
    const ask = `node -e "const s=require('net').connect(new URL(process.env.HTTPS_PROXY).port,'127.0.0.1');s.write('CONNECT evil.example:443 HTTP/1.1\\\\r\\\\n\\\\r\\\\n');s.on('data',d=>{require('fs').appendFileSync(process.env.FIXTURE+'/proxy.seen',String(d).split('\\\\r')[0]+'\\\\n');s.destroy()})"`;
    setup(sandboxed(ask));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(join(fixture, 'proxy.seen'), 'utf8'), 'HTTP/1.1 403 Forbidden\n', 'the proxy answered on the port of the env file');
    assert.match(readFileSync(state(7, 'proxy.log'), 'utf8'), /^\S+ deny evil\.example:443\n$/);
    const urls = new Set(envs().map((e) => /^HTTPS_PROXY=(.*)$/m.exec(e.content)![1]));
    assert.ok(urls.size >= 1);
    for (const e of envs()) {
      const url = /^HTTPS_PROXY=(http:\/\/127\.0\.0\.1:\d+)$/m.exec(e.content)![1]!;
      for (const k of ['HTTP_PROXY', 'http_proxy', 'https_proxy']) assert.ok(e.content.includes(`\n${k}=${url}\n`), k);
      assert.ok(e.content.includes('\nNO_PROXY=localhost,127.0.0.1,::1\n') && e.content.includes('\nno_proxy=localhost,127.0.0.1,::1\n'));
    }
  });

  const MODEL_RUN = '[run]\nmodel_command = "stub-agent {result_file} {prompt_file} {model}"';
  const modelSandboxed = (run = MODEL_RUN) =>
    sandboxed()
      .replaceAll('agent = "stub"', 'agent = "modeled"')
      .replace('[agents.modeled]\nmodel = "m-x"', '[agents.modeled]\nmodel = "m-x"\nsandbox = "box"')
      .replace('\n[run]\n', '\n') + `\n${run}\n`;
  const stubLines = () => (existsSync(stubLog) ? readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).length : 0);

  describe('a model profile', () => {
    it('with model_command runs in the container, never on the host', () => {
      setup(modelSandboxed());
      addIssue(7);
      const r = werk('run');
      assert.equal(r.code, 0, r.err);
      assert.equal(stage(7), 'ready-to-merge');
      const shots = runRm();
      assert.deepEqual(shots.map((c) => c[c.indexOf('--name') + 1]), [name(7, '-intake'), name(7, '-spec')]);
      const wt = worktree(7);
      const stubs = execs().filter((c) => c.at(-1)!.startsWith('stub-agent '));
      const oneShots = stubs.filter((c) => c[5] !== name(7));
      assert.deepEqual(oneShots.map((c) => c[5]), [name(7, '-intake'), name(7, '-spec')]);
      for (const c of oneShots) {
        assert.deepEqual(c.slice(6, 8), ['sh', '-c']);
        assert.match(c.at(-1)!, /^stub-agent .* m-x$/);
      }
      const agents = stubs.filter((c) => c[5] === name(7));
      assert.equal(agents.length, 2, 'build and review');
      for (const c of agents) assert.deepEqual([c[0], c[3], c[4], c[5], c[6], c[7]], ['exec', '-w', wt, name(7), 'sh', '-c']);
      assert.equal(stubLines(), stubs.length, 'every stub call is a container call');
      assert.match(r.err, /#7 build: started \(model m-x\)/);
    });

    it('without model_command is a usage error: nothing started, no container call', () => {
      setup(modelSandboxed(''));
      addIssue(7);
      const r = werk('run');
      assert.equal(r.code, 2, r.err);
      assert.match(r.err, /profile "modeled" uses a model \("m-x"\); set \[run\] model_command/);
      assert.equal(journal().filter((e) => e.kind === 'started').length, 0);
      assert.equal(stubLines(), 0);
      assert.deepEqual(calls(), []);
    });

    it('runs a model build through container exec with its stream parsed and its usage recorded', () => {
      setup(modelSandboxed(claudeRun()));
      addIssue(7);
      const r = werk('run');
      assert.equal(r.code, 0, r.err);
      assert.equal(stage(7), 'ready-to-merge');
      const agents = execs().filter((c) => c.at(-1)!.startsWith('stub-claude '));
      assert.equal(agents.length, claudeCalls().length, 'every stub-claude call is a container call');
      const build = agents.find((c) => c[5] === name(7) && c.at(-1)!.includes('build.result.json'))!;
      assert.deepEqual([build[0], build[3], build[4], build[5], build[6], build[7]], ['exec', '-w', worktree(7), name(7), 'sh', '-c']);
      assert.match(build.at(-1)!, /^stub-claude --session-id [0-9a-f-]{36} --model m-x --result \S+ --prompt \S+ 'Read `.*` and follow it\. Work in `.*`\.'$/);
      const sid = claudeCalls('build')[0]!.sid;
      assert.deepEqual(journal().filter((e) => e.kind === 'started' && e.stage === 'build').map((e) => (e as { session?: string }).session), [sid]);
      assert.ok(!existsSync(state(7, 'build.log')), 'the live log is not in the job dir');
      assert.match(readFileSync(join(root, '.werk', 'state', 'live', '7', 'build.log'), 'utf8'), /init {2}session [0-9a-f-]{36} model m-x\n[\s\S]*tool {2}Bash echo hi\n[\s\S]*done {2}success in 1\.5s, 3 turns, 120 tokens\n$/);
      const report = journal().find((e) => e.kind === 'report' && e.stage === 'build' && e.valid)!;
      assert.ok(report.kind === 'report' && report.usage?.source === 'stream' && report.usage.tokens === 120);
    });

    it('a stall stop removes the job container, and the job waits for a person', () => {
      setup(modelSandboxed(claudeRun('stall_minutes = 0.01\n')));
      addIssue(7);
      mark('claude-stall');
      const r = werk('run');
      assert.equal(r.code, 0, r.err);
      assert.equal(stage(7), 'needs-human');
      const [stop] = journal().filter((e) => e.kind === 'stopped');
      assert.ok(stop && stop.kind === 'stopped' && stop.why === 'stall' && stop.stage === 'build');
      assert.ok(deleted().includes(name(7)), `the job container is removed: ${JSON.stringify(deleted())}`);
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.match(readFileSync(join(root, '.werk', 'state', 'live', '7', 'build.log'), 'utf8'), /werk {2}stopped: build stalled: no event from the agent for 0\.01 minutes; werk stopped it\n$/);
      assert.match(r.err, /#7 build: stopped \(stall\)/);
    });
  });

  describe('werk agent', () => {
    type Act = { issue: number; stage: string; kind: string; command?: string; cwd: string; reviewer?: string; advisory?: boolean; agent?: { profile: string; sandbox?: string }; prompt_file?: string; result_file?: string; worktree: string | null };
    const actions = (n = 7): Act[] => JSON.parse(werk('--json', 'next', '--only', String(n)).out) as Act[];
    const asJson = (a: Act) => a.command!.replace(/^werk /, 'werk --json ');
    const sh = (a: Act) => {
      const r = spawnSync('sh', ['-c', asJson(a)], { cwd: a.cwd, encoding: 'utf8', env: env() });
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    const spawnAgent = (a: Act) => {
      // The pid of the agent this starts, not of an earlier stage's.
      rmSync(join(fixture, 'claude.pid'), { force: true });
      const child = spawn('sh', ['-c', asJson(a)], { cwd: a.cwd, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
      procs.push(child);
      let out = '';
      let err = '';
      child.stdout!.on('data', (d: Buffer) => (out += d));
      child.stderr!.on('data', (d: Buffer) => (err += d));
      const exited = new Promise<{ code: number | null; out: string; err: string }>((res) => child.on('close', (code) => res({ code, out, err })));
      return { child, exited };
    };
    /** Stands in for a running agent's prompt: sentinel content, a fixed past mtime; returns that mtime. */
    const pinPrompt = (file: string): number => {
      writeFileSync(file, "running agent's prompt\n");
      utimesSync(file, 1_600_000_000, 1_600_000_000);
      return statSync(file).mtimeMs;
    };
    const only = (n: number, stg: string, reviewer?: string): Act => {
      const found = actions(n).filter((a) => a.stage === stg && a.reviewer === reviewer);
      assert.equal(found.length, 1, JSON.stringify(found));
      return found[0]!;
    };
    /** Runs the one action of the stage and returns what it printed. */
    const step = (stg: string, n = 7) => {
      const a = only(n, stg);
      assert.equal(a.kind, 'exec');
      const r = sh(a);
      assert.equal(r.code, 0, r.err);
      return JSON.parse(r.out) as { issue: number; stage: string; waiting_for?: string[] };
    };
    const toBuild = (n = 7) => {
      addIssue(n);
      assert.deepEqual(step('intake', n), { issue: n, stage: 'spec' });
      assert.deepEqual(step('spec', n), { issue: n, stage: 'build' });
    };
    const toReview = (n = 7) => {
      toBuild(n);
      assert.deepEqual(step('build', n), { issue: n, stage: 'gate' });
      assert.equal(werk('gate', String(n)).code, 0);
      assert.equal(stage(n), 'review');
    };
    const UX = '\n[[reviewers]]\nname = "ux"\nagent = "modeled"\nalways = true\n';
    const claudeSandboxed = (extra = '') => modelSandboxed(claudeRun(extra));
    const reports = () => journal().filter((e) => e.kind === 'report') as Extract<JournalEntry, { kind: 'report' }>[];
    const startedE = () => journal().filter((e) => e.kind === 'started') as Extract<JournalEntry, { kind: 'started' }>[];
    const markerFile = (n: number, key: string) => join(root, '.werk', 'state', 'live', String(n), `${key}.pid`);
    const prompt = (a: Act) => readFileSync(a.prompt_file!, 'utf8');
    const gone = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };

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
      assert.match(r.err, /#7 build: started \(model m-x\)/);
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
      assert.match(first.err, /#7 review \(ux\): started \(model m-x\)/);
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
      assert.match(r.err, /#7 build: result rejected, starting again/);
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

    it('refuses without CLAUDE_CODE_OAUTH_TOKEN: exit 1, sandbox box on stderr, nothing journaled as started', () => {
      setup(claudeSandboxed());
      addIssue(7);
      extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
      const a = only(7, 'intake');
      const r = sh(a);
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, /sandbox box: CLAUDE_CODE_OAUTH_TOKEN is not set/);
      assert.match((JSON.parse(r.out) as { error: string }).error, /^sandbox box: CLAUDE_CODE_OAUTH_TOKEN is not set/);
      assert.ok(!journal().some((e) => e.kind === 'started'));
      assert.equal(claudeCalls().length, 0);
      assert.equal(stage(7), 'intake');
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

    /** Holds the job's container start lock from this process, as a sibling `werk agent` mid-start would. */
    const holdStartLock = () => {
      const lock = join(root, '.werk', 'state', '7.start.lock');
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'pid'), `${process.pid}\n`);
      return lock;
    };
    const stopBuild = () => stopped(makeCtx(root, loadConfig(root)), 7, { stage: 'build', why: 'stall', reason: 'stopped by a sibling' });

    it('does not launch a job stopped by another process while it waits on the start lock', async () => {
      setup(claudeSandboxed());
      toBuild();
      rmSync(join(root, 'container.log'), { force: true });
      const lock = holdStartLock();
      const { exited } = spawnAgent(only(7, 'build'));
      await sleepUntil(() => existsSync(markerFile(7, 'build')));
      await new Promise((r) => setTimeout(r, 300));
      await stopBuild();
      rmSync(lock, { recursive: true, force: true });
      const r = await exited;
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'needs-human' });
      assert.equal(runD().length, 0, JSON.stringify(runD()));
      assert.equal(calls().filter((c) => c[0] === 'exec' && c.includes('stub-claude')).length, 0);
      assert.equal(claudeCalls('build').length, 0);
      assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
      assert.ok(!reports().some((e) => e.stage === 'build'));
      assert.ok(!existsSync(markerFile(7, 'build')));
      assert.doesNotMatch(r.err, /sandbox /);
    });

    it('does not rerun a job stopped between an invalid result and the rerun', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('invalid-first');
      mark('claude-slow');
      const a = only(7, 'build');
      const { exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      const lock = holdStartLock();
      await sleepUntil(() => existsSync(a.prompt_file!) && prompt(a).includes('werk rejected your result'));
      await stopBuild();
      rmSync(lock, { recursive: true, force: true });
      const r = await exited;
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'needs-human' });
      assert.equal(claudeCalls('build').length, 1);
      assert.equal(startedE().filter((e) => e.stage === 'build').length, 1);
      assert.deepEqual(reports().filter((e) => e.stage === 'build').map((e) => e.valid), [false]);
      assert.equal(runD().length, 1, JSON.stringify(runD()));
      assert.doesNotMatch(r.err, /sandbox /);
    });

    it('leaves a running agent\'s prompt alone in next, also once the process is gone while the journal says it runs', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('claude-stall');
      const a = only(7, 'build');
      const { child, exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      assert.ok(existsSync(markerFile(7, 'build')), 'a live agent leaves a marker');
      assert.equal(gone(Number(readFileSync(markerFile(7, 'build'), 'utf8'))), false, 'it names a live process');
      appendFileSync(a.prompt_file!, '\nKEEP THIS\n');
      assert.equal(werk('next', '--only', '7').code, 0);
      assert.match(prompt(a), /KEEP THIS/);
      child.kill('SIGTERM');
      const r = await exited;
      assert.equal(r.code, 143, r.err);
      assert.ok(!existsSync(markerFile(7, 'build')));
      // `started` is journaled and no report followed, so the journal says it still runs and next leaves the prompt alone.
      assert.equal(werk('next', '--only', '7').code, 0);
      assert.match(prompt(a), /KEEP THIS/);
    });

    it('refuses a second agent for a running action and leaves the first one\'s marker', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('claude-stall');
      const a = only(7, 'build');
      const { child, exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      const first = readFileSync(markerFile(7, 'build'), 'utf8');
      const calls = claudeCalls('build').length;
      const started = journal().filter((e) => e.kind === 'started').length;
      const r = sh(a);
      assert.equal(r.code, 2, r.err);
      const { error } = JSON.parse(r.out) as { error: string };
      assert.match(error, /already runs in werk agent \(pid \d+\)/);
      assert.ok(error.includes(`pid ${first.trim()}`), error);
      assert.equal(claudeCalls('build').length, calls);
      assert.equal(journal().filter((e) => e.kind === 'started').length, started);
      assert.equal(readFileSync(markerFile(7, 'build'), 'utf8'), first);
      child.kill('SIGTERM');
      assert.equal((await exited).code, 143);
      assert.ok(!existsSync(markerFile(7, 'build')));
    });

    it('exits 2 naming the action when the marker cannot be claimed, and starts nothing', () => {
      setup(claudeSandboxed());
      toBuild();
      const a = only(7, 'build');
      mkdirSync(dirname(markerFile(7, 'build')), { recursive: true });
      symlinkSync(join(root, 'missing'), markerFile(7, 'build'));
      const calls = claudeCalls('build').length;
      const started = journal().filter((e) => e.kind === 'started').length;
      const r = sh(a);
      assert.equal(r.code, 2, r.err);
      const { error } = JSON.parse(r.out) as { error: string };
      assert.match(error, /^#7 build is being claimed by another werk agent at the same moment; nothing started/);
      assert.equal(claudeCalls('build').length, calls);
      assert.equal(journal().filter((e) => e.kind === 'started').length, started);
    });

    it('ignores a marker whose process is gone', () => {
      setup(claudeSandboxed());
      toBuild();
      const a = only(7, 'build');
      mkdirSync(dirname(markerFile(7, 'build')), { recursive: true });
      writeFileSync(markerFile(7, 'build'), '2147483646\n');
      appendFileSync(a.prompt_file!, '\nSTALE\n');
      assert.equal(werk('next', '--only', '7').code, 0);
      assert.doesNotMatch(prompt(a), /STALE/);
      assert.ok(!existsSync(markerFile(7, 'build')), 'cleared');
    });

    it('stops a stalled agent: needs-human, journaled before the job container is removed, exit 0', () => {
      setup(claudeSandboxed('stall_minutes = 0.01\n'));
      toBuild();
      mark('claude-stall');
      const r = sh(only(7, 'build'));
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'needs-human' });
      assert.equal(stage(7), 'needs-human');
      const [stop] = journal().filter((e) => e.kind === 'stopped');
      assert.ok(stop && stop.kind === 'stopped' && stop.why === 'stall' && stop.stage === 'build');
      assert.equal(reports().filter((e) => e.stage === 'build').length, 0);
      assert.ok(deleted().includes(name(7)));
      const deletes = readFileSync(join(root, 'container.log.deletes'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { name: string; stopped: boolean });
      const mine = deletes.filter((d) => d.name === name(7));
      assert.ok(mine.length > 0 && mine.every((d) => d.stopped), `stopped is journaled before the container goes: ${JSON.stringify(mine)}`);
      assert.match(liveLog(7, 'build'), /werk {2}stopped: build stalled/);
      assert.ok(!existsSync(markerFile(7, 'build')));
    });

    it('prints a job that moved on and does nothing more', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('claude-stall');
      const a = only(7, 'build');
      const { exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      // A person drops the job while the agent runs; the agent then finishes (it ends with the container).
      const pid = Number(readFileSync(join(fixture, 'claude.pid'), 'utf8'));
      assert.equal(werk('drop', '7').code, 0);
      process.kill(pid, 'SIGTERM');
      const r = await exited;
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { issue: 7, stage: 'dropped' });
      assert.ok(!journal().some((e) => e.kind === 'report' && e.stage === 'build'));
    });

    it('kills the agent on SIGTERM: exit 143, nothing reported, its one-shot removed', async () => {
      setup(claudeSandboxed());
      addIssue(7);
      mark('claude-hang');
      const a = only(7, 'intake');
      const { child, exited } = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      assert.ok(existsSync(markerFile(7, 'intake')));
      const pid = Number(readFileSync(join(fixture, 'claude.pid'), 'utf8'));
      const envFile = execs().find((c) => c.at(-1)!.includes('stub-claude'))![2]!;
      const port = Number(/^HTTPS_PROXY=http:\/\/127\.0\.0\.1:(\d+)$/m.exec(envs().find((e) => e.file === envFile)!.content)![1]);
      const connects = (): Promise<string> =>
        new Promise((res) => {
          const socket = connect({ host: '127.0.0.1', port });
          socket.once('connect', () => (socket.destroy(), res('connected')));
          socket.once('error', (e: NodeJS.ErrnoException) => res(e.code ?? String(e)));
        });
      assert.equal(await connects(), 'connected', 'the proxy of this process listens');
      child.kill('SIGTERM');
      const r = await exited;
      assert.equal(r.code, 143, r.err);
      assert.equal(r.out, '');
      assert.equal(await connects(), 'ECONNREFUSED', 'no proxy outlives the process');
      assert.ok(!existsSync(envFile), 'its env file is removed');
      assert.ok(!journal().some((e) => e.kind === 'report'));
      assert.ok(gone(pid), 'the agent is gone');
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.ok(deleted().includes(name(7, '-intake')));
      assert.ok(!existsSync(markerFile(7, 'intake')));
    });

    it('removes the job container on an interrupt only when no other live werk agent of the job runs', async () => {
      setup(claudeSandboxed());
      toBuild();
      mark('claude-hang');
      const a = only(7, 'build');
      // A sibling that is alive keeps the container.
      mkdirSync(dirname(markerFile(7, 'review.code')), { recursive: true });
      writeFileSync(markerFile(7, 'review.code'), `${process.pid}\n`);
      const first = spawnAgent(a);
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      first.child.kill('SIGINT');
      assert.equal((await first.exited).code, 130);
      assert.equal(deleted().includes(name(7)), false, 'left to the sibling');
      assert.deepEqual(jobEnvFiles(7), [], 'the interrupted process removed its own env file');
      rmSync(markerFile(7, 'review.code'));
      const second = spawnAgent(only(7, 'build'));
      await sleepUntil(() => existsSync(join(fixture, 'claude.pid')));
      second.child.kill('SIGTERM');
      assert.equal((await second.exited).code, 143);
      assert.ok(deleted().includes(name(7)), 'removed when nobody else needs it');
      assert.deepEqual(jobEnvFiles(7), [], 'no env file of the job container is left');
    });
  });

  it('reuses the container when a review sends the job back to build', () => {
    addIssue(7);
    mark('changes-once');
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(stubCalls('build'), 2);
    assert.equal(stubCalls('review.code'), 2);
    assert.equal(runD().length, 1);
    assert.equal(probes(name(7)).length, 3, 'one probe per container per werk process: the run and a gate process for each build');
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 1);
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('stub-agent ') && c[5] === name(7)).length, 4);
    assert.equal(verb('volume', 'create').length, 1);
    assert.equal(verb('network', 'create').length, 1);
  });

  it('reuses a container that still runs in a later werk run, with a new probe and an env file of its own, without setup', () => {
    addIssue(7);
    mark('changes-once');
    let runs = 0;
    for (let i = 0; i < 15 && stage(7) !== 'ready-to-merge'; i++, runs++) assert.equal(werk('run', '--once').code, 0);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(stubCalls('build'), 2);
    assert.equal(runD().length, 1);
    assert.equal(verb('inspect', name(7)).length >= 3, true, 'each later start looks the container up');
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 1);
    const jobRuns = probes(name(7)).length;
    assert.ok(jobRuns >= 2 && jobRuns <= 2 * runs, `${jobRuns} probes in ${runs} runs`);
    assert.equal(verb('network', 'create').length, 1, 'the network is reused');
    const writes = envs().filter((e) => isJobEnv(7, e.file));
    assert.ok(execs().filter((c) => c.includes(name(7))).every((c) => c.includes('--env-file')) && writes.length >= 2, 'every exec of the job container carries an env file');
    const ports = new Set(writes.map((e) => /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:(\d+)$/m.exec(e.content)![1]));
    assert.ok(ports.size >= 2, `each process's env file names its own proxy port: ${[...ports]}`);
  });

  it('hands the container only the allowed environment, in 0600 files that are gone with the container', () => {
    extraEnv.MY_VAR = 'listed-value';
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed().replace('[sandboxes.box]', '[sandboxes.box]\nenv = ["MY_VAR", "UNSET_ONE"]'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    const all = calls();
    assert.ok(all.length > 5);
    for (const c of all) {
      assert.ok(!c.some((a) => a.includes(TOKEN) || a.includes('ghp_nope') || a.includes('listed-value')), `no secret on argv: ${c.join(' ')}`);
      assert.ok(!c.includes('--ssh'), c.join(' '));
      // Only a repo command's exec passes -e: the blanked token and the WERK_* variables.
      const dash = c.filter((_, i) => c[i - 1] === '-e');
      assert.ok(isProbe(c) || dash.every((a) => a === 'CLAUDE_CODE_OAUTH_TOKEN=' || /^WERK_[A-Z]+=/.test(a)), c.join(' '));
      assert.ok(isProbe(c) || !c.some((a) => /^--env(=|$)/.test(a)), c.join(' '));
    }
    const seen = envs();
    assert.ok(seen.length >= 5);
    for (const e of seen) {
      assert.equal(e.mode, '600');
      assert.equal(e.cmd, 'exec');
      assert.deepEqual(
        e.content.trim().split('\n').map((l) => l.split('=')[0]),
        ['CLAUDE_CODE_OAUTH_TOKEN', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'CLAUDE_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'MY_VAR'],
      );
      assert.ok(e.content.includes(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`));
      assert.ok(e.content.includes('GIT_COMMITTER_EMAIL=ada@example.com\n'));
      assert.ok(e.content.includes(`CLAUDE_CONFIG_DIR=${join(root, '.werk', 'state', '7', 'claude')}\n`));
      assert.ok(e.content.includes('MY_VAR=listed-value\n'));
      assert.ok(!/GH_TOKEN|GITHUB_TOKEN|SSH_AUTH_SOCK|UNSET_ONE/.test(e.content));
    }
    for (const c of all.filter((c) => c[0] === 'run')) assert.ok(!c.includes('--env-file'), c.join(' '));
    for (const c of probes()) assert.ok(!c.includes('--env-file'), c.join(' '));
    for (const c of execs()) assert.ok(c.includes('--env-file'), c.join(' '));
    assert.deepEqual(jobEnvFiles(7), [], 'the job container keeps no env file once its processes end');
    assert.ok(!existsSync(cache(7, 'container.intake.env')) && !existsSync(cache(7, 'container.spec.env')), 'a one-shot removes its own');
    assert.ok(existsSync(state(7, 'claude')));
    assert.ok(envs().length > 0);
    for (const e of envs()) {
      assert.ok(!e.file.startsWith(root), `${e.file} is outside the main checkout`);
      assert.equal(e.mode, '600');
      assert.equal(statSync(dirname(e.file)).mode & 0o777, 0o700);
    }
    noStateEnvs(7);
  });

  it('on SIGTERM during a sandboxed build removes the container, its volume, its network and env file; a later run starts again', async () => {
    addIssue(7);
    mark('sleep');
    const child = spawn(process.execPath, [CLI, '-C', root, 'run'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(child);
    const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    await sleepUntil(() => existsSync(join(fixture, 'build.pid')));
    assert.ok(existsSync(join(fixture, 'build.pid')), 'the build runs in the container');
    assert.equal(jobEnvFiles(7).length, 1);
    child.kill('SIGTERM');
    assert.equal(await exited, 143);
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.deepEqual(jobEnvFiles(7), []);
    noStateEnvs(7);
    assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
    assert.deepEqual(networks(), []);
    assert.equal(stage(7), 'build');

    rmSync(join(fixture, 'sleep'));
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(runD().length, 2, 'the container is created again');
    assert.equal(verb('network', 'create').length, 2, 'and so is the network');
    assert.equal(readFileSync(join(fixture, 'setup.log'), 'utf8'), 'setup\nsetup\n', 'and setup runs again');
  });

  it('removes the container, volume and network when the job merges, before the worktree', () => {
    addIssue(7);
    assert.equal(werk('run').code, 0);
    assert.ok(!deleted().includes(name(7)));
    assert.deepEqual(verb('network', 'delete'), []);
    const prs = join(fixture, 'prs');
    const p = join(prs, readdirSync(prs)[0]!);
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), state: 'merged' }));
    assert.equal(werk('next').code, 0);
    assert.equal(stage(7), 'done');
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.deepEqual(networks(), []);
    assert.deepEqual(jobEnvFiles(7), []);
    const order = calls().map((c) => c.join(' '));
    const last = (pre: string) => order.map((l, i) => (l.startsWith(pre) ? i : -1)).filter((i) => i >= 0).at(-1)!;
    assert.ok(last(`delete --force ${name(7)}`) < last('volume delete') && last('volume delete') < last('network delete'), 'container, volume, network');
    const effects = journal().flatMap((e) => (e.kind === 'effect' ? [e.effect] : []));
    assert.ok(effects.indexOf('remove-sandbox') >= 0 && effects.indexOf('remove-sandbox') < effects.indexOf('remove-worktree'), effects.join(','));
  });

  it('werk drop removes the container, volume and network; --dry-run only lists the step', () => {
    addIssue(7);
    assert.equal(werk('run').code, 0);
    const before = calls().length;
    const dry = werk('--json', 'drop', '7', '--dry-run');
    assert.equal(dry.code, 0, dry.err);
    const steps = (JSON.parse(dry.out) as { steps: string[] }).steps;
    assert.equal(steps[0], `remove container ${name(7)}`);
    assert.equal(calls().length, before);
    writeFileSync(state(7, 'container.env'), 'old');
    const r = werk('drop', '7');
    assert.equal(r.code, 0, r.err);
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.equal(stage(7), undefined);
    assert.ok(!existsSync(state(7, 'container.env')), 'the legacy env file is gone');
    assert.ok(!existsSync(dirname(cache(7, 'x'))), 'the env files and their empty folder are gone');
  });

  for (const dir of ['claude', 'verify']) it(`refuses a build whose ${dir} dir is a symlink, mounting nothing`, () => {
    const outside = mkdtempSync(join(tmpdir(), 'werk-outside-'));
    try {
      addIssue(7);
      writeFileSync(join(fixture, `link-${dir}`), outside);
      const r = werk('run');
      assert.equal(r.code, 1, r.err);
      assert.ok(r.err.includes(`#7 build: sandbox box: ${state(7, dir)} is not a directory owned by you`), r.err);
      assert.equal(runD().length, 0);
      assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.deepEqual(networks(), []);
      assert.deepEqual(readdirSync(outside), []);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  for (const dir of ['claude', 'verify']) it(`refuses a build whose ${dir} dir is swapped while the container starts, removing the container`, () => {
    const outside = mkdtempSync(join(tmpdir(), 'werk-outside-'));
    try {
      addIssue(7);
      extraEnv.FAKE_RUN_SWAP = state(7, dir);
      extraEnv.FAKE_RUN_OUTSIDE = outside;
      const r = werk('run');
      assert.equal(r.code, 1, r.err);
      assert.ok(r.err.includes(`#7 build: sandbox box: ${state(7, dir)} changed while the container started`), r.err);
      assert.equal(runD().length, 1);
      assert.ok(calls().some((c) => c[0] === 'delete' && c.includes('--force') && c.includes(name(7))));
      assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
      assert.deepEqual(networks(), []);
      assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
      assert.deepEqual(readdirSync(outside), []);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('aborts when the probe connects to the internet directly, naming apple/container#2062, and leaves nothing behind', () => {
    refusedWith('open', /network probe connected to 1\.1\.1\.1:443 directly; the network is not isolated \(apple\/container#2062\)/);
  });

  it('aborts when the probe prints garbage, with network probe failed', () => {
    refusedWith('garbage', /#7 intake: sandbox box: network probe failed: unexpected output "not json at all"/);
  });

  it('aborts a job container whose probe fails: container, volume, network and env file are gone, the build never starts', () => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed().replace('[agents.stub]', '[agents.plain]\ncommand = "stub-agent {result_file} {prompt_file}"\n[agents.stub]').replace('[stages.intake]\nagent = "stub"', '[stages.intake]\nagent = "plain"').replace('[stages.spec]\nagent = "stub"', '[stages.spec]\nagent = "plain"'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    extraEnv.FAKE_PROBE = 'open';
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /#7 build: sandbox box: network probe connected to 1\.1\.1\.1:443 directly/);
    assert.equal(stubCalls('build'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
    assert.deepEqual(networks(), []);
    assert.deepEqual(jobEnvFiles(7), []);
    assert.equal(verb('volume', 'delete').length, 1);
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 0, 'setup never ran');
  });

  it('runs on and warns once per job when host ports answered the probe', () => {
    extraEnv.FAKE_PROBE = 'host-open';
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const line = 'werk: warning: #7: host ports are reachable from the sandbox (services listening on 0.0.0.0); see README "Network"';
    assert.equal(r.err.split('\n').filter((l) => l === line).length, 1);
    assert.ok(readFileSync(state(7, 'intake.run.log'), 'utf8').includes(`${line}\n`));
  });

  it('names the host listeners in the host-port warning', () => {
    extraEnv.FAKE_PROBE = 'host-open';
    extraEnv.FAKE_LSOF = 'p501\\ncnode\\nn*:5173\\np502\\ncpostgres\\nn*:5432\\nn[::]:5432\\np503\\ncredis-server\\nn127.0.0.1:6379\\n';
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    const line = 'werk: warning: #7: host ports are reachable from the sandbox; listening on all interfaces: node:5173, postgres:5432; bind them to 127.0.0.1, see README "Network"';
    assert.equal(r.err.split('\n').filter((l) => l === line).length, 1);
    assert.ok(readFileSync(state(7, 'intake.run.log'), 'utf8').includes(`${line}\n`));
  });

  it('prints no host-port warning when the probe finds none', () => {
    addIssue(7);
    assert.doesNotMatch(werk('run').err, /host ports are reachable/);
  });

  it('refuses a network of that name that is not internal', () => {
    mkdirSync(join(fixture, 'container', 'networks'), { recursive: true });
    writeFileSync(join(fixture, 'container', 'networks', name(7)), 'nat');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.ok(r.err.includes(`could not create network ${name(7)}: it exists but is not an internal (hostOnly) network (mode nat)`), r.err);
    assert.ok(!journal().some((e) => e.kind === 'started'));
    assert.equal(calls().filter((c) => c[0] === 'run').length, 0);
    assert.deepEqual(verb('network', 'delete'), []);
    assert.ok(networks().includes(name(7)));
    assert.equal(readFileSync(join(fixture, 'container', 'networks', name(7)), 'utf8'), 'nat');
  });

  it('leaves a network that is not internal alone when the job container is refused', () => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed().replace('[agents.stub]', '[agents.plain]\ncommand = "stub-agent {result_file} {prompt_file}"\n[agents.stub]').replace('[stages.intake]\nagent = "stub"', '[stages.intake]\nagent = "plain"').replace('[stages.spec]\nagent = "stub"', '[stages.spec]\nagent = "plain"'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    mkdirSync(join(fixture, 'container', 'networks'), { recursive: true });
    writeFileSync(join(fixture, 'container', 'networks', name(7)), 'nat');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1, r.err);
    assert.ok(r.err.includes(`could not create network ${name(7)}: it exists but is not an internal (hostOnly) network (mode nat)`), r.err);
    assert.equal(stubCalls('build'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.deepEqual(verb('network', 'delete'), []);
    assert.ok(networks().includes(name(7)));
    assert.ok(!existsSync(state(7, 'container.env')));
  });

  it('refuses the action when the network cannot be created, before any volume or container', () => {
    extraEnv.FAKE_NET = 'fail';
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.ok(r.err.includes(`#7 intake: sandbox box: could not create network ${name(7)}: boom: cannot create network`), r.err);
    assert.ok(!journal().some((e) => e.kind === 'started'));
    assert.equal(calls().filter((c) => c[0] === 'run' || c[0] === 'volume').length, 0);
  });

  it('refuses without CLAUDE_CODE_OAUTH_TOKEN: nothing starts, nothing is journaled as started, exit 1', () => {
    addIssue(7);
    extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.match(r.err, /#7 intake: sandbox box: CLAUDE_CODE_OAUTH_TOKEN is not set/);
    assert.equal(stubCalls('intake'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started'));
    assert.equal(calls().length, 0);
    assert.equal(stage(7), 'intake');
  });

  it('refuses without a git identity', () => {
    addIssue(7);
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n');
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.match(r.err, /#7 intake: sandbox box: git user\.email is not set/);
    assert.ok(!journal().some((e) => e.kind === 'started'));
  });

  it('refuses when container is not on PATH', () => {
    addIssue(7);
    mkdirSync(join(root, 'empty'));
    extraEnv.PATH = `${join(root, 'empty')}:/usr/bin:/bin`;
    rmSync(join(root, 'bin', 'container'));
    const r = werk('run');
    assert.equal(r.code, 1);
    assert.match(r.err, /#7 intake: sandbox box: container is not on PATH/);
  });

  it('removes the container, volume and env file when setup fails, and refuses the action naming the log', () => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed('echo broke; exit 3'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 1);
    const log = state(7, 'build.run.log');
    assert.ok(r.err.includes(`#7 build: sandbox box: setup failed (exit 3), see ${log}`), r.err);
    assert.match(readFileSync(log, 'utf8'), /broke/);
    assert.equal(stubCalls('build'), 0);
    assert.ok(!journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.deepEqual(jobEnvFiles(7), []);
    assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
    assert.deepEqual(networks(), []);
  });

  // ── repo commands of a sandboxed job run through `container exec` ────────

  const IN_BOX = 'test "$IN_CONTAINER" = 1';
  const GATE = `${IN_BOX} && echo "$WERK_ISSUE:[$CLAUDE_CODE_OAUTH_TOKEN]" >> "$FIXTURE/gate.calls"`;
  /** A sandboxed project whose gate command only passes inside the fake container. */
  const resetup = (cfg: string) => {
    rmSync(root, { recursive: true, force: true });
    setup(cfg.replace('command = "test ! -e fail"', `command = '${GATE}'`));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  };
  const content = (f: string) => readFileSync(join(fixture, f), 'utf8');
  const tokenBlankedAfterEnvFile = (command: string) => assert.ok(execs().filter((c) => c.at(-1) === command).every((c) => c.includes('--env-file') && c.indexOf('-e') > c.indexOf('--env-file')), 'the blanked token comes after the env file');
  /** Takes issue `n` through intake, spec and build to the gate without running anything. */
  function toGate(n: number) {
    addIssue(n);
    const results = [
      { verdict: 'accept', type: 'feature', slug: 'thing', risk: 'low', flags: [] },
      { spec_markdown: '# Spec' },
      { verdict: 'done', pr_title: 'T', pr_body: 'B.' },
    ];
    for (const result of results) {
      const [a] = JSON.parse(werk('--json', 'next', '--only', String(n)).out) as { result_file: string }[];
      writeFileSync(a!.result_file, JSON.stringify(result));
      assert.equal(werk('report', String(n)).code, 0);
    }
    assert.equal(stage(n), 'gate');
  }

  it('runs the gate command in the job container with the token blanked, never on the host', () => {
    resetup(sandboxed());
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(content('gate.calls'), '7:[]\n');
    const [gate] = execs().filter((c) => c.at(-1) === GATE);
    assert.ok(isJobEnv(7, gate![2]!), gate!.join(' '));
    assert.deepEqual(execs().filter((c) => c.at(-1) === GATE), [['exec', '--env-file', gate![2]!, '-e', 'CLAUDE_CODE_OAUTH_TOKEN=', '-e', 'WERK_ISSUE=7', '-w', worktree(7), name(7), 'timeout', '-k', '10', '10', 'sh', '-c', GATE]]);
    tokenBlankedAfterEnvFile(GATE);
    assert.equal(runD().length, 1, 'werk run starts the container once for the gate action and the agents');
  });

  it('runs a check reviewer in the job container with WERK_REVIEWER', () => {
    const CHECK = `${IN_BOX} && echo "$WERK_ISSUE:$WERK_REVIEWER:[$CLAUDE_CODE_OAUTH_TOKEN]" >> "$FIXTURE/check.calls"`;
    resetup(`${sandboxed()}\n[[reviewers]]\nname = "size"\ncheck = '${CHECK}'\nalways = true\n`);
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    assert.equal(content('check.calls'), '7:size:[]\n');
    const [check] = execs().filter((c) => c.at(-1) === CHECK);
    assert.ok(isJobEnv(7, check![2]!), check!.join(' '));
    assert.deepEqual(execs().filter((c) => c.at(-1) === CHECK), [['exec', '--env-file', check![2]!, '-e', 'CLAUDE_CODE_OAUTH_TOKEN=', '-e', 'WERK_ISSUE=7', '-e', 'WERK_REVIEWER=size', '-w', worktree(7), name(7), 'timeout', '-k', '10', '10', 'sh', '-c', CHECK]]);
    tokenBlankedAfterEnvFile(CHECK);
  });

  const verifyFixture = () => {
    mkdirSync(join(fixture, 'changed'));
    mkdirSync(join(fixture, 'added-ranges'));
    writeFileSync(join(fixture, 'changed', '7.status'), 'A test/new.test.ts\nM src/app.ts\n');
    writeFileSync(join(fixture, 'added-ranges', '7.txt'), 'src/app.ts:10-20\n');
    writeFileSync(join(fixture, 'mutation-out.json'), JSON.stringify({ mutants: 3, survived: [] }));
  };
  const REPRO = `echo "$WERK_VERIFY:$PWD:[$CLAUDE_CODE_OAUTH_TOKEN]" >> "$FIXTURE/repro.calls"; ${IN_BOX} && exit 1; exit 0`;
  const MUTATION = `${IN_BOX} && echo "$WERK_VERIFY:$PWD" >> "$FIXTURE/mutation.calls" && cp "$FIXTURE/mutation-out.json" {out} && cp {ranges} "$FIXTURE/ranges.copy"`;

  it('runs the reproduction and mutation commands in the container, in the verify dir', () => {
    resetup(`${sandboxed()}\n[verify]\nrepro = '${REPRO}'\nmutation = '${MUTATION}'\n`);
    verifyFixture();
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stage(7), 'ready-to-merge');
    const verify = join(root, '.werk', 'state', '7', 'verify');
    assert.match(content('repro.calls'), /^repro:.*\/\.werk\/state\/7\/verify\/7:\[\]\n$/, 'the checkout is under the verify dir; no token');
    assert.match(content('mutation.calls'), /^mutation:.*\/\.werk\/state\/7\/verify\/7\n$/);
    assert.equal(content('ranges.copy'), 'src/app.ts:10-20\n');
    assert.ok(existsSync(join(verify, 'mutation.json')), '{out} points into the verify dir');
    const [repro] = execs().filter((c) => c.at(-1) === REPRO);
    const [mut] = execs().filter((c) => c.at(-1)!.startsWith(`${IN_BOX} && echo "$WERK_VERIFY`));
    assert.ok(repro!.includes('WERK_VERIFY=repro') && repro![repro!.indexOf('-w') + 1]!.startsWith(`${verify}/`));
    assert.ok(mut!.includes('WERK_VERIFY=mutation') && mut![mut!.indexOf('-w') + 1]!.startsWith(`${verify}/`));
    assert.ok(mut!.at(-1)!.includes(`${verify}/mutation.json`) && mut!.at(-1)!.includes(`${verify}/mutation-ranges.txt`));
    assert.equal(execs().filter((c) => c[1] === name(7) && c[2] === 'test' && c[3] === '-d').length, 2, 'the checkout is probed before each command');
    assert.deepEqual(journal().filter((e) => e.kind === 'repro').map((e) => e.kind === 'repro' && e.reproduced), [true]);
    assert.ok(journal().some((e) => e.kind === 'mutation' && e.mutants === 3 && !e.error));
  });

  it('errors, and never reads a missing checkout as a reproduced failure, when the container predates the verify mount', () => {
    resetup(`${sandboxed()}\n[verify]\nrepro = 'exit 1'\n`);
    verifyFixture();
    toGate(7);
    mkdirSync(join(fixture, 'container', 'containers'), { recursive: true });
    writeFileSync(join(fixture, 'container', 'containers', name(7)), JSON.stringify({ status: 'running', env: '', hide: true }));
    const g = werk('--json', 'gate', '7');
    assert.equal(g.code, 1);
    assert.match((JSON.parse(g.out) as { error: string }).error, new RegExp(`container ${name(7)} cannot see .*container delete --force ${name(7)}.*run the gate again`));
    assert.ok(!journal().some((e) => e.kind === 'repro'));
    assert.deepEqual(readdirSync(join(root, '.werk', 'state', '7', 'verify')), [], 'the base checkout is removed');
  });

  for (const check of ['repro', 'mutation'] as const) it(`a verify dir planted as a symlink under a running container fails the ${check === 'repro' ? 'reproduction check' : 'mutation run'}, writing nothing through it`, () => {
    resetup(`${sandboxed()}\n[verify]\n${check} = '${check === 'repro' ? REPRO : MUTATION}'\n`);
    verifyFixture();
    toGate(7);
    mkdirSync(join(fixture, 'container', 'containers'), { recursive: true });
    writeFileSync(join(fixture, 'container', 'containers', name(7)), JSON.stringify({ status: 'running', env: '' }));
    const outside = mkdtempSync(join(tmpdir(), 'werk-outside-'));
    try {
      rmSync(state(7, 'verify'), { recursive: true, force: true });
      symlinkSync(outside, state(7, 'verify'));
      const g = werk('--json', 'gate', '7');
      const out = JSON.parse(g.out) as { repro?: string; mutation?: string };
      assert.equal(runD().length, 0, 'the running container is reused');
      if (check === 'repro') {
        const e = journal().filter((j) => j.kind === 'repro');
        assert.equal(e.length, 1);
        assert.ok(e[0]!.kind === 'repro' && !e[0]!.reproduced);
        const reason = e[0]!.kind === 'repro' ? e[0]!.reason : undefined;
        assert.match(reason ?? '', /^could not prepare the verify dir: .*is not a directory owned by you/);
        assert.equal(out.repro, reason);
        assert.ok(!existsSync(join(fixture, 'repro.calls')), 'the repro command never ran');
      } else {
        const e = journal().filter((j) => j.kind === 'mutation');
        assert.equal(e.length, 1);
        assert.ok(e[0]!.kind === 'mutation' && e[0]!.mutants === 0 && e[0]!.survived.length === 0);
        const error = e[0]!.kind === 'mutation' ? e[0]!.error : undefined;
        assert.match(error ?? '', /^mutation run could not prepare \.werk\/state\/7\/verify: .*is not a directory owned by you/);
        assert.equal(out.mutation, error);
        assert.ok(!existsSync(join(fixture, 'mutation.calls')), 'the mutation command never ran');
      }
      assert.deepEqual(readdirSync(outside), [], 'nothing is written through the link');
      assert.ok(lstatSync(state(7, 'verify')).isSymbolicLink(), 'the link is neither followed nor replaced');
      assert.notEqual(stage(7), 'review');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('starts the job container for `werk gate` when there is none, then runs the gate through exec', () => {
    resetup(sandboxed());
    toGate(7);
    assert.equal(runD().length, 0);
    const g = werk('--json', 'gate', '7');
    assert.equal(g.code, 0, g.err);
    assert.equal(runD().length, 1);
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 1, 'setup ran');
    assert.ok(existsSync(state(7, 'verify')));
    assert.equal(content('gate.calls'), '7:[]\n');
    assert.equal(stage(7), 'review');
  });

  describe('a running job container', () => {
    const withCheck = () => {
      resetup(`${sandboxed()}\n[[reviewers]]\nname = "size"\ncheck = 'test "$IN_CONTAINER" = 1 && echo "$WERK_REVIEWER" >> "$FIXTURE/check.calls"'\nalways = true\n`);
      toGate(7);
      assert.equal(werk('gate', '7').code, 0);
      assert.equal(runD().length, 1);
      assert.deepEqual(jobEnvFiles(7), [], 'the gate process removed its own file');
      mkdirSync(dirname(cache(7, 'x')), { recursive: true });
    };

    it('gets a proxy and env file of its own for a werk check: no second start, another process\'s file untouched, its own gone after', () => {
      withCheck();
      const other = cache(7, `container.${process.pid}.env`);
      writeFileSync(other, 'HTTP_PROXY=http://127.0.0.1:1\nMARK=1\n');
      const probesBefore = probes(name(7)).length;
      const c = werk('check', '7', '--reviewer', 'size');
      assert.equal(c.code, 0, c.err);
      assert.equal(runD().length, 1);
      assert.equal(probes(name(7)).length, probesBefore + 1, 'the check probes the container itself');
      const own = execs().filter((x) => x.at(-1)!.includes('WERK_REVIEWER'))[0]!;
      assert.ok(isJobEnv(7, own[2]!) && own[2] !== other, own.join(' '));
      assert.equal(readFileSync(other, 'utf8'), 'HTTP_PROXY=http://127.0.0.1:1\nMARK=1\n');
      assert.deepEqual(jobEnvFiles(7), [basename(other)], 'the check removed its own file');
      assert.equal(content('check.calls'), 'size\n');
    });

    it('whose env file belongs to a dead process gets a proxy and env file of its own, and the next start removes the stale file', () => {
      withCheck();
      const dead = spawnSync('true');
      const stale = cache(7, `container.${dead.pid}.env`);
      writeFileSync(stale, 'HTTP_PROXY=http://127.0.0.1:1\nMARK=1\n');
      const c = werk('check', '7', '--reviewer', 'size');
      assert.equal(c.code, 0, c.err);
      assert.equal(runD().length, 1, 'the container is not created again');
      const own = execs().filter((x) => x.at(-1)!.includes('WERK_REVIEWER'))[0]!;
      const env = envs().filter((e) => e.file === own[2]).at(-1)!.content;
      assert.ok(!env.includes('MARK=1'));
      assert.match(env, /^HTTP_PROXY=http:\/\/[^:]+:\d+$/m);
      assert.ok(!existsSync(stale), 'a file of a process that no longer runs is removed');
      assert.equal(content('check.calls'), 'size\n');
    });
  });

  it('refuses `werk gate` when the container cannot start: error, no journal entry, no attempt, gate never ran', () => {
    resetup(sandboxed());
    toGate(7);
    extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
    const g = werk('--json', 'gate', '7');
    assert.notEqual(g.code, 0);
    assert.match((JSON.parse(g.out) as { error: string }).error, /^sandbox box: CLAUDE_CODE_OAUTH_TOKEN is not set/);
    assert.ok(!journal().some((e) => e.kind === 'gate' || (e.kind === 'started' && e.stage === 'gate')));
    assert.equal(stage(7), 'gate');
    assert.equal((JSON.parse(werk('--json', 'status').out) as { counters: { gate_attempts: number } }[])[0]!.counters.gate_attempts, 0);
    assert.ok(!existsSync(join(fixture, 'gate.calls')));
    assert.deepEqual(calls().filter((c) => c[0] !== 'inspect'), [], 'nothing started, nothing ran');
  });

  it('refuses `werk check` the same way', () => {
    resetup(`${sandboxed()}\n[[reviewers]]\nname = "size"\ncheck = 'echo hi'\nalways = true\n`);
    toGate(7);
    assert.equal(werk('gate', '7').code, 0);
    extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
    rmSync(join(fixture, 'container'), { recursive: true, force: true });
    const c = werk('check', '7', '--reviewer', 'size');
    assert.equal(c.code, 1);
    assert.match(c.err, /werk: sandbox box: CLAUDE_CODE_OAUTH_TOKEN is not set/);
    assert.ok(!journal().some((e) => e.kind === 'check'));
  });

  it('times out a sandboxed gate like a host one', () => {
    resetup(sandboxed());
    const cfg = join(root, '.werk', 'config.toml');
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(`command = '${GATE}'\ntimeout = "10s"`, 'command = "sleep 30"\ntimeout = "1s"'));
    toGate(7);
    const g = werk('--json', 'gate', '7');
    assert.equal(g.code, 1);
    const gate = journal().find((e) => e.kind === 'gate');
    assert.ok(gate && gate.kind === 'gate' && gate.timed_out === true && !gate.pass);
    assert.match(readFileSync(state(7, 'gate.log'), 'utf8'), /\[werk\] gate timed out after 1s\n$/);
  });

  it('makes no container call for a profile without a sandbox', () => {
    rmSync(root, { recursive: true, force: true });
    setup(sandboxed().replace('[stages.spec]\nagent = "stub"', '[agents.plain]\ncommand = "stub-agent {result_file} {prompt_file}"\n[stages.spec]\nagent = "plain"'));
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n');
    extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.equal(stubCalls('spec'), 1);
    assert.ok(!calls().some((c) => c.includes(name(7, '-spec'))), 'the plain spec ran on the host');
    assert.equal(runRm().length, 1, 'only intake ran in a one-shot');
  });

  it('with no sandbox configured never calls container', () => {
    rmSync(root, { recursive: true, force: true });
    setup();
    addIssue(7);
    assert.equal(werk('run').code, 0);
    assert.equal(calls().length, 0);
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
    assert.match(r.err, /#7 build: started \(model m-x\)/);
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
    assert.match(r.err, /#7 build: result rejected, starting again/);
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
    assert.match(r.err, /#7 build: stopped \(stall\): build stalled: no event from the agent for 0\.01 minutes; werk stopped it; now needs-human/);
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
    assert.match(r.stdout, /^\s+run \[--only <issue>\] \[--once\]\s+\S/m);
  });
});
