// werk log --stats against journals counted by hand. Days print in UTC.
process.env.TZ = 'UTC';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { JournalEntry, JournalEvent } from '../src/journal.js';
import { describeStats, stats } from '../src/stats.js';

const T0 = Date.parse('2026-12-11T10:00:00Z');
const at = (min: number) => new Date(T0 + min * 60e3).toISOString();
const e = (min: number, issue: number, ev: JournalEvent): JournalEntry => ({ at: at(min), issue, ...ev });
const tr = (min: number, issue: number, from: string, to: string, event: string) => e(min, issue, { kind: 'transition', from, to, event } as JournalEvent);

// #1: intake 2m, spec 3m, build 10m, gate fails after 1m, build 5m, gate 1m, review 4m, waits 6m, werk merges.
// #2: claimed, intake 4m, still in spec at the end. #3: merged by a person the next day after 30m waiting.
const journal: JournalEntry[] = [
  e(0, 1, { kind: 'claimed', title: 'One' }),
  tr(0, 1, 'ready', 'intake', 'claim'),
  tr(2, 1, 'intake', 'spec', 'intake'),
  e(3, 2, { kind: 'claimed', title: 'Two' }),
  tr(3, 2, 'ready', 'intake', 'claim'),
  tr(5, 1, 'spec', 'build', 'spec'),
  tr(7, 2, 'intake', 'spec', 'intake'),
  tr(15, 1, 'build', 'gate', 'build'),
  e(16, 1, { kind: 'gate', pass: false, duration_ms: 60e3, log: 'g' }),
  tr(16, 1, 'gate', 'build', 'gate'),
  tr(21, 1, 'build', 'gate', 'build'),
  e(22, 1, { kind: 'gate', pass: true, duration_ms: 60e3, log: 'g' }),
  tr(22, 1, 'gate', 'review', 'gate'),
  tr(26, 1, 'review', 'ready-to-merge', 'review'),
  tr(32, 1, 'ready-to-merge', 'done', 'auto-merge'),
  // #3 was in ready-to-merge before the journal began: its stay there is not counted.
  tr(24 * 60, 3, 'ready-to-merge', 'done', 'merged'),
];

