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
    const f = (min: number, issue: number, reviewer: string, severity: 'must' | 'should', to: 'builder' | 'pr', addressed?: boolean, outside?: true) =>
      e(min, issue, { kind: 'finding', reviewer, severity, file: 'a.ts', line: 1, summary: 's', to, ...(addressed === undefined ? {} : { addressed }), ...(outside ? { outside_diff: true as const } : {}) });
    const t = stats([
      f(1, 1, 'ux', 'must', 'builder', true),
      f(2, 1, 'code', 'should', 'builder', false),
      f(3, 1, 'code', 'must', 'builder', true),
      f(4, 2, 'code', 'must', 'builder', false),
      f(5, 2, 'code', 'must', 'pr'),
      f(6, 2, 'code', 'must', 'builder'),
      f(7, 2, 'lint', 'should', 'pr'),
      f(8, 2, 'code', 'must', 'pr', undefined, true),
      f(9, 2, 'code', 'should', 'pr', undefined, true),
    ]);

    it('counts per reviewer and severity, sorted by reviewer then must before should', () => {
      assert.deepEqual(t.findings, [
        { reviewer: 'code', severity: 'must', findings: 5, addressed: 1, not_addressed: 1, unknown: 3, outside_diff: 1 },
        { reviewer: 'code', severity: 'should', findings: 2, addressed: 0, not_addressed: 1, unknown: 1, outside_diff: 1 },
        { reviewer: 'lint', severity: 'should', findings: 1, addressed: 0, not_addressed: 0, unknown: 1, outside_diff: 0 },
        { reviewer: 'ux', severity: 'must', findings: 1, addressed: 1, not_addressed: 0, unknown: 0, outside_diff: 0 },
      ]);
    });

    it('prints the table with right-aligned numbers and an empty share when nothing was judged', () => {
      const text = describeStats(t);
      assert.match(text, /^Review findings \(addressed: the next build changed the finding's lines\)$/m);
      assert.match(text, /^ {2}reviewer +severity +findings +addressed +not addressed +unknown +outside diff +share$/m);
      assert.match(text, /^ {2}code +must +5 +1 +1 +3 +1 +50%$/m);
      assert.match(text, /^ {2}code +should +2 +0 +1 +1 +1 +0%$/m);
      assert.match(text, /^ {2}lint +should +1 +0 +0 +1 +0$/m);
      assert.ok(text.indexOf('Review findings') > text.indexOf('Tokens per stage') && text.indexOf('Review findings') < text.indexOf('Merges per day'));
    });

    it('says none yet without finding entries', () => {
      assert.match(describeStats(stats([])), /^Review findings .*\n {2}none yet$/m);
    });
  });
});

