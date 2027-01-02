// Events: what each journal entry and driver note becomes, `werk events` through the real CLI, and `[run] notify`.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { DriverLock } from '../src/driver.js';
import { driverEvent, EVENT_KINDS, type EventContext, journalEvent, type WerkEvent } from '../src/events.js';
import type { JournalEntry } from '../src/journal.js';
import { newJob } from '../src/types.js';
import { addIssue, CLI, config, env, fixture, procs, registerHooks, root, setup, stage, werk } from './run-harness.js';

const AT = '2027-01-02T10:04:00.000Z';
const files: EventContext = {
  config: { source: { kind: 'files' } as EventContext['config']['source'], merge: { auto: 'never' } as EventContext['config']['merge'] },
  job: (n) => ({ ...newJob(n), pr: { number: 40, url: 'https://github.com/o/r/pull/40' } }),
};
const withMerge = (auto: 'never' | 'low-risk' | 'always', risk?: 'low' | 'high'): EventContext => ({
  ...files,
  config: { ...files.config, merge: { auto } as EventContext['config']['merge'] },
  job: (n) => ({ ...files.job(n)!, ...(risk ? { intake: { risk } as never } : {}) }),
});
const localNever: EventContext = { ...files, config: { ...files.config, merge: { auto: 'never', via: 'local' } as EventContext['config']['merge'] }, job: (n) => newJob(n) };
const entry = (e: Record<string, unknown>) => ({ at: AT, issue: 12, ...e }) as JournalEntry;
const pick = (ev: WerkEvent | undefined) => ev && [ev.kind, ev.needs_you, ev.text];

