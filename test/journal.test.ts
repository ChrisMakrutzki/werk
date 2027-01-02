import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe as suite, it } from 'node:test';
import { actionKey, describe, Journal, type JournalEntry, runningActions, startedSinceClaim } from '../src/journal.js';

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

suite('describe: spec-edited', () => {
  it('names the spec file', () => {
    assert.match(describe({ at: '2026-01-01T00:00:00.000Z', issue: 7, kind: 'spec-edited', path: '/p/.werk/state/7/spec.md' }), /#7  spec edited \(\/p\/\.werk\/state\/7\/spec\.md\)$/);
  });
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
    assert.equal(startedSinceClaim(entries, { issue: 1 }, 'build'), true);
    assert.equal(startedSinceClaim(entries, { issue: 1 }, 'review', 'code'), true);
    assert.equal(startedSinceClaim(entries, { issue: 1 }, 'review', 'ux'), false);
    assert.equal(startedSinceClaim(entries, { issue: 1 }, 'spec'), false);
    assert.equal(startedSinceClaim(entries, { issue: 2 }, 'build'), false);
    assert.equal(startedSinceClaim([...entries, e(1, { kind: 'claimed', title: 't' })], { issue: 1 }, 'build'), false);
  });
});

suite('Journal: subjects', () => {
  const journalIn = () => {
    const root = mkdtempSync(join(tmpdir(), 'werk-journal-'));
    return { root, journal: new Journal(root), done: () => rmSync(root, { recursive: true, force: true }) };
  };

  it('writes an issue line as before and a routine line with `routine` instead of `issue`', () => {
    const { journal, done } = journalIn();
    try {
      journal.append({ issue: 12 }, { kind: 'dropped' });
      journal.append({ routine: 'deps' }, { kind: 'started', stage: 'routine', command: 'x' });
      const [a, b] = readFileSync(journal.file, 'utf8').trim().split('\n');
      assert.match(a!, /^\{"at":"[^"]+","issue":12,"kind":"dropped"\}$/);
      assert.match(b!, /^\{"at":"[^"]+","routine":"deps","kind":"started","stage":"routine","command":"x"\}$/);
      assert.ok(!b!.includes('"issue"'));
    } finally {
      done();
    }
  });

  it('reads an old journal unchanged and skips a line with neither field', () => {
    const { journal, done } = journalIn();
    try {
      mkdirSync(join(journal.file, '..'), { recursive: true });
      writeFileSync(journal.file, '{"at":"2026-01-01T00:00:00.000Z","issue":3,"kind":"claimed","title":"t"}\n{"at":"2026-01-01T00:00:01.000Z","kind":"dropped"}\n{"at":"2026-01-01T00:00:02.000Z","issue":3,"kind":"dropped"}\n');
      assert.deepEqual(journal.read().map((e) => [e.issue, e.kind]), [[3, 'claimed'], [3, 'dropped']]);
    } finally {
      done();
    }
  });

  it('finds the last entry of a kind by subject', () => {
    const { journal, done } = journalIn();
    try {
      journal.append({ issue: 1 }, { kind: 'checks', pr: 5, state: 'pending', detail: 'a' });
      journal.append({ routine: 'deps' }, { kind: 'abandoned', stage: 'routine', error: 'x' });
      journal.append({ issue: 1 }, { kind: 'checks', pr: 5, state: 'passing', detail: 'b' });
      assert.equal(journal.last({ issue: 1 }, 'checks')?.detail, 'b');
      assert.equal(journal.last({ routine: 'deps' }, 'abandoned')?.error, 'x');
      assert.equal(journal.last({ routine: 'deps' }, 'checks'), undefined);
      assert.equal(journal.last({ issue: 2 }, 'checks'), undefined);
    } finally {
      done();
    }
  });
});

suite('actionKey', () => {
  it('keeps the issue key', () => {
    assert.equal(actionKey({ issue: 12 }, 'build'), '12|build|');
    assert.equal(actionKey({ issue: 12 }, 'review', 'code'), '12|review|code');
  });
  it('names a routine', () => assert.equal(actionKey({ routine: 'deps' }, 'routine'), 'routine:deps|routine|'));
});

suite('runningActions: routines', () => {
  const at = '2026-12-11T10:00:00Z';
  const routine = (ev: Record<string, unknown>): JournalEntry => ({ at, routine: 'deps', ...ev }) as JournalEntry;
  const issue = (n: number, ev: Record<string, unknown>): JournalEntry => ({ at, issue: n, ...ev }) as JournalEntry;
  const keys = (entries: JournalEntry[]) => [...runningActions(entries).keys()];
  const started = routine({ kind: 'started', stage: 'routine' });

  it('keeps a routine through issue transitions, drops, gates and whole-round reports', () => {
    assert.deepEqual(
      keys([started, issue(1, { kind: 'transition', from: 'build', to: 'gate', event: 'build' }), issue(1, { kind: 'dropped' }), issue(1, { kind: 'gate', pass: true, duration_ms: 1, log: 'l' }), issue(1, { kind: 'report', stage: 'review', valid: true })]),
      ['routine:deps|routine|'],
    );
  });
  it('keeps it through an invalid report and ends it at a valid report', () => {
    assert.deepEqual(keys([started, routine({ kind: 'report', stage: 'routine', valid: false, error: 'x' })]), ['routine:deps|routine|']);
    assert.deepEqual(keys([started, routine({ kind: 'report', stage: 'routine', valid: true })]), []);
  });
  it('ends it at abandoned', () => assert.deepEqual(keys([started, routine({ kind: 'abandoned', stage: 'routine', error: 'x' })]), []));
  it('does not end an issue action', () => assert.deepEqual(keys([issue(1, { kind: 'started', stage: 'build' }), routine({ kind: 'report', stage: 'build', valid: true })]), ['1|build|']));
});

suite('startedSinceClaim: routines', () => {
  it('looks at the whole journal', () => {
    const entries = [{ at: 't', routine: 'deps', kind: 'started', stage: 'routine' }, { at: 't', issue: 1, kind: 'claimed', title: 'x' }] as JournalEntry[];
    assert.equal(startedSinceClaim(entries, { routine: 'deps' }, 'routine'), true);
    assert.equal(startedSinceClaim(entries, { routine: 'other' }, 'routine'), false);
  });
});

suite('describe: routines', () => {
  it('labels a routine entry', () => {
    assert.match(describe({ at: '2026-01-01T00:00:00.000Z', routine: 'deps', kind: 'abandoned', stage: 'routine', error: 'x' }), /  routine deps  routine left for a person: x$/);
  });
});

suite('describe: filed and attempt', () => {
  it('describes a filed line with the issue number and fingerprint', () => {
    assert.match(describe({ at: '2026-01-01T00:00:00.000Z', routine: 'flaky', kind: 'filed', fp: 'a-b', number: 41, title: 'Flaky test' } as JournalEntry), /routine flaky {2}filed #41 \(fp a-b\): Flaky test$/);
  });

  it('writes a filed line with `number`, not `issue`, so it stays a routine entry', () => {
    const root = mkdtempSync(join(tmpdir(), 'werk-journal-'));
    try {
      const journal = new Journal(root);
      journal.append({ routine: 'flaky' }, { kind: 'started', stage: 'routine', attempt: 'abc', command: 'x' });
      journal.append({ routine: 'flaky' }, { kind: 'filed', fp: 'a', number: 7, title: 'T' });
      const [a, b] = readFileSync(journal.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(a!.attempt, 'abc');
      assert.deepEqual([b!.routine, b!.number, 'issue' in b!], ['flaky', 7, false]);
      assert.equal(journal.read().length, 2);
      assert.equal(journal.last({ routine: 'flaky' }, 'filed')?.number, 7);
      assert.equal(journal.last({ issue: 7 }, 'filed'), undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

suite('describe: land', () => {
  const at = '2026-01-01T10:00:00Z';
  it('prints the commit and the branch, the refusal and the wait', () => {
    assert.match(describe({ at, issue: 7, kind: 'effect', effect: 'land', commit: 'abc123', branch: 'main' }), /#7  land abc123 main$/);
    assert.match(describe({ at, issue: 7, kind: 'land-refused', gated: 'b1', detail: 'main is b2, the gate passed on b1' }), /#7  land refused: main is b2, the gate passed on b1$/);
    assert.match(describe({ at, issue: 7, kind: 'land-waiting', reason: 'the main checkout has changes' }), /#7  land waiting: the main checkout has changes$/);
    assert.match(describe({ at, issue: 7, kind: 'approved', by: 'Ada', head: 'abc' }), /#7  approved by Ada at abc$/);
  });
});