describe('log --stats merged jobs by rounds, and later fixes', () => {
  const rev = (min: number, issue: number) => tr(min, issue, 'review', 'build', 'review');
  const gate = (min: number, issue: number) => e(min, issue, { kind: 'gate', pass: true, duration_ms: 1, log: 'g' });
  const pr = (min: number, issue: number, number: number) => e(min, issue, { kind: 'effect', effect: 'create-pr', pr: { number, url: `u/${number}` } } as JournalEvent);
  const merged = (min: number, issue: number) => tr(min, issue, 'ready-to-merge', 'done', 'merged');
  // #1: 1 review round, 1 gate, PR 85. #2: 1 round, 3 gates, PR 86. #3: 2 rounds, 1 gate, PR 87. #4 still in spec, #5 dropped.
  const journal: JournalEntry[] = [
    pr(1, 1, 85), gate(2, 1), rev(3, 1), merged(10, 1),
    pr(1, 2, 86), gate(2, 2), gate(3, 2), gate(4, 2), rev(5, 2), merged(11, 2),
    pr(1, 3, 87), gate(2, 3), rev(3, 3), rev(4, 3), merged(12, 3),
    tr(1, 4, 'intake', 'spec', 'intake'),
    tr(1, 5, 'intake', 'spec', 'intake'),
    e(2, 5, { kind: 'dropped' } as JournalEvent),
  ];
  const none = { reverts: [], mentions: [] };
  const outcomes = (fixes: Parameters<typeof stats>[1], entries = journal) => {
    const o = stats(entries, fixes).outcomes as any;
    assert.ok(!('error' in o));
    return o;
  };

  it('groups merged jobs by review rounds and gate runs', () => {
    const o = outcomes({ ...none, reverts: [{ sha: 'abc', message: 'Revert "Two (#86)"' }] });
    assert.deepEqual(o.by_review_rounds, [{ count: 1, merged: 2, fixed_later: 1 }, { count: 2, merged: 1, fixed_later: 0 }]);
    assert.deepEqual(o.by_gate_runs, [{ count: 1, merged: 2, fixed_later: 0 }, { count: 3, merged: 1, fixed_later: 1 }]);
    assert.deepEqual(o.fixed, [{ issue: 2, pr: 86, by: { kind: 'revert', sha: 'abc' } }]);
  });

  it('matches reverts on the subject and the PR number', () => {
    const marked = (message: string) => outcomes({ ...none, reverts: [{ sha: 's', message }] }).fixed.map((f: any) => f.issue);
    assert.deepEqual(marked('Revert "X (#85)"\n\nbody'), [1]);
    assert.deepEqual(marked('Revert "X (#850)"'), []);
    assert.deepEqual(marked('Reverts owner/repo#85'), [1]);
    assert.deepEqual(marked('Add X (#85)\n\nRevert of nothing'), []);
    assert.deepEqual(marked('revert "X (#85)"'), []);
  });

  it('matches follow-ups created after the merge, not the job’s own PR', () => {
    const marked = (...ms: { number: number; created: string; body: string }[]) => outcomes({ ...none, mentions: ms }).fixed.map((f: any) => [f.issue, f.by.number]);
    assert.deepEqual(marked({ number: 90, created: at(20), body: 'Fixes #1' }), [[1, 90]]);
    assert.deepEqual(marked({ number: 91, created: at(20), body: 'a follow up to #87' }), [[3, 91]]);
    assert.deepEqual(marked({ number: 92, created: at(5), body: 'Fixes #1' }), []);
    assert.deepEqual(marked({ number: 85, created: at(20), body: 'Fixes #1' }), []);
    assert.deepEqual(marked({ number: 93, created: at(20), body: 'Closes #1' }), []);
    assert.deepEqual(marked({ number: 94, created: at(20), body: 'Fixes #10' }), []);
    assert.deepEqual(marked({ number: 95, created: at(20), body: 'Follow-up to #1.' }), [[1, 95]]);
    assert.deepEqual(marked({ number: 96, created: at(20), body: 'Prefixes #1' }), []);
    assert.deepEqual(marked({ number: 97, created: at(20), body: 'Unfixes #1' }), []);
    assert.deepEqual(marked({ number: 98, created: at(20), body: 'xfollow-up to #87' }), []);
    assert.deepEqual(marked({ number: 99, created: at(20), body: 'See (fixes #1)' }), [[1, 99]]);
    assert.deepEqual(marked({ number: 100, created: at(20), body: 'Follow-up to W-1 (PR #87): the `code` reviewer' }), [[1, 100]]);
    assert.deepEqual(marked({ number: 101, created: at(20), body: 'fixes w-1' }), [[1, 101]]);
    assert.deepEqual(marked({ number: 102, created: at(20), body: 'Follow-up to W-10' }), []);
  });

  it('counts a job with a revert and a follow-up once', () => {
    const o = outcomes({ reverts: [{ sha: 's', message: 'Revert "X (#85)"' }], mentions: [{ number: 90, created: at(20), body: 'Fixes #1' }] });
    assert.equal(o.fixed.length, 1);
    assert.deepEqual(o.by_review_rounds[0], { count: 1, merged: 2, fixed_later: 1 });
  });

  it('has no outcomes without lookup data; prints the error under both headings', () => {
    assert.equal('outcomes' in stats(journal), false);
    const text = describeStats(stats(journal, { error: 'boom' }));
    assert.equal(text.match(/^ {2}could not look for later fixes: boom$/gm)?.length, 2);
    assert.match(text, /^Merged jobs by review rounds \(fixed later: reverted, or a later issue or PR says Fixes\/Follow-up to\)$/m);
    assert.match(text, /^Merged jobs by gate runs /m);
    assert.equal(text.replace(/\nMerged jobs by review rounds[\s\S]*?(?=\nMerges per day)/, ''), describeStats(stats(journal)));
  });

  it('says none yet without merged jobs', () => {
    const text = describeStats(stats([], none));
    assert.equal(text.match(/^Merged jobs by .*\n {2}none yet$/gm)?.length, 2);
  });

  it('prints both tables, between the findings and the merges', () => {
    const text = describeStats(stats(journal, { ...none, reverts: [{ sha: 'abc', message: 'Revert "Two (#86)"' }] }));
    assert.match(
      text,
      /Merged jobs by review rounds .*\n {2}review rounds  merged  fixed later  clean  clean share\n {14}1       2            1      1          50%\n {14}2       1            0      1         100%\n\nMerged jobs by gate runs .*\n {2}gate runs  merged  fixed later  clean  clean share\n {10}1       2            0      2         100%\n {10}3       1            1      0           0%\n\nMerges per day/,
    );
    assert.ok(text.indexOf('Review findings') < text.indexOf('Merged jobs by review rounds'));
  });

  it('rounds the clean share', () => {
    const j = [1, 2, 3].flatMap((n) => [rev(n, n), merged(10 + n, n)]);
    const text = describeStats(stats(j, { ...none, mentions: [{ number: 90, created: at(30), body: 'Fixes #1' }] }));
    assert.match(text, / {2}1 {7}3 {12}1 {6}2 {10}67%/);
  });
});

