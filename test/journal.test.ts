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