describe('events from the journal', () => {
  const rows: [string, JournalEntry, EventContext, ReturnType<typeof pick>][] = [
    ['a claim', entry({ kind: 'claimed', title: 'Add X' }), files, ['claimed', false, 'W-12 claimed: Add X']],
    ['a builder that stopped with a question', entry({ kind: 'transition', from: 'build', to: 'needs-human', event: 'build', reason: 'Which API?' }), files, ['needs-human', true, 'werk: W-12 needs you (build): Which API?. Answer with: werk resume W-12 --answer "<answer>"']],
    ['a gate limit', entry({ kind: 'transition', from: 'gate', to: 'needs-human', event: 'gate', reason: 'gate failed 3 times' }), files, ['needs-human', true, 'werk: W-12 needs you (gate): gate failed 3 times. Then: werk resume W-12']],
    ['intake asking', entry({ kind: 'transition', from: 'intake', to: 'needs-info', event: 'intake', reason: 'Which page?' }), files, ['needs-info', true, 'werk: W-12 needs you: intake asked on the issue: Which page?. Answer in the issue file, then werk issue move W-12 ready']],
    ['a spec to approve', entry({ kind: 'transition', from: 'spec', to: 'spec-review', event: 'spec' }), files, ['spec-review', true, 'werk: W-12 needs you: its spec waits for approval. Approve with werk issue move W-12 approved']],
    ['a PR a person merges', entry({ kind: 'transition', from: 'review', to: 'ready-to-merge', event: 'review' }), files, ['ready-to-merge', true, 'werk: W-12 needs you: the reviewers approved; merge the PR https://github.com/o/r/pull/40']],
    ['a PR werk merges', entry({ kind: 'transition', from: 'review', to: 'ready-to-merge', event: 'review' }), withMerge('always'), ['ready-to-merge', false, 'W-12 approved; werk merges the PR https://github.com/o/r/pull/40 once CI passes']],
    ['a low-risk PR under low-risk', entry({ kind: 'transition', from: 'review', to: 'ready-to-merge', event: 'review' }), withMerge('low-risk', 'low'), ['ready-to-merge', false, 'W-12 approved; werk merges the PR https://github.com/o/r/pull/40 once CI passes']],
    ['a high-risk PR under low-risk', entry({ kind: 'transition', from: 'review', to: 'ready-to-merge', event: 'review' }), withMerge('low-risk', 'high'), ['ready-to-merge', true, 'werk: W-12 needs you: the reviewers approved; merge the PR https://github.com/o/r/pull/40']],
    ['a held merge', entry({ kind: 'merge-hold', paths: ['CLAUDE.md'] }), files, ['merge-held', true, 'werk: W-12 needs you: its PR changes CLAUDE.md, so werk leaves the merge to you: https://github.com/o/r/pull/40']],
    ['local: a branch a person approves', entry({ kind: 'transition', from: 'review', to: 'ready-to-merge', event: 'review' }), localNever, ['ready-to-merge', true, 'werk: W-12 needs you: the reviewers approved. Approve with: werk approve W-12']],
    ['local: a held merge', entry({ kind: 'merge-hold', paths: ['CLAUDE.md', 'src/a.ts'] }), localNever, ['merge-held', true, 'werk: W-12 needs you: its branch changes CLAUDE.md, src/a.ts, so werk leaves the merge to you. Approve with: werk approve W-12']],
    ['local: an approval that leaves the job in ready-to-merge', entry({ kind: 'transition', from: 'ready-to-merge', to: 'ready-to-merge', event: 'approve' }), localNever, undefined],
    ['local: a rejection', entry({ kind: 'transition', from: 'ready-to-merge', to: 'needs-human', event: 'reject', reason: 'rejected by Ada: too risky' }), localNever, ['needs-human', true, 'werk: W-12 needs you (ready-to-merge): rejected by Ada: too risky. Then: werk resume W-12']],
    ['a released hold', entry({ kind: 'merge-hold', paths: [] }), files, undefined],
    ['a merge', entry({ kind: 'transition', from: 'ready-to-merge', to: 'done', event: 'merged' }), files, ['done', false, 'W-12 done']],
    ['a rejection', entry({ kind: 'transition', from: 'intake', to: 'rejected', event: 'intake', reason: 'out of scope' }), files, ['rejected', false, 'W-12 rejected: out of scope']],
    ['a result rejected twice', entry({ kind: 'abandoned', stage: 'review', reviewer: 'code', error: 'no verdict' }), files, ['given-up', true, 'werk: W-12 needs you: its review (code) gave no valid result twice: no verdict. Fix it, or werk drop W-12']],
    ['a routine filing', { at: AT, routine: 'deps', kind: 'filed', fp: 'x', number: 30, title: 'Bump y' } as JournalEntry, files, ['filed', false, 'routine deps filed W-30: Bump y']],
    ['a gate run', entry({ kind: 'gate', pass: true, duration_ms: 5, log: 'l' }), files, undefined],
    ['another transition', entry({ kind: 'transition', from: 'build', to: 'gate', event: 'build' }), files, undefined],
  ];
  for (const [what, e, c, want] of rows) it(what, () => assert.deepEqual(pick(journalEvent(e, c)), want));

  it('names every kind and whether it needs a person', () => {
    assert.deepEqual(Object.keys(EVENT_KINDS).sort(), ['claimed', 'done', 'driver', 'filed', 'given-up', 'merge-held', 'needs-human', 'needs-info', 'ready-to-merge', 'rejected', 'spec-review']);
  });

  it('driver notes: a crash and an invalid config need a person, the rest do not', () => {
    const d = (note: Parameters<typeof driverEvent>[0]['note'], detail?: string) => pick(driverEvent({ at: AT, kind: 'driver', note, pid: 1, ...(detail ? { detail } : {}) }));
    assert.deepEqual(d('started', 'watching'), ['driver', false, 'werk run started: watching']);
    assert.deepEqual(d('paused'), ['driver', false, 'werk run paused: it claims nothing new']);
    assert.deepEqual(d('config-invalid', 'bad key'), ['driver', true, 'werk: the config does not load, so werk run keeps the last one: bad key. Fix it, then werk driver status']);
    assert.deepEqual(d('crashed', 'boom'), ['driver', true, 'werk: werk run crashed: boom. Fix it, then werk driver status']);
  });
});

