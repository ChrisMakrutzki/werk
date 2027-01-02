// Shared harness of the `werk run` tests: the fixture and stub scripts, the helpers that drive the CLI, and the sandboxed-profile helpers.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { repoSlug } from '../src/config.js';
import type { DriverLock } from '../src/driver.js';
import type { DriverLogEntry } from '../src/events.js';
import { type JournalEntry } from '../src/journal.js';

export const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

export const STUB = `#!/bin/sh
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
  routine)
    # A routine's result follows the marker files: none writes nothing, routine-noop a noop, routine-invalid-first one invalid result, else one proposal.
    if [ -e "$FIXTURE/routine-none" ]; then :
    elif [ -e "$FIXTURE/routine-noop" ]; then echo '{"noop":true}' > "$result"
    elif [ -e "$FIXTURE/routine-invalid" ] || { [ -e "$FIXTURE/routine-invalid-first" ] && ! grep -q 'werk rejected your result' "$prompt"; }; then echo '{"proposals":[]}' > "$result"
    else echo '{"proposals":[{"title":"Flaky test","body":"It flakes.","fingerprint":"flaky"},{"title":"Slow test","body":"It is slow."}]}' > "$result"; fi ;;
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

export const STUB_CLAUDE = `const fs = require('fs');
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

export const FAKE_CONTAINER = `const fs = require('fs');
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

export const config = (profile = 'stub', run = '') => `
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

export let root: string;
export let fixture: string;
export let stubLog: string;
export const procs: ReturnType<typeof spawn>[] = [];

export function setup(cfg = config()) {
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
export let extraEnv: Record<string, string> = {};
export const env = () => ({ ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(root, 'claude'), STUB_LOG: stubLog, FIXTURE: fixture, CONTAINER_LOG: join(root, 'container.log'), XDG_CACHE_HOME: cacheRoot, XDG_CONFIG_HOME: configRoot, ...extraEnv });

export function addIssue(n: number, status = 'ready') {
  writeFileSync(join(fixture, 'issues', `${n}.json`), JSON.stringify({ title: `Issue ${n}`, body: 'Do it.', author: 'alice', labels: [], comments: [], status }));
}

export function werk(...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, '-C', root, ...args], { encoding: 'utf8', env: env() });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

