import assert from 'node:assert/strict';
import { describe as suite, it } from 'node:test';
import { describe, type JournalEntry, runningActions, startedSinceClaim } from '../src/journal.js';

const repro = (over: Record<string, unknown> = {}) =>
  describe({ at: '2026-01-01T00:00:00.000Z', issue: 7, kind: 'repro', reproduced: true, files: ['test/a.test.ts'], duration_ms: 1000, ...over } as JournalEntry);

suite('describe: repro', () => {
  it('says killed when there is no exit code, timeout or signal', () => {
    const line = repro();
    assert.match(line, /\(killed\)/);
    assert.doesNotMatch(line, /undefined/);
  });
  it('names the signal', () => assert.match(repro({ signal: 'SIGTERM' }), /\(killed by SIGTERM\)/));
  it('prints the exit code, including 0', () => {
    assert.match(repro({ exit_code: 1 }), /\(exit 1\)/);
    assert.match(repro({ exit_code: 0 }), /\(exit 0\)/);
  });
  it('says timed out', () => assert.match(repro({ timed_out: true }), /\(timed out\)/));
});

suite('describe: waiting', () => {
  it('names the overlapping files', () => {
    assert.match(describe({ at: '2026-01-01T00:00:00.000Z', issue: 7, kind: 'waiting', on: [12, 14], files: ['README.md', 'src/engine.ts'] }), /#7  waiting on #12, #14: overlapping files README\.md, src\/engine\.ts$/);
  });
});

suite('describe: stopped', () => {
  const at = '2026-01-01T10:00:00Z';
  it('says who stopped, why and the reason', () => {
    assert.match(describe({ at, issue: 7, kind: 'stopped', stage: 'build', why: 'stall', reason: 'build stalled: no event from the agent for 15 minutes; werk stopped it' } as JournalEntry), /#7  build stopped \(stall\): build stalled: no event from the agent for 15 minutes; werk stopped it$/);
    assert.match(describe({ at, issue: 7, kind: 'stopped', stage: 'review', reviewer: 'code', why: 'loop', reason: 'looped', session: 's1' } as JournalEntry), /#7  review \(code\) stopped \(loop\): looped$/);
  });
});

suite('describe: update-checkout', () => {
  const at = '2026-01-01T10:00:00Z';
  it('prints the reason after the effect', () => {
    assert.match(describe({ at, issue: 7, kind: 'effect', effect: 'update-checkout', branch: 'main', reason: 'working tree has local changes' }), /update-checkout main: working tree has local changes$/);
    assert.match(describe({ at, issue: 7, kind: 'effect', effect: 'update-checkout', branch: 'main' }), /update-checkout main$/);
  });
  it('prints the after-update outcome after the effect', () => {
    assert.match(describe({ at, issue: 7, kind: 'effect', effect: 'update-checkout', branch: 'main', after_update: 'ok' }), /update-checkout main \(after-update ok\)$/);
    assert.match(describe({ at, issue: 7, kind: 'effect', effect: 'update-checkout', branch: 'main', after_update: 'boom' }), /update-checkout main \(after-update failed: boom\)$/);
  });
});

suite('describe: entries of old journals', () => {
  const at = '2026-01-01T10:00:00Z';
  it('describes a needs-you entry', () => {
    assert.match(describe({ at, issue: 7, kind: 'needs-you', stage: 'build', session: 'ag1' }), /#7  build needs you in pal \(ag1\)$/);
  });

  it("describes a pal-sandbox entry as governed by pal's [sandbox]", () => {
    assert.match(describe({ at, issue: 7, kind: 'pal-sandbox', stage: 'build', sandbox: 'box' }), /#7  build sandboxed by pal's \[sandbox\]; profile sandbox "box" only requires it, \[sandboxes\.box\] runs its gate and checks$/);
    assert.match(describe({ at, issue: 7, kind: 'pal-sandbox', stage: 'build' }), /#7  build sandboxed by pal's \[sandbox\] \(the profile has no sandbox\)$/);
  });

  it('still reads a started entry with a claude_dir', () => {
    assert.match(describe({ at, issue: 7, kind: 'started', stage: 'build', session: 's', claude_dir: '/c', profile: 'p', model: 'm' }), /#7  started build: profile p, model m, session s$/);
  });
});

suite('runningActions', () => {
  const e = (issue: number, ev: Record<string, unknown>): JournalEntry => ({ at: '2026-12-11T10:00:00Z', issue, ...ev }) as JournalEntry;
  const started = (issue: number, stage: string, reviewer?: string) => e(issue, { kind: 'started', stage, ...(reviewer ? { reviewer } : {}) });
  const keys = (entries: JournalEntry[]) => [...runningActions(entries).keys()];

  it('has a started action', () => assert.deepEqual(keys([started(1, 'build'), started(2, 'review', 'code')]), ['1|build|', '2|review|code']));
  it('keeps an action whose report was invalid', () => assert.deepEqual(keys([started(1, 'build'), e(1, { kind: 'report', stage: 'build', valid: false, error: 'x' })]), ['1|build|']));
  it('ends at a valid report', () => assert.deepEqual(keys([started(1, 'build'), e(1, { kind: 'report', stage: 'build', valid: true })]), []));
  it('ends one reviewer at its report, every review action at a whole-round report', () => {
    assert.deepEqual(keys([started(2, 'review', 'code'), started(2, 'review', 'ux'), e(2, { kind: 'report', stage: 'review', reviewer: 'code', valid: true })]), ['2|review|ux']);
    assert.deepEqual(keys([started(2, 'review', 'code'), started(2, 'review', 'ux'), started(3, 'review', 'code'), e(2, { kind: 'report', stage: 'review', valid: true })]), ['3|review|code']);
  });
  it('ends at abandoned for that action only', () => {
    assert.deepEqual(keys([started(1, 'review', 'code'), started(1, 'review', 'ux'), e(1, { kind: 'abandoned', stage: 'review', reviewer: 'code', error: 'x' })]), ['1|review|ux']);
  });
  it('ends at a transition or a drop of the issue', () => {
    assert.deepEqual(keys([started(1, 'build'), started(2, 'build'), e(1, { kind: 'transition', from: 'build', to: 'gate', event: 'build' }), e(2, { kind: 'dropped' })]), []);
  });
});

suite('startedSinceClaim', () => {
  const e = (issue: number, ev: Record<string, unknown>): JournalEntry => ({ at: '2026-12-11T10:00:00Z', issue, ...ev }) as JournalEntry;
  it('is true only for the same action after the last claim', () => {
    const entries = [e(1, { kind: 'claimed', title: 't' }), e(1, { kind: 'started', stage: 'build' }), e(1, { kind: 'started', stage: 'review', reviewer: 'code' })];
    assert.equal(startedSinceClaim(entries, 1, 'build'), true);
    assert.equal(startedSinceClaim(entries, 1, 'review', 'code'), true);
    assert.equal(startedSinceClaim(entries, 1, 'review', 'ux'), false);
    assert.equal(startedSinceClaim(entries, 1, 'spec'), false);
    assert.equal(startedSinceClaim(entries, 2, 'build'), false);
    assert.equal(startedSinceClaim([...entries, e(1, { kind: 'claimed', title: 't' })], 1, 'build'), false);
  });
});