describe('werk events', () => {
  registerHooks();

  it('lists a run: the driver, the claim and the PR waiting for a person; --needs-you keeps only that', () => {
    addIssue(7);
    assert.equal(werk('run').code, 0);
    const lines = werk('events').out.trim().split('\n').map((l) => l.slice(7).replace(/pr\/\d+/, 'pr/N'));
    assert.deepEqual(lines, ['werk run started: until nothing is left', '#7 claimed: Issue 7', 'werk: #7 needs you: the reviewers approved; merge the PR fixture://pr/N', 'werk run stopped: exit 0']);
    const needs = JSON.parse(werk('--json', 'events', '--needs-you').out) as WerkEvent[];
    assert.deepEqual(needs.map((e) => [e.kind, e.issue]), [['ready-to-merge', 7]]);
    assert.deepEqual(JSON.parse(werk('--json', 'events', '--since', needs[0]!.at).out).map((e: WerkEvent) => e.text), ['werk run stopped: exit 0'], '--since is strictly after');
  });

  it('--wait --needs-you waits for the next such event, prints it and exits 0', async () => {
    const w = spawn(process.execPath, [CLI, '-C', root, 'events', '--wait', '--needs-you'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(w);
    let out = '';
    w.stdout.on('data', (d) => (out += d));
    const exited = new Promise<number | null>((r) => w.on('close', (code) => r(code)));
    await new Promise((r) => setTimeout(r, 400));
    addIssue(7);
    assert.equal(werk('run').code, 0);
    assert.equal(await exited, 0);
    assert.match(out, /^\d\d:\d\d {2}werk: #7 needs you: the reviewers approved; merge the PR fixture:\/\/pr\/\d+\n$/);
  });

  it('--wait --since the last event\'s at waits for a new one instead of repeating it', async () => {
    addIssue(7);
    assert.equal(werk('run').code, 0);
    const last = (JSON.parse(werk('--json', 'events', '--needs-you').out) as WerkEvent[]).at(-1)!;
    const w = spawn(process.execPath, [CLI, '-C', root, '--json', 'events', '--wait', '--needs-you', '--since', last.at], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(w);
    let out = '';
    w.stdout.on('data', (d) => (out += d));
    const exited = new Promise<number | null>((r) => w.on('close', (code) => r(code)));
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(out, '', 'not the event it was armed after');
    addIssue(8);
    assert.equal(werk('run').code, 0);
    assert.equal(await exited, 0);
    assert.equal((JSON.parse(out) as WerkEvent).issue, 8);
  });

  it('--follow prints each new event as it lands and keeps running', async () => {
    const w = spawn(process.execPath, [CLI, '-C', root, 'events', '--follow'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(w);
    let out = '';
    w.stdout.on('data', (d) => (out += d));
    await new Promise((r) => setTimeout(r, 400));
    addIssue(7);
    assert.equal(werk('run').code, 0);
    for (const end = Date.now() + 5_000; !/werk run stopped/.test(out) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(out.trim().split('\n').map((l) => l.slice(7).replace(/pr\/\d+/, 'pr/N')), ['werk run started: until nothing is left', '#7 claimed: Issue 7', 'werk: #7 needs you: the reviewers approved; merge the PR fixture://pr/N', 'werk run stopped: exit 0']);
    assert.equal(w.exitCode, null, 'still following');
    w.kill();
  });

  it('refuses --follow with --wait', () => {
    const r = werk('events', '--follow', '--wait');
    assert.equal(r.code, 2);
    assert.match(r.err, /--follow and --wait do not go together/);
  });
});

describe('[run] notify', () => {
  registerHooks();
  async function until(ok: () => boolean, ms = 20_000): Promise<void> {
    for (const end = Date.now() + ms; !ok(); ) {
      if (Date.now() > end) assert.fail('timed out');
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  it('gets the events that need a person, on stdin and in $WERK_EVENTS, once per batch', () => {
    setup(config('stub', `[run]\nnotify = 'cat >> "$FIXTURE/stdin"; printf "%s\\\\n" "$WERK_EVENTS" >> "$FIXTURE/env"'\nnotify_batch = "1h"\n`));
    addIssue(7);
    addIssue(8);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    // The batch is sent at the end of the run, even before notify_batch passed.
    const norm = (t: string) => t.replace(/pr\/\d+/g, 'pr/N').replace(/#[78]/g, '#n');
    const line = 'werk: #n needs you: the reviewers approved; merge the PR fixture://pr/N';
    assert.equal(norm(readFileSync(join(fixture, 'stdin'), 'utf8')), `${line}\n${line}\n`);
    assert.equal(norm(readFileSync(join(fixture, 'env'), 'utf8')), `${line} · ${line}\n`, 'one call, both events');
  });

  it('a busy watcher picks up a notify added to the config, without waiting until it idles', async () => {
    setup(config('stub', '[run]\npoll = "200ms"\nnotify_batch = "200ms"\n').replace('[stages.build]\nagent = "stub"', '[stages.build]\nagent = "gated"').replace('[agents.modeled]', '[agents.gated]\ncommand = "gated-agent {result_file} {prompt_file}"\n[agents.modeled]'));
    writeFileSync(join(root, 'bin', 'gated-agent'), `#!/bin/sh\nn=$(basename "$(dirname "$(dirname "$1")")" | sed 's/[^0-9]//g'); touch "$FIXTURE/building-$n"; while [ ! -e "$FIXTURE/go-$n" ]; do sleep 0.05; done; exec stub-agent "$@"\n`);
    chmodSync(join(root, 'bin', 'gated-agent'), 0o755);
    addIssue(7);
    addIssue(8);
    const w = spawn(process.execPath, [CLI, '-C', root, 'run', '--watch'], { env: env(), stdio: ['ignore', 'ignore', 'pipe'] });
    procs.push(w);
    const exited = new Promise((r) => w.on('close', r));
    await until(() => existsSync(join(fixture, 'building-7')) && existsSync(join(fixture, 'building-8')));
    const file = join(root, '.werk', 'config.toml');
    writeFileSync(file, readFileSync(file, 'utf8').replace('notify_batch = "200ms"', `notify_batch = "200ms"\nnotify = 'cat >> "$FIXTURE/notified"'`));
    writeFileSync(join(fixture, 'go-7'), '');
    await until(() => existsSync(join(fixture, 'notified')));
    assert.match(readFileSync(join(fixture, 'notified'), 'utf8'), /^werk: #7 needs you: the reviewers approved/);
    assert.equal(existsSync(join(fixture, 'go-8')), false, '#8 still builds: the watcher never idled');
    w.kill('SIGTERM');
    await exited;
  });

  it('a watcher that restarts itself in place sends its pending events first', async () => {
    setup(config('stub', `[run]\npoll = "200ms"\nmax_backoff = "300ms"\nnotify = 'cat >> "$FIXTURE/notified"'\nnotify_batch = "1h"\n`));
    const lock = () => {
      const f = join(root, '.werk', 'state', 'driver.json');
      return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as DriverLock) : undefined;
    };
    const self = join(root, 'self.js');
    writeFileSync(self, '');
    const w = spawn(process.execPath, [CLI, '-C', root, 'run', '--watch'], { env: { ...env(), WERK_TEST_SELF_FILE: self }, stdio: ['ignore', 'ignore', 'pipe'] });
    procs.push(w);
    let err = '';
    w.stderr.on('data', (d) => (err += d));
    const exited = new Promise<number | null>((r) => w.on('close', (code) => r(code)));
    await until(() => lock()?.mode === 'watch');
    const started = lock()!.started;
    await until(() => lock()!.seen !== started);
    addIssue(7);
    await until(() => stage(7) === 'ready-to-merge');
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(existsSync(join(fixture, 'notified')), false, 'the 1h batch holds the event');
    const later = new Date(Date.now() + 5000);
    utimesSync(self, later, later);
    await until(() => /^\d\d:\d\d:\d\d {2}werk {2,}werk changed on disk, restarting$/m.test(err));
    // Checked while the watcher still runs: exiting would flush too.
    await until(() => existsSync(join(fixture, 'notified')));
    assert.match(readFileSync(join(fixture, 'notified'), 'utf8'), /^werk: #7 needs you: the reviewers approved/m);
    assert.equal(w.exitCode, null, 'still running');
    assert.equal(lock()?.pid, w.pid, 'restarted in place');
    // The re-executed process handles SIGTERM only once it runs its loop, which goes idle at once; booting node can be slow on a loaded machine.
    await until(() => /idle: nothing ready/.test(err.slice(err.indexOf('werk changed on disk, restarting'))), 60_000);
    w.kill('SIGTERM');
    assert.equal(await exited, 143);
  });

  it('a failing notify only warns', () => {
    setup(config('stub', `[run]\nnotify = "exit 3"\n`));
    addIssue(7);
    const r = werk('run');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /werk +warning: \[run\] notify exited 3/);
  });

  it('sends nothing when no event needs a person', () => {
    setup(config('stub', `[run]\nnotify = 'touch "$FIXTURE/called"'\n`).replace('auto = "never"', 'auto = "always"'));
    addIssue(7);
    assert.equal(werk('run').code, 0);
    assert.equal(existsSync(join(fixture, 'called')), false);
  });
});