describe('log --stats', () => {
  const s = stats(journal);

  it('sums finished stays per stage', () => {
    const by = Object.fromEntries(s.stages.map((x) => [x.stage, [x.stays, x.total_ms / 60e3, x.mean_ms / 60e3, x.max_ms / 60e3]]));
    assert.deepEqual(by, {
      intake: [2, 6, 3, 4],
      spec: [1, 3, 3, 3],
      build: [2, 15, 7.5, 10],
      gate: [2, 2, 1, 1],
      review: [1, 4, 4, 4],
      'ready-to-merge': [1, 6, 6, 6],
    });
  });

  it('counts per job', () => {
    const [one, two, three] = s.jobs;
    assert.deepEqual(
      { ...one, stage_ms: undefined },
      { issue: 1, title: 'One', stage: 'done', stage_ms: undefined, builds: 2, gate_runs: 2, gate_failures: 1, review_rounds: 1, lead_ms: 32 * 60e3, tokens: 0 },
    );
    assert.deepEqual(one!.stage_ms, { intake: 2 * 60e3, spec: 3 * 60e3, build: 15 * 60e3, gate: 2 * 60e3, review: 4 * 60e3, 'ready-to-merge': 6 * 60e3 });
    assert.equal(two!.stage, 'spec');
    assert.equal(two!.lead_ms, null);
    assert.equal(three!.lead_ms, null, 'no claim in the journal');
  });

  it('merges per day, by werk or a person', () => {
    assert.deepEqual(s.merges, [
      { day: '2026-12-11', by_person: 0, by_werk: 1 },
      { day: '2026-12-12', by_person: 1, by_werk: 0 },
    ]);
  });

  it('prints as tables', () => {
    const text = describeStats(s);
    assert.match(text, /^ {2}build +2 +7m30s +10m00s +15m00s$/m);
    assert.match(text, /^ {2}#1 +done +2 +2 +1 +1 +32m00s +One$/m);
    assert.match(text, /^ {2}2026-12-12 +0 +1$/m);
    assert.match(describeStats(stats([])), /Time per stage \(finished stays\)\n {2}none yet/);
  });

  it('sums tokens per stage, per model and per job', () => {
    const run = (min: number, issue: number, stage: string, tokens: number, extra: object = {}) =>
      e(min, issue, { kind: 'report', stage, valid: true, usage: { tokens, output: tokens / 10, source: 'transcript', ...extra } } as JournalEvent);
    const t = stats([
      e(0, 1, { kind: 'started', stage: 'build', profile: 'strong', model: 'opus' }),
      run(5, 1, 'build', 1000),
      e(6, 1, { kind: 'started', stage: 'build', profile: 'strong', model: 'opus' }),
      run(9, 1, 'build', 3000, { model: 'claude-opus-5-5', cost_usd: 0.5 }),
      run(10, 2, 'review', 200, { model: 'claude-haiku-5-5' }),
      e(11, 2, { kind: 'report', stage: 'review', valid: true }),
    ]);
    assert.deepEqual(t.tokens.stages, [
      { key: 'build', runs: 2, tokens: 4000, output: 400, cost_usd: 0.5 },
      { key: 'review', runs: 1, tokens: 200, output: 20, cost_usd: null },
    ]);
    assert.deepEqual(t.tokens.models.map((m) => [m.key, m.tokens]), [['claude-opus-5-5', 3000], ['opus', 1000], ['claude-haiku-5-5', 200]], 'the profile model when the usage names none');
    assert.deepEqual(t.jobs.map((j) => j.tokens), [4000, 200]);
    assert.match(describeStats(t), /Tokens per stage[\s\S]*build +2 +4k +2k +400 +\$0\.50/);
    assert.match(describeStats(t), /^ {2}stage +runs +tokens +per run +output +cost$/m);
    assert.match(describeStats(t), /^ {2}model +runs +tokens +per run +output +cost$/m);
  });

  it('leaves the cost column out of a token table when no run reported a cost', () => {
    const run = (min: number, issue: number, stage: string, tokens: number) =>
      e(min, issue, { kind: 'report', stage, valid: true, usage: { tokens, output: tokens / 10, source: 'transcript', model: 'claude-opus-5-5' } } as JournalEvent);
    const text = describeStats(stats([run(5, 1, 'build', 1000), run(9, 1, 'build', 3000)]));
    assert.match(text, /^ {2}stage +runs +tokens +per run +output$/m);
    assert.match(text, /^ {2}model +runs +tokens +per run +output$/m);
    assert.match(text, /^ {2}build +2 +4k +2k +400$/m);
    assert.doesNotMatch(text, /cost/);
  });

  it('shows no job for an issue that was only ever held back', () => {
    const t = stats([e(0, 5, { kind: 'waiting', on: [4] }), e(1, 5, { kind: 'waiting', on: [4], error: 'x' })]);
    assert.deepEqual(t.jobs, []);
  });

  describe('review findings', () => {
    const f = (min: number, issue: number, reviewer: string, severity: 'must' | 'should', to: 'builder' | 'pr', addressed?: boolean) =>
      e(min, issue, { kind: 'finding', reviewer, severity, file: 'a.ts', line: 1, summary: 's', to, ...(addressed === undefined ? {} : { addressed }) });
    const t = stats([
      f(1, 1, 'ux', 'must', 'builder', true),
      f(2, 1, 'code', 'should', 'builder', false),
      f(3, 1, 'code', 'must', 'builder', true),
      f(4, 2, 'code', 'must', 'builder', false),
      f(5, 2, 'code', 'must', 'pr'),
      f(6, 2, 'code', 'must', 'builder'),
      f(7, 2, 'lint', 'should', 'pr'),
    ]);

    it('counts per reviewer and severity, sorted by reviewer then must before should', () => {
      assert.deepEqual(t.findings, [
        { reviewer: 'code', severity: 'must', findings: 4, addressed: 1, not_addressed: 1, unknown: 2 },
        { reviewer: 'code', severity: 'should', findings: 1, addressed: 0, not_addressed: 1, unknown: 0 },
        { reviewer: 'lint', severity: 'should', findings: 1, addressed: 0, not_addressed: 0, unknown: 1 },
        { reviewer: 'ux', severity: 'must', findings: 1, addressed: 1, not_addressed: 0, unknown: 0 },
      ]);
    });

    it('prints the table with right-aligned numbers and an empty share when nothing was judged', () => {
      const text = describeStats(t);
      assert.match(text, /^Review findings \(addressed: the next build changed the finding's lines\)$/m);
      assert.match(text, /^ {2}reviewer +severity +findings +addressed +not addressed +unknown +share$/m);
      assert.match(text, /^ {2}code +must +4 +1 +1 +2 +50%$/m);
      assert.match(text, /^ {2}code +should +1 +0 +1 +0 +0%$/m);
      assert.match(text, /^ {2}lint +should +1 +0 +0 +1$/m);
      assert.ok(text.indexOf('Review findings') > text.indexOf('Tokens per stage') && text.indexOf('Review findings') < text.indexOf('Merges per day'));
    });

    it('says none yet without finding entries', () => {
      assert.match(describeStats(stats([])), /^Review findings .*\n {2}none yet$/m);
    });
  });
});