export const journal = (): JournalEntry[] =>
  readFileSync(join(root, '.werk', 'state', 'journal.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as JournalEntry);

export const stubCalls = (name: string) => (existsSync(stubLog) ? readFileSync(stubLog, 'utf8').split('\n').filter((l) => l === name).length : 0);
export const worktree = (n: number) => (JSON.parse(werk('--json', 'status', '--all').out) as { issue: number; worktree: string }[]).find((j) => j.issue === n)!.worktree;
/** The driver lock, or undefined while it is missing (or being rewritten). */
export function driverLock(): DriverLock | undefined {
  try {
    return JSON.parse(readFileSync(join(root, '.werk', 'state', 'driver.json'), 'utf8')) as DriverLock;
  } catch {
    return undefined;
  }
}

function driverLog(): DriverLogEntry[] {
  try {
    return readFileSync(join(root, '.werk', 'state', 'driver.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as DriverLogEntry);
  } catch {
    return [];
  }
}

async function poll(what: string, ok: () => boolean, ms: number): Promise<void> {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}\ndriver log tail:\n${driverLog().slice(-6).map((e) => JSON.stringify(e)).join('\n')}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Waits until the watcher `pid` that re-executed itself is up: a `started` note after its last `restarting` note, then a lock `seen` later than it (only a loop pass writes that, after the signal handlers exist). */
export async function untilRestarted(pid: number, ms = 60_000): Promise<void> {
  const startedAfterRestart = (): string | undefined => {
    const log = driverLog();
    const at = log.findLastIndex((e) => e.pid === pid && e.note === 'restarting');
    return at < 0 ? undefined : log.slice(at + 1).find((e) => e.pid === pid && e.note === 'started')?.at;
  };
  await poll(`watcher ${pid} to start again after restarting, and pass once`, () => {
    const at = startedAfterRestart();
    const seen = driverLock()?.seen;
    return at !== undefined && seen !== undefined && seen > at;
  }, ms);
}

/** Waits until the lock's `seen` took `passes` distinct values later than `since` (an ISO time): that many passes of the loop. */
export async function untilPasses(since: string, passes: number, ms = 60_000): Promise<void> {
  const seen = new Set<string>();
  await poll(`${passes} passes after ${since}`, () => {
    const s = driverLock()?.seen;
    if (s !== undefined && s > since) seen.add(s);
    return seen.size >= passes;
  }, ms);
}

export const stage = (n: number) => (JSON.parse(werk('--json', 'status', '--all').out) as { issue: number; stage: string }[]).find((j) => j.issue === n)?.stage;

export const mark = (name: string) => writeFileSync(join(fixture, name), '');
export const sessions = (n: number): string | undefined =>
  (JSON.parse(readFileSync(join(root, '.werk', 'state', `${n}.json`), 'utf8')) as { sessions?: Record<string, string> }).sessions?.build;

export const CMD = (flag: string) => `stub-claude ${flag} {session} --model {model} --result {result_file} --prompt {prompt_file} {brief}`;
/** `[run]` for model profiles through stub-claude: a fresh run takes `{session}`, a resume continues it. */
export const claudeRun = (extra = '') => `[run]\nmodel_command = "${CMD('--session-id')}"\nmodel_resume = "${CMD('--resume')}"\n${extra}`;
export type Call = { name: string; sid: string; mode: 'new' | 'resume'; model: string; brief: string; answered: boolean; question: boolean };
export const claudeCalls = (name?: string): Call[] =>
  (existsSync(`${stubLog}.claude`) ? readFileSync(`${stubLog}.claude`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Call) : []).filter((c) => name === undefined || c.name === name);
export const liveLog = (n: number, key: string) => readFileSync(join(root, '.werk', 'state', 'live', String(n), `${key}.log`), 'utf8');

export let cacheRoot: string;
/** The fake config dir every test runs with (`XDG_CONFIG_HOME`): werk's token store lives under it, never the real one. */
export let configRoot: string;
/** Saves a token in the harness's store. */
export const storeToken = (token: string) => {
  mkdirSync(join(configRoot, 'werk'), { recursive: true });
  writeFileSync(join(configRoot, 'werk', 'claude-token'), `${token}\n`, { mode: 0o600 });
};
/** A job's env file of the fake cache dir every test runs with (`XDG_CACHE_HOME`). */
export const cache = (n: number, f: string) => join(cacheRoot, 'werk', repoSlug(root), String(n), f);
/** The per-process job env files (`container.<pid>.env`) in a job's cache folder. */
export const jobEnvFiles = (n: number): string[] => {
  try {
    return readdirSync(dirname(cache(n, 'x'))).filter((f) => /^container\.\d+\.env$/.test(f));
  } catch {
    return [];
  }
};
/** Whether a path is a per-process job env file of issue `n`. */
export const isJobEnv = (n: number, f: string): boolean => dirname(f) === dirname(cache(n, 'x')) && /^container\.\d+\.env$/.test(basename(f));

export function registerHooks() {
  beforeEach(() => {
    cacheRoot = mkdtempSync(join(tmpdir(), 'werk-cache-'));
    configRoot = mkdtempSync(join(tmpdir(), 'werk-config-'));
    setup();
  });
  afterEach(() => {
    rmSync(cacheRoot, { recursive: true, force: true });
    rmSync(configRoot, { recursive: true, force: true });
    extraEnv = {};
    for (const p of procs.splice(0)) p.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });
}

// ── the `werk run, sandboxed profiles` suite ────────

export const TOKEN = 'tok-sekrit-123';
export const sandboxed = (setup = 'echo setup >> "$FIXTURE/setup.log"') =>
  config()
    .replace('command = "stub-agent {result_file} {prompt_file}"', 'command = "stub-agent {result_file} {prompt_file}"\nsandbox = "box"') +
  `\n[sandboxes.box]\nsetup = ${JSON.stringify(setup)}\n`;
export const calls = (): string[][] => (existsSync(join(root, 'container.log')) ? readFileSync(join(root, 'container.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
export const envs = (): { cmd: string; file: string; mode: string; content: string }[] =>
  existsSync(join(root, 'container.log.envs')) ? readFileSync(join(root, 'container.log.envs'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
export const name = (n: number, suffix = '') => `werk-${repoSlug(root)}-${n}${suffix}`;
export const verb = (v: string, ...rest: string[]) => calls().filter((c) => c[0] === v && rest.every((r, i) => c[1 + i] === r));
export const runD = () => calls().filter((c) => c[0] === 'run' && !c.includes('--rm'));
export const runRm = () => calls().filter((c) => c[0] === 'run' && c.includes('--rm'));
export const isProbe = (c: string[]) => c[0] === 'exec' && c[2] === 'node' && c[3] === '-e';
export const probes = (container?: string) => calls().filter((c) => isProbe(c) && (container === undefined || c[1] === container));
export const execs = () => calls().filter((c) => c[0] === 'exec' && !isProbe(c));
export const networks = () => readdirSync(join(fixture, 'container', 'networks'));
export const deleted = () => verb('delete', '--force').map((c) => c[2]);
/** The lines of `werk run`'s stderr with this subject, stage and text (`prefix`: text starts with it), columns as `runLine` pads them. */
export const logLines = (err: string, subject: string, stage: string, text: string, prefix = false): string[] =>
  err.split('\n').filter((l) => {
    if (!/^\d\d:\d\d:\d\d {2}/.test(l)) return false;
    const want = `${subject.padEnd(6)}  ${stage.padEnd(14)}  ${text}`;
    return prefix ? l.slice(10).startsWith(want) : l.slice(10) === want;
  });
export const refusedWith = (probe: string, reason: RegExp) => {
  extraEnv.FAKE_PROBE = probe;
  addIssue(7);
  const r = werk('run');
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, reason);
  assert.ok(logLines(r.err, '#7', 'intake', 'sandbox box: ', true).length > 0, r.err);
  assert.equal(stubCalls('intake'), 0);
  assert.ok(!journal().some((e) => e.kind === 'started'));
  assert.deepEqual(readdirSync(join(fixture, 'container', 'containers')), []);
  assert.ok(!existsSync(cache(7, 'container.intake.env')));
  assert.deepEqual(networks(), []);
  assert.equal(execs().length, 0, 'nothing ran after the probe');
};
export const state = (n: number, f: string) => join(root, '.werk', 'state', String(n), f);
export const noStateEnvs = (n: number) => assert.deepEqual(readdirSync(join(root, '.werk', 'state', String(n))).filter((f) => /^container.*\.env$/.test(f)), []);
export const bind = (p: string, ro = false) => `type=bind,source=${p},target=${p}${ro ? ',readonly' : ''}`;
export const sleepUntil = async (ok: () => boolean) => {
  for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 100));
};


export function sandboxedBeforeEach() {
  rmSync(root, { recursive: true, force: true });
  setup(sandboxed());
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
  extraEnv = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GH_TOKEN: 'ghp_nope', GITHUB_TOKEN: 'ghs_nope', SSH_AUTH_SOCK: '/tmp/agent.sock' };
}

export const MODEL_RUN = '[run]\nmodel_command = "stub-agent {result_file} {prompt_file} {model}"';
export const modelSandboxed = (run = MODEL_RUN) =>
  sandboxed()
    .replaceAll('agent = "stub"', 'agent = "modeled"')
    .replace('[agents.modeled]\nmodel = "m-x"', '[agents.modeled]\nmodel = "m-x"\nsandbox = "box"')
    .replace('\n[run]\n', '\n') + `\n${run}\n`;
export const stubLines = () => (existsSync(stubLog) ? readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).length : 0);
