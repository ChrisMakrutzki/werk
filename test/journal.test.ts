import assert from 'node:assert/strict';
import { describe as suite, it } from 'node:test';
import { describe, type JournalEntry } from '../src/journal.js';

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

suite('describe: stopped', () => {
  const at = '2026-01-01T10:00:00Z';
  it('says who stopped, why and the reason', () => {
    assert.match(describe({ at, issue: 7, kind: 'stopped', stage: 'build', why: 'stall', reason: 'build stalled: no event from the agent for 15 minutes; werk stopped it' } as JournalEntry), /#7  build stopped \(stall\): build stalled: no event from the agent for 15 minutes; werk stopped it$/);
    assert.match(describe({ at, issue: 7, kind: 'stopped', stage: 'review', reviewer: 'code', why: 'loop', reason: 'looped', session: 's1' } as JournalEntry), /#7  review \(code\) stopped \(loop\): looped$/);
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
