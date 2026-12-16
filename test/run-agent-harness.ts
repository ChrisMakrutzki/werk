// Helpers of the `werk agent` tests, shared by the files that hold them.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type JournalEntry } from '../src/journal.js';
import { addIssue, claudeRun, env, fixture, journal, modelSandboxed, procs, root, stage, werk } from './run-harness.js';

export type Act = { issue: number; stage: string; kind: string; command?: string; cwd: string; reviewer?: string; advisory?: boolean; agent?: { profile: string; sandbox?: string }; prompt_file?: string; result_file?: string; worktree: string | null };
export const actions = (n = 7): Act[] => JSON.parse(werk('--json', 'next', '--only', String(n)).out) as Act[];
export const asJson = (a: Act) => a.command!.replace(/^werk /, 'werk --json ');
export const sh = (a: Act) => {
  const r = spawnSync('sh', ['-c', asJson(a)], { cwd: a.cwd, encoding: 'utf8', env: env() });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
export const spawnAgent = (a: Act) => {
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
export const pinPrompt = (file: string): number => {
  writeFileSync(file, "running agent's prompt\n");
  utimesSync(file, 1_600_000_000, 1_600_000_000);
  return statSync(file).mtimeMs;
};
export const only = (n: number, stg: string, reviewer?: string): Act => {
  const found = actions(n).filter((a) => a.stage === stg && a.reviewer === reviewer);
  assert.equal(found.length, 1, JSON.stringify(found));
  return found[0]!;
};
/** Runs the one action of the stage and returns what it printed. */
export const step = (stg: string, n = 7) => {
  const a = only(n, stg);
  assert.equal(a.kind, 'exec');
  const r = sh(a);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out) as { issue: number; stage: string; waiting_for?: string[] };
};
export const toBuild = (n = 7) => {
  addIssue(n);
  assert.deepEqual(step('intake', n), { issue: n, stage: 'spec' });
  assert.deepEqual(step('spec', n), { issue: n, stage: 'build' });
};
export const toReview = (n = 7) => {
  toBuild(n);
  assert.deepEqual(step('build', n), { issue: n, stage: 'gate' });
  assert.equal(werk('gate', String(n)).code, 0);
  assert.equal(stage(n), 'review');
};
export const UX = '\n[[reviewers]]\nname = "ux"\nagent = "modeled"\nalways = true\n';
export const claudeSandboxed = (extra = '') => modelSandboxed(claudeRun(extra));
export const reports = () => journal().filter((e) => e.kind === 'report') as Extract<JournalEntry, { kind: 'report' }>[];
export const startedE = () => journal().filter((e) => e.kind === 'started') as Extract<JournalEntry, { kind: 'started' }>[];
export const markerFile = (n: number, key: string) => join(root, '.werk', 'state', 'live', String(n), `${key}.pid`);
export const prompt = (a: Act) => readFileSync(a.prompt_file!, 'utf8');
export const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
