// A project with a job in every stage, for the view tests.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEntry } from '../src/journal.js';
import { lastTool } from '../src/stream.js';
import { newJob, type Job, type Stage } from '../src/types.js';
import { agentKey, emptyLive, type Live, snapshot, type Snapshot } from '../src/views/model.js';
import { config } from './helpers.js';

export const NOW = Date.parse('2026-12-11T12:00:00Z');
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60e3).toISOString();

const STAGES: Stage[] = ['intake', 'spec', 'spec-review', 'build', 'gate', 'review', 'ready-to-merge', 'needs-info', 'needs-human', 'done', 'rejected'];

export function fixtureProject(): { snap: Snapshot; live: Live; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'werk-views-'));
  const jobs: Job[] = [];
  const entries: JournalEntry[] = [];
  STAGES.forEach((stage, i) => {
    const issue = 10 + i;
    const job: Job = { ...newJob(issue), stage };
    if (['build', 'gate', 'review', 'ready-to-merge', 'needs-human'].includes(stage)) {
      job.branch = `feature/x-#${issue}`;
      job.worktree = join(root, 'wt', String(issue));
    }
    if (['review', 'ready-to-merge', 'needs-human', 'done'].includes(stage)) job.pr = { number: 100 + i, url: `https://github.com/o/r/pull/${100 + i}` };
    if (stage === 'review') job.review.pending = ['code', 'security'];
    if (stage === 'build') job.counters.gate_attempts = 1;
    if (stage === 'needs-human') job.reason = 'gate failed 3 times';
    if (stage === 'ready-to-merge') job.intake = { verdict: 'accept', type: 'fix', slug: 'x', risk: 'low', flags: [] };
    jobs.push(job);
    entries.push({ at: at(120 - i), issue, kind: 'claimed', title: `Issue ${issue} in ${stage}` });
    entries.push({ at: at(100 - i * 5), issue, kind: 'transition', from: 'ready', to: stage, event: 'claim' });
  });
  history(entries);
  entries.push({ at: at(12), issue: 13, kind: 'started', stage: 'build', profile: 'strong', model: 'opus', session: 'block:abc' });
  entries.push({ at: at(3), issue: 15, kind: 'started', stage: 'review', reviewer: 'code', profile: 'fast', model: 'haiku' });
  entries.push({ at: at(2), issue: 15, kind: 'started', stage: 'review', reviewer: 'security', profile: 'strong', model: 'opus' });
  entries.push({ at: at(1), issue: 15, kind: 'report', stage: 'review', reviewer: 'code', valid: true, waiting_for: ['security'] });
  mkdirSync(join(root, '.werk', 'state', '13'), { recursive: true });
  writeFileSync(join(root, '.werk', 'state', '13', 'spec.md'), '# Dark mode\n\nAdd a toggle.\n\n- **Where:** the settings page\n- Keep the choice in `prefs.json`\n');
  writeFileSync(join(root, '.werk', 'state', '13', 'gate.log'), Array.from({ length: 30 }, (_, k) => `gate line ${k + 1}`).join('\n') + '\n');
  entries.sort((a, b) => a.at.localeCompare(b.at));
  const live = emptyLive();
  live.checks.set(106, { state: 'pending', detail: 'checks still pending: ci' });
  // The live log werk run writes for #13's builder; the dashboard shows its last tool call.
  mkdirSync(join(root, '.werk', 'state', 'live', '13'), { recursive: true });
  writeFileSync(join(root, '.werk', 'state', 'live', '13', 'build.log'), '11:48:02  init  session s13 model opus\n11:48:09  tool  Read src/slug.ts\n11:48:30  say  Adding the toggle.\n11:49:15  tool  Bash npm test\n');
  live.lastTool.set(agentKey({ issue: 13, stage: 'build' }), lastTool(readFileSync(join(root, '.werk', 'state', 'live', '13', 'build.log'), 'utf8'))!);
  live.routines = [
    { name: 'deps', last_attempt: at(3 * 24 * 60), outcome: 'filed', filed: 1, open: [301, 302] },
    { name: 'flaky-tests', last_attempt: at(9 * 24 * 60), outcome: 'noop', filed: 0, open: [] },
    { name: 'lint', last_attempt: null, outcome: null, filed: 0, open: [] },
  ];
  const c = config({ merge: { auto: 'low-risk' } });
  return { snap: { ...snapshot(root, c, jobs, entries, NOW), project: 'sandbox' }, live, root };
}

/**
 * Six jobs that went from ready to done over the last day, before the ones above: the finished stays the
 * stats, the agents' usual times, the token counts and the activity line are made of. Issue 3 fails its gate once.
 */
function history(entries: JournalEntry[]): void {
  for (let k = 0; k < 6; k++) {
    const issue = 1 + k;
    let t = NOW - (22 - k * 3.5) * 3_600_000;
    const iso = () => new Date(t).toISOString();
    const step = (from: Stage, to: Stage, event: string, minutes: number) => {
      t += minutes * 60e3;
      // Agent stages report first, with what their run used.
      const used = { intake: [40e3, 'claude-haiku-5-5'], spec: [180e3, 'claude-opus-5-5'], build: [900e3 + 150e3 * k, 'claude-sonnet-5-5'], review: [120e3, 'claude-sonnet-5-5'] } as const;
      const u = used[from as keyof typeof used];
      if (u) entries.push({ at: iso(), issue, kind: 'report', stage: from, valid: true, usage: { tokens: u[0], output: Math.round(u[0] / 20), model: u[1], source: 'transcript' } });
      entries.push({ at: iso(), issue, kind: 'transition', from, to, event });
    };
    entries.push({ at: iso(), issue, kind: 'claimed', title: `Earlier job ${issue}` });
    step('ready', 'intake', 'claim', 0);
    step('intake', 'spec', 'intake', 2 + (k % 2));
    step('spec', 'build', 'spec', 5 + k);
    step('build', 'gate', 'build', 7 + 2 * k);
    if (k === 2) {
      step('gate', 'build', 'gate', 1);
      step('build', 'gate', 'build', 5);
    }
    step('gate', 'review', 'gate', 1);
    step('review', 'ready-to-merge', 'review', 3 + (k % 3));
    step('ready-to-merge', 'done', k % 2 ? 'merged' : 'auto-merge', 15 + 5 * k);
  }
}