describe('log --stats recurring', () => {
  const fin = (min: number, issue: number, reviewer: string, severity: 'must' | 'should', file: string, summary: string) =>
    e(min, issue, { kind: 'finding', reviewer, severity, file, line: 1, summary, to: 'builder' });
  const gate = (min: number, issue: number, pass: boolean, timed_out?: boolean) => e(min, issue, { kind: 'gate', pass, duration_ms: 1, log: 'g', ...(timed_out ? { timed_out } : {}) });
  const check = (min: number, issue: number, reviewer: string, pass: boolean) => e(min, issue, { kind: 'check', reviewer, pass, duration_ms: 1, log: 'c' });
  const j: JournalEntry[] = [
    fin(1, 1, 'code', 'must', 'src/a.ts', 'one'),
    fin(2, 1, 'sec', 'should', 'src/a.ts', 'one b'),
    fin(3, 2, 'code', 'should', 'src/a.ts', 'two'),
    fin(4, 3, 'sec', 'must', 'src/a.ts', 'three'),
    fin(5, 3, 'code', 'must', 'src/b.ts', 'only b'),
    fin(6, 3, 'lint', 'must', '', 'no file'),
    gate(7, 4, false),
    gate(8, 4, false, true),
    gate(9, 4, true),
    gate(10, 5, false),
    check(11, 6, 'lint', false),
    check(12, 6, 'lint', false),
    check(13, 6, 'types', false),
    gate(14, 6, false),
    gate(15, 6, false),
  ];
  const r = stats(j).recurring;

  it('counts distinct jobs per file with every finding', () => {
    assert.deepEqual(r.files.map((f) => [f.file, f.jobs, f.issues]), [['src/a.ts', 3, [1, 2, 3]], ['src/b.ts', 1, [3]]]);
    assert.deepEqual(r.files[0]!.findings.map((f) => [f.issue, f.summary]), [[1, 'one'], [1, 'one b'], [2, 'two'], [3, 'three']]);
    assert.ok(!r.files.some((f) => f.file === ''));
  });

  it('counts distinct jobs per reviewer, files or not', () => {
    assert.deepEqual(r.lanes.map((l) => [l.reviewer, l.jobs, l.issues]), [['code', 3, [1, 2, 3]], ['sec', 2, [1, 3]], ['lint', 1, [3]]]);
  });

  it('lists jobs whose gate or check failed more than once, per name', () => {
    assert.deepEqual(r.failures, [
      { issue: 4, kind: 'gate', name: 'gate', failures: 2 },
      { issue: 6, kind: 'gate', name: 'gate', failures: 2 },
      { issue: 6, kind: 'check', name: 'lint', failures: 2 },
    ]);
  });

  it('leaves out entries before the cutoff', () => {
    const cutoff = Date.parse(at(3));
    const s = stats(j.filter((x) => Date.parse(x.at) >= cutoff));
    assert.deepEqual(s.recurring.files[0]!.issues, [2, 3]);
    assert.equal(s.recurring.lanes.find((l) => l.reviewer === 'sec')!.jobs, 1);
  });

  it('prints rows of 2 jobs or more after the review findings', () => {
    const t = describeStats(stats(j));
    assert.match(t, /^ {2}src\/a\.ts +3 +#1, #2, #3$/m);
    assert.match(t, /^ {4}#1 code \[must\]: one$/m);
    assert.doesNotMatch(t, /src\/b\.ts/);
    assert.match(t, /^ {2}code +3 +#1, #2, #3$/m);
    assert.doesNotMatch(t, /^ {2}lint +1/m);
    assert.match(t, /^ {2} *#4 +gate +2$/m);
    assert.ok(t.indexOf('Review findings') < t.indexOf('Recurring findings per file') && t.indexOf('Repeated failures') < t.indexOf('Merges per day'));
  });

  it('says none yet for an empty journal', () => {
    const t = describeStats(stats([]));
    for (const h of ['Recurring findings per file', 'Recurring findings per reviewer', 'Repeated failures']) assert.match(t, new RegExp(`${h}[^\\n]*\\n {2}none yet`));
  });
});

describe('routine entries', () => {
  const routine = (min: number, ev: JournalEvent): JournalEntry => ({ at: at(min), routine: 'deps', ...ev }) as JournalEntry;

  it('are left out of every count', () => {
    const extra = [routine(1, { kind: 'started', stage: 'routine', command: 'x' }), routine(2, { kind: 'report', stage: 'routine', valid: true, usage: { tokens: 99, source: 'stream' } }), routine(3, { kind: 'abandoned', stage: 'routine', error: 'x' })];
    assert.deepEqual(stats([...journal, ...extra]), stats(journal));
  });
});
