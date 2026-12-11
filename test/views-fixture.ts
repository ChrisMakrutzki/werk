// A project with a job in every stage, for the view tests.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEntry } from '../src/journal.js';
import { newJob, type Job, type Stage } from '../src/types.js';
import { emptyLive, type Live, snapshot, type Snapshot } from '../src/views/model.js';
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
  entries.push({ at: at(12), issue: 13, kind: 'started', stage: 'build', profile: 'strong', model: 'opus', session: 'block:abc' });
  entries.push({ at: at(3), issue: 15, kind: 'started', stage: 'review', reviewer: 'code', profile: 'fast', model: 'haiku' });
  entries.push({ at: at(2), issue: 15, kind: 'started', stage: 'review', reviewer: 'security', profile: 'strong', model: 'opus' });
  entries.push({ at: at(1), issue: 15, kind: 'report', stage: 'review', reviewer: 'code', valid: true, waiting_for: ['security'] });
  mkdirSync(join(root, '.werk', 'state', '13'), { recursive: true });
  writeFileSync(join(root, '.werk', 'state', '13', 'spec.md'), '# Dark mode\n\nAdd a toggle.\n');
  writeFileSync(join(root, '.werk', 'state', '13', 'gate.log'), Array.from({ length: 30 }, (_, k) => `gate line ${k + 1}`).join('\n') + '\n');
  entries.sort((a, b) => a.at.localeCompare(b.at));
  const live = emptyLive();
  live.checks.set(106, { state: 'pending', detail: 'checks still pending: ci' });
  live.pal.set(13, { id: 'block:abc', status: 'blocked' });
  const c = config({ merge: { auto: 'low-risk' } });
  return { snap: { ...snapshot(root, c, jobs, entries, NOW), project: 'sandbox' }, live, root };
}
