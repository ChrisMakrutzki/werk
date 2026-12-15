// `werk run` against a fixture source, with a stub command profile standing in for every agent.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { repoSlug } from '../src/config.js';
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
  spec)
    for d in claude verify; do
      if [ -e "$FIXTURE/link-$d" ]; then rm -rf "$(dirname "$result")/$d"; ln -s "$(cat "$FIXTURE/link-$d")" "$(dirname "$result")/$d"; fi
    done
    echo '{"spec_markdown":"# Spec"}' > "$result" ;;
  build)
    # A marker file holding an issue number applies only to that issue's build.
    scoped() { [ ! -s "$FIXTURE/$1" ] || echo "$result" | grep -q "#$(cat "$FIXTURE/$1")/"; }
    if [ -e "$FIXTURE/swap-prompt" ] && scoped swap-prompt; then rm -f "$prompt"; ln -s "$FIXTURE/victim" "$prompt"; fi
    if { [ -e "$FIXTURE/always-invalid" ] && scoped always-invalid; } || { [ -e "$FIXTURE/invalid-first" ] && ! grep -q 'werk rejected your result' "$prompt"; }; then
      echo '{"verdict":"done"}' > "$result"
    else
      echo '{"verdict":"done","pr_title":"Add thing","pr_body":"It adds the thing."}' > "$result"
    fi ;;
  review.code)
    if [ -e "$FIXTURE/changes-once" ]; then
      rm "$FIXTURE/changes-once"
      echo '{"verdict":"changes","findings":[{"file":"src/a.ts","line":4,"severity":"must","summary":"fix it"}]}' > "$result"
    elif [ -e "$FIXTURE/should-finding" ]; then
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
if (group === 'host') {
  const sandbox = marker('pal-no-sandbox-status') ? undefined : { available: !marker('pal-sandbox-unavailable'), configured: marker('pal-sandbox-configured') };
  ok({ host: 'rex', session: null, ...(sandbox ? { sandbox } : {}) });
}
if (group !== 'agent') out({ ok: false, error: 'unknown ' + group }, 1);
if (cmd === 'list') {
  const agents = fs.readdirSync(dir).map((f) => load(f.replace('.json', '')));
  const want = flag('--label');
  const mine = agents.filter((a) => a.dir === flag('--dir') && (!want || a.label.endsWith(want)));
  for (const a of mine) {
    if (a.needs_you) { a.polls = (a.polls || 0) + 1; const report = { ...a }; if (a.polls > 2) a.needs_you = false; save(a); Object.assign(a, report); }
  }
  while (marker('pal-block-list')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  ok(mine.map(({ id, label, dir, status, needs_you, claude_dir }) => ({ id, label, dir, status, needs_you: !!needs_you, ...(claude_dir !== undefined ? { claude_dir } : {}) })));
}
if (cmd === 'start') {
  const git = {};
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) if (process.env[k] !== undefined) git[k] = process.env[k];
  fs.appendFileSync(process.env.PAL_LOG + '.env', JSON.stringify(git) + '\\n');
  const id = 'ag' + (fs.readdirSync(dir).length + 1);
  const a = { id, label: 'space / ' + flag('--label'), dir: cwd, status: 'idle', needs_you: false };
  if (marker('pal-claude-dir')) a.claude_dir = path.join(F, 'pal-claude', id);
  if (marker('pal-claude-dir-relative')) a.claude_dir = 'pal-claude/' + id;
  save(a);
  writeResult(a);
  ok({ id, ...(a.claude_dir !== undefined ? { claude_dir: a.claude_dir } : {}) });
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
    const transcript = (dir, name, tokens) => {
      const project = path.join(dir, 'projects', a.dir.replace(/[^a-zA-Z0-9]/g, '-'));
      fs.mkdirSync(project, { recursive: true });
      const line = { type: 'assistant', timestamp: new Date().toISOString(), message: { id: name + '-' + id + '-' + Date.now(), usage: { input_tokens: tokens, output_tokens: 40 } } };
      fs.writeFileSync(path.join(project, name + '.jsonl'), JSON.stringify(line) + '\\n');
    };
    if (a.claude_dir && path.isAbsolute(a.claude_dir)) transcript(a.claude_dir, 's1', 300);
    if (marker('pal-decoys')) for (const d of [process.env.CLAUDE_CONFIG_DIR, path.join(path.dirname(F), '.werk', 'state', '7', 'claude')]) transcript(d, 'x', 9000);
    ok({ id, status: 'idle', needs_you: false });
  };
  wait();
} else if (cmd !== 'send' && cmd !== 'read') out({ ok: false, error: 'unknown ' + cmd }, 1);
`;

/** A fake Apple `container`: logs argv as JSON lines, copies each env file it is given (mode and content), keeps containers, volumes and networks under $FIXTURE/container, and runs `sh -c <command>` on the host for `exec` (with the proxy variable of its env file). Its networks inspect as gateway 127.0.0.1 in 127.0.0.0/8; the probe (`exec <name> node -e`) answers from $FAKE_PROBE: blocked (default), open, garbage or host-open; FAKE_NET=fail makes `network create` fail; FAKE_RUN_SWAP=<path> makes a job container's `run` replace that path with a symlink to $FAKE_RUN_OUTSIDE. */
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
} else if (cmd === 'delete') fs.rmSync(box(args[args.length - 1]), { force: true });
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
  writeFileSync(join(root, 'bin', 'container.js'), FAKE_CONTAINER);
  writeFileSync(join(root, 'bin', 'container'), `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'bin', 'container.js')}" "$@"\n`);
  chmodSync(join(root, 'bin', 'container'), 0o755);
  writeFileSync(join(root, 'bin', 'pal'), `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'bin', 'pal.js')}" "$@"\n`);
  chmodSync(join(root, 'bin', 'pal'), 0o755);
  chmodSync(join(root, 'bin', 'werk'), 0o755);
  chmodSync(join(root, 'bin', 'stub-agent'), 0o755);
}

/** Extra variables for the next werk processes; reset after each test. */
let extraEnv: Record<string, string> = {};
const env = () => ({ ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(root, 'claude'), STUB_LOG: stubLog, FIXTURE: fixture, PAL_LOG: palLog, CONTAINER_LOG: join(root, 'container.log'), XDG_CACHE_HOME: cacheRoot, WERK_PAL_POLL_MS: '50', ...extraEnv });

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

let cacheRoot: string;
/** A job's env file of the fake cache dir every test runs with (`XDG_CACHE_HOME`). */
const cache = (n: number, f: string) => join(cacheRoot, 'werk', repoSlug(root), String(n), f);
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
    assert.equal(stage(7), 'build');
    assert.notEqual(stage(8), 'build');
    // The summary still printed.
    assert.match(r.out, /^#7 build/m);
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

  it("describes a pal-sandbox entry as governed by pal's [sandbox]", () => {
    const at = '2026-01-01T10:00:00Z';
    assert.match(describeEntry({ at, issue: 7, kind: 'pal-sandbox', stage: 'build', sandbox: 'box' }), /#7  build sandboxed by pal's \[sandbox\]; profile sandbox "box" only requires it, \[sandboxes\.box\] runs its gate and checks$/);
    assert.match(describeEntry({ at, issue: 7, kind: 'pal-sandbox', stage: 'build' }), /#7  build sandboxed by pal's \[sandbox\] \(the profile has no sandbox\)$/);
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

    const envFile = cache(7, 'container.env');
    const ex = execs();
    const setupCalls = ex.filter((c) => c.at(-1)!.startsWith('echo setup'));
    assert.deepEqual(setupCalls, [['exec', '--env-file', envFile, '-w', wt, name(7), 'sh', '-c', 'echo setup >> "$FIXTURE/setup.log"']]);
    assert.equal(readFileSync(join(fixture, 'setup.log'), 'utf8'), 'setup\n');
    const agents = ex.filter((c) => c.at(-1)!.startsWith('stub-agent ') && c[5] === name(7));
    assert.equal(agents.length, 2, 'build and review');
    for (const c of agents) assert.deepEqual(c.slice(0, 8), ['exec', '--env-file', envFile, '-w', wt, name(7), 'sh', '-c']);
    assert.ok(agents[0]!.at(-1)!.startsWith(`stub-agent '${wt}/.werk-job/build.result.json' `), agents[0]!.at(-1));
    assert.match(agents[1]!.at(-1)!, /review\.code\.result\.json' /);
    assert.ok(journal().some((e) => e.kind === 'started' && e.stage === 'build'));
    assert.equal(ex.length, 6, 'intake, spec, setup, build, the gate command, review');

    // The probe runs once per container, with no env file, before anything else runs in it.
    assert.deepEqual(probes().map((c) => c[1]), [name(7, '-intake'), name(7, '-spec'), name(7)]);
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

  describe('a model profile', () => {
    const MODEL_RUN = '[run]\nmodel_command = "stub-agent {result_file} {prompt_file} {model}"';
    const modelSandboxed = (run = MODEL_RUN) =>
      sandboxed()
        .replaceAll('agent = "stub"', 'agent = "modeled"')
        .replace('[agents.modeled]\nmodel = "m-x"', '[agents.modeled]\nmodel = "m-x"\nsandbox = "box"')
        .replace('\n[run]\n', '\n') + `\n${run}\n`;
    const stubLines = () => (existsSync(stubLog) ? readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).length : 0);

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

    describe('under the pal runner', () => {
      /** A fresh pal project whose builder has (or not) `sandbox = "box"`, the host git identity, and the fixture markers. */
      const palSandboxed = (sandbox: boolean, ...marks: string[]) => {
        setup(palConfig().replace('[agents.builder]\nmodel = "m-build"', `[agents.builder]\nmodel = "m-build"${sandbox ? '\nsandbox = "box"' : ''}`) + '\n[sandboxes.box]\n');
        writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
        extraEnv.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
        for (const m of marks) mark(m);
      };
      const palSandboxEntries = () => journal().filter((e) => e.kind === 'pal-sandbox');
      const palEnvs = (): Record<string, string>[] => (existsSync(`${palLog}.env`) ? readFileSync(`${palLog}.env`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>) : []);
      const refused = (...marks: string[]) => {
        palSandboxed(true, ...marks);
        addIssue(7);
        return werk('run');
      };
      const assertNothingStarted = () => {
        assert.equal(palCmd('start').length, 0);
        assert.equal(palCmd('send').length, 0);
        assert.equal(palCmd('wait').length, 0);
        assert.equal(journal().filter((e) => e.kind === 'started' && e.stage === 'build').length, 0);
        assert.equal(stubCalls('build'), 0);
        assert.equal(execs().length, 0);
        assert.equal(runD().length, 0, 'no job container for the build');
      };

      it('refuses a sandboxed build when pal\'s sandbox is not configured', () => {
        const r = refused();
        assert.equal(r.code, 1, r.err);
        assert.match(r.err, /#7 build: sandbox box: pal's sandbox is not configured \(add \[sandbox\] to \.pal\/config\.toml\)/);
        assertNothingStarted();
        assert.equal(stage(7), 'build');
        assert.equal(palSandboxEntries().length, 0);
      });

      it('refuses it when pal\'s sandbox is not available', () => {
        const r = refused('pal-sandbox-configured', 'pal-sandbox-unavailable');
        assert.equal(r.code, 1, r.err);
        assert.match(r.err, /#7 build: sandbox box: pal's sandbox is not available/);
        assertNothingStarted();
      });

      it('refuses it when pal reports no sandbox status', () => {
        const r = refused('pal-sandbox-configured', 'pal-no-sandbox-status');
        assert.equal(r.code, 1, r.err);
        assert.match(r.err, /#7 build: sandbox box: pal reports no sandbox status; update pal/);
        assertNothingStarted();
      });

      it('starts it in pal when pal\'s sandbox applies, with the git identity, and journals that once per job', () => {
        palSandboxed(true, 'pal-sandbox-configured', 'gate-once');
        addIssue(7);
        const r = werk('run');
        assert.equal(r.code, 0, r.err);
        assert.equal(stage(7), 'ready-to-merge');
        assert.equal(palCmd('start').length, 1);
        assert.equal(palCmd('send').length, 1, 'the second build continues the agent');
        assert.deepEqual(palEnvs(), [{ GIT_AUTHOR_NAME: 'Ada Lovelace', GIT_COMMITTER_NAME: 'Ada Lovelace', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_EMAIL: 'ada@example.com' }]);
        assert.equal(stubCalls('build'), 0);
        assert.equal(runD().length, 1, 'werk\'s job container runs the repo commands, not the build');
        assert.equal(execs().length, 2, 'both gate runs go through exec');
        assert.ok(execs().every((c) => c.at(-1)!.includes('gate-once') && c[c.indexOf('-w') + 1] === worktree(7)));
        assert.deepEqual(palSandboxEntries().map((e) => ({ issue: e.issue, sandbox: (e as { sandbox?: string }).sandbox })), [{ issue: 7, sandbox: 'box' }]);
        assert.equal(journal().filter((e) => e.kind === 'started' && e.stage === 'build').length, 2);
      });

      it('runs the gate through werk\'s container, never on the host, and puts no token in it', () => {
        palSandboxed(true, 'pal-sandbox-configured');
        extraEnv.CLAUDE_CODE_OAUTH_TOKEN = '';
        addIssue(7);
        const r = werk('run');
        assert.equal(r.code, 0, r.err);
        assert.equal(stage(7), 'ready-to-merge');
        assert.equal(runD().length, 1);
        assert.equal(execs().length, 1, 'the gate');
        assert.equal(execs()[0]![execs()[0]!.indexOf('-w') + 1], worktree(7));
        const env = readFileSync(cache(7, 'container.env'), 'utf8');
        assert.ok(!env.includes('CLAUDE_CODE_OAUTH_TOKEN'));
        assert.match(env, /^GIT_AUTHOR_NAME=Ada Lovelace$/m);
        assert.match(env, /^HTTP_PROXY=/m);
      });

      it('starts the container without a token even when the host has one', () => {
        palSandboxed(true, 'pal-sandbox-configured');
        addIssue(7);
        assert.equal(werk('run').code, 0);
        assert.ok(!readFileSync(cache(7, 'container.env'), 'utf8').includes('CLAUDE_CODE_OAUTH_TOKEN'));
        assert.ok(!envs().some((e) => e.content.includes(TOKEN)));
      });

      describe('token usage', () => {
        const builds = () => journal().filter((e) => e.kind === 'started' && e.stage === 'build') as { claude_dir?: string; session?: string }[];
        const reports = () => journal().filter((e) => e.kind === 'report' && e.stage === 'build' && e.valid) as { usage?: { tokens: number; source: string } }[];
        it('reads the dir pal reports, not the user\'s Claude dir', () => {
          palSandboxed(true, 'pal-sandbox-configured', 'pal-claude-dir', 'pal-decoys');
          addIssue(7);
          const r = werk('run');
          assert.equal(r.code, 0, r.err);
          const [b] = builds();
          assert.equal(b!.claude_dir, join(fixture, 'pal-claude', b!.session!));
          assert.deepEqual(reports().map((e) => [e.usage?.source, e.usage?.tokens]), [['transcript', 340]]);
        });

        it('journals no usage for a sandboxed build with no claude_dir', () => {
          palSandboxed(true, 'pal-sandbox-configured', 'pal-decoys');
          addIssue(7);
          const r = werk('run');
          assert.equal(r.code, 0, r.err);
          assert.equal(builds()[0]!.claude_dir, undefined);
          assert.deepEqual(reports().map((e) => e.usage), [undefined]);
        });

        it('ignores a relative claude_dir', () => {
          palSandboxed(true, 'pal-sandbox-configured', 'pal-claude-dir-relative', 'pal-decoys');
          addIssue(7);
          assert.equal(werk('run').code, 0);
          assert.equal(builds()[0]!.claude_dir, undefined);
          assert.deepEqual(reports().map((e) => e.usage), [undefined]);
        });

        it('records claude_dir on the continued build too', () => {
          palSandboxed(true, 'pal-sandbox-configured', 'pal-claude-dir', 'gate-once');
          addIssue(7);
          assert.equal(werk('run').code, 0);
          assert.equal(palCmd('start').length, 1);
          assert.equal(palCmd('send').length, 1);
          const b = builds();
          assert.equal(b.length, 2);
          assert.deepEqual(b.map((e) => e.claude_dir), [join(fixture, 'pal-claude', b[0]!.session!), join(fixture, 'pal-claude', b[0]!.session!)]);
        });
      });

      it('journals once across werk run restarts', () => {
        palSandboxed(true, 'pal-sandbox-configured', 'gate-once');
        addIssue(7);
        for (let i = 0; i < 8 && stage(7) !== 'ready-to-merge'; i++) assert.equal(werk('run', '--once').code, 0);
        assert.equal(stage(7), 'ready-to-merge');
        assert.equal(palSandboxEntries().length, 1);
      });

      it('runs a build without a sandbox profile sandboxed when pal\'s sandbox is configured', () => {
        palSandboxed(false, 'pal-sandbox-configured');
        addIssue(7);
        const r = werk('run');
        assert.equal(r.code, 0, r.err);
        assert.equal(palCmd('start').length, 1);
        const entries = palSandboxEntries();
        assert.equal(entries.length, 1);
        assert.equal((entries[0] as { sandbox?: string }).sandbox, undefined);
        assert.equal(palEnvs()[0]!.GIT_AUTHOR_EMAIL, 'ada@example.com');
      });

      it('starts a build without a sandbox profile as before when pal\'s sandbox is not configured', () => {
        palSandboxed(false);
        addIssue(7);
        const r = werk('run');
        assert.equal(r.code, 0, r.err);
        assert.equal(palCmd('start').length, 1);
        assert.equal(palSandboxEntries().length, 0);
      });

      it('refuses a sandboxed build when the host has no git user.email', () => {
        palSandboxed(true, 'pal-sandbox-configured');
        writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n');
        addIssue(7);
        const r = werk('run');
        assert.equal(r.code, 1, r.err);
        assert.match(r.err, /#7 build: sandbox box: git user\.email is not set; a commit in the container would fail/);
        assertNothingStarted();
        assert.equal(palSandboxEntries().length, 0);
      });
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
    assert.equal(probes(name(7)).length, 1, 'one probe per container per run');
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('echo setup')).length, 1);
    assert.equal(execs().filter((c) => c.at(-1)!.startsWith('stub-agent ') && c[5] === name(7)).length, 4);
    assert.equal(verb('volume', 'create').length, 1);
    assert.equal(verb('network', 'create').length, 1);
  });

  it('reuses a container that still runs in a later werk run, with a new probe and a rewritten env file, without setup', () => {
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
    assert.ok(jobRuns >= 2 && jobRuns <= runs, `${jobRuns} probes in ${runs} runs`);
    assert.equal(verb('network', 'create').length, 1, 'the network is reused');
    const writes = envs().filter((e) => e.file === cache(7, 'container.env'));
    assert.ok(writes.length >= jobRuns, 'every exec of the job container carries the env file');
    const ports = new Set(writes.map((e) => /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:(\d+)$/m.exec(e.content)![1]));
    assert.ok(ports.size >= 2, `the env file is rewritten with each run's proxy port: ${[...ports]}`);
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
    assert.ok(existsSync(cache(7, 'container.env')), 'the job container keeps its env file');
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
    assert.ok(existsSync(cache(7, 'container.env')));
    child.kill('SIGTERM');
    assert.equal(await exited, 143);
    assert.equal(deleted().filter((n) => n === name(7)).length, 1, 'the job container is deleted once');
    assert.deepEqual(verb('volume', 'delete'), [['volume', 'delete', `${name(7)}-node_modules`]]);
    assert.deepEqual(verb('network', 'delete'), [['network', 'delete', name(7)]]);
    assert.ok(!existsSync(cache(7, 'container.env')));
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
    assert.ok(!existsSync(cache(7, 'container.env')));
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
    assert.ok(!existsSync(cache(7, 'container.env')) && !existsSync(dirname(cache(7, 'container.env'))), 'the env file and its empty folder are gone');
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
    assert.ok(!existsSync(cache(7, 'container.env')));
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
    assert.ok(!existsSync(cache(7, 'container.env')));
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
    assert.deepEqual(execs().filter((c) => c.at(-1) === GATE), [['exec', '--env-file', cache(7, 'container.env'), '-e', 'CLAUDE_CODE_OAUTH_TOKEN=', '-e', 'WERK_ISSUE=7', '-w', worktree(7), name(7), 'timeout', '-k', '10', '10', 'sh', '-c', GATE]]);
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
    assert.deepEqual(execs().filter((c) => c.at(-1) === CHECK), [['exec', '--env-file', cache(7, 'container.env'), '-e', 'CLAUDE_CODE_OAUTH_TOKEN=', '-e', 'WERK_ISSUE=7', '-e', 'WERK_REVIEWER=size', '-w', worktree(7), name(7), 'timeout', '-k', '10', '10', 'sh', '-c', CHECK]]);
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
      const url = new URL(/^HTTP_PROXY=(.+)$/m.exec(readFileSync(cache(7, 'container.env'), 'utf8'))![1]!);
      return { host: url.hostname, port: Number(url.port) };
    };
    const listen = (host: string, port: number): Promise<Server> =>
      new Promise((res, rej) => {
        const s = createServer();
        s.once('error', rej);
        s.listen(port, host, () => res(s));
      });

    it('behind a live proxy is used as is: no second start, the env file is left alone', async () => {
      const { host, port } = withCheck();
      // The werk gate process has exited, so its proxy is gone; a listener on the port stands in for a live `werk run`.
      const s = await listen(host, port);
      try {
        mkdirSync(dirname(cache(7, 'container.env')), { recursive: true });
        writeFileSync(cache(7, 'container.env'), `HTTP_PROXY=http://${host}:${port}\nMARK=1\n`);
        const c = werk('check', '7', '--reviewer', 'size');
        assert.equal(c.code, 0, c.err);
        assert.equal(runD().length, 1);
        assert.equal(readFileSync(cache(7, 'container.env'), 'utf8'), `HTTP_PROXY=http://${host}:${port}\nMARK=1\n`);
        assert.equal(content('check.calls'), 'size\n');
      } finally {
        s.close();
      }
    });

    it('whose proxy died gets a proxy and env file of its own, with no second container', () => {
      const { host, port } = withCheck();
      mkdirSync(dirname(cache(7, 'container.env')), { recursive: true });
      writeFileSync(cache(7, 'container.env'), `HTTP_PROXY=http://${host}:${port}\nMARK=1\n`);
      const c = werk('check', '7', '--reviewer', 'size');
      assert.equal(c.code, 0, c.err);
      assert.equal(runD().length, 1, 'the container is not created again');
      const env = readFileSync(cache(7, 'container.env'), 'utf8');
      assert.ok(!env.includes('MARK=1'), 'the env file is rewritten');
      assert.match(env, /^HTTP_PROXY=http:\/\/[^:]+:\d+$/m);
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

describe('werk --help', () => {
  it('lists the run command with its description', () => {
    const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^\s+run \[--only <issue>\] \[--once\]\s+\S/m);
  });
});
