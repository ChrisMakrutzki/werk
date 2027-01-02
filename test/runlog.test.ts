// The lines `werk run` prints: columns, colour by role, durations, and the journal entries that become lines.

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { JournalEntry } from '../src/journal.js';
import { cost, duration, journalLine, runLine } from '../src/runlog.js';

const AT = new Date(2026, 4, 12, 10, 4, 12);
const time = '10:04:12';
const ESC = '\u001b';
/** A stream that is no terminal. */
const pipe = new PassThrough() as unknown as NodeJS.WriteStream;

let saved: { FORCE_COLOR?: string | undefined; NO_COLOR?: string | undefined };
beforeEach(() => {
  saved = { FORCE_COLOR: process.env.FORCE_COLOR, NO_COLOR: process.env.NO_COLOR };
  delete process.env.FORCE_COLOR;
  delete process.env.NO_COLOR;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('runLine', () => {
  it('aligns time, subject, stage and text', () => {
    assert.equal(runLine({ subject: '#7', stage: 'build', role: 'agent', text: 'started (model m-x)', at: AT }, pipe), `${time}  #7      build           started (model m-x)`);
  });

  it('puts the text of every stage at one column', () => {
    const a = runLine({ subject: '#12', stage: 'review (code)', role: 'agent', text: 'x', at: AT }, pipe);
    const b = runLine({ subject: '#12', stage: 'gate', role: 'werk', text: 'x', at: AT }, pipe);
    assert.equal(a.indexOf('x'), b.indexOf('x'));
  });

  it('keeps a value longer than its column whole, with two spaces after it', () => {
    assert.equal(runLine({ subject: 'routine deps', stage: 'build', text: 'x', at: AT }, pipe), `${time}  routine deps  build           x`);
    assert.equal(runLine({ subject: '#7', stage: 'a-stage-much-longer', text: 'x', at: AT }, pipe), `${time}  #7      a-stage-much-longer  x`);
  });

  it('leaves the stage blank for the werk subject, and pads no empty text', () => {
    assert.equal(runLine({ subject: 'werk', text: 'config reloaded', at: AT }, pipe), `${time}  werk                    config reloaded`);
    assert.equal(runLine({ subject: '#7', stage: 'gate', text: '', at: AT }, pipe), `${time}  #7      gate`);
  });

  it('uses the time it is printed when none is given', () => {
    assert.match(runLine({ subject: 'werk', text: 'x' }, pipe), /^\d\d:\d\d:\d\d {2}werk/);
  });

  it('prints no escape codes without a terminal', () => {
    for (const role of ['agent', 'werk', 'done', 'rejected', 'none'] as const)
      for (const tone of ['plain', 'ok', 'warn', 'bad', 'person'] as const) assert.ok(!runLine({ subject: '#7', stage: 'gate', role, text: 'x', tone, at: AT }, pipe).includes(ESC));
  });

  it('removes control characters from the text', () => {
    const line = runLine({ subject: '#7', stage: 'gate', text: `a${ESC}[31mb\u0007c\td`, at: AT }, pipe);
    assert.ok(!line.includes(ESC) && !line.includes('\u0007') && !line.includes('\t'));
    assert.ok(line.endsWith('a[31mbc d'));
  });

  describe('with colour forced', () => {
    beforeEach(() => {
      process.env.FORCE_COLOR = '1';
    });

    it('wraps each part in its palette colour', () => {
      const line = runLine({ subject: '#7', stage: 'build', role: 'agent', text: 'x', at: AT }, pipe);
      assert.ok(line.includes(`${ESC}[90m${time}${ESC}[`), 'time grey');
      assert.ok(line.includes(`${ESC}[1m#7${ESC}[`), 'subject bold');
      assert.ok(line.includes(`${ESC}[94mbuild${ESC}[`), 'agent stage bright blue');
      assert.ok(runLine({ subject: '#7', stage: 'gate', role: 'werk', text: 'x', at: AT }, pipe).includes(`${ESC}[36mgate${ESC}[`), 'werk stage cyan');
      assert.ok(runLine({ subject: '#7', stage: 'done', role: 'done', text: 'x', at: AT }, pipe).includes(`${ESC}[32mdone${ESC}[`));
      assert.ok(runLine({ subject: '#7', stage: 'rejected', role: 'rejected', text: 'x', at: AT }, pipe).includes(`${ESC}[31mrejected${ESC}[`));
    });

    it('colours the text by tone', () => {
      const text = (tone: 'plain' | 'ok' | 'warn' | 'bad' | 'person') => runLine({ subject: '#7', text: 'x', tone, at: AT }, pipe);
      assert.ok(text('ok').includes(`${ESC}[32mx`));
      assert.ok(text('warn').includes(`${ESC}[33mx`));
      assert.ok(text('bad').includes(`${ESC}[31mx`));
      const person = text('person');
      assert.ok(person.includes(`${ESC}[1m`) && person.includes(`${ESC}[35mx`));
      assert.ok(text('plain').endsWith('  x'));
    });

    it('styles no empty stage', () => {
      assert.ok(!runLine({ subject: 'werk', text: 'x', at: AT }, pipe).includes(`${ESC}[94m`));
    });

    it('still prints no escape codes when NO_COLOR is set', () => {
      process.env.NO_COLOR = '1';
      assert.ok(!runLine({ subject: '#7', stage: 'build', role: 'agent', text: 'x', tone: 'ok', at: AT }, pipe).includes(ESC));
    });
  });
});

describe('duration and cost', () => {
  it('formats a duration as seconds, minutes or hours', () => {
    assert.equal(duration(400), '0s');
    assert.equal(duration(19_000), '19s');
    assert.equal(duration(59_600), '1m00s');
    assert.equal(duration(129_000), '2m09s');
    assert.equal(duration(3_840_000), '1h04m');
  });

  it('formats a cost in dollars', () => {
    assert.equal(cost(0.214), '$0.21');
  });
});

describe('journalLine', () => {
  const ref = (n: number) => `#${n}`;
  const at = '2026-05-12T08:09:15.000Z';
  const entry = (e: object) => ({ at, issue: 7, ...e }) as JournalEntry;
  const line = (e: object) => {
    const l = journalLine(entry(e), ref);
    return l && { subject: l.subject, stage: l.stage, role: l.role, text: l.text, tone: l.tone, at: l.at.toISOString() };
  };

  it('says a PR was opened and marked ready', () => {
    assert.deepEqual(line({ kind: 'effect', effect: 'create-pr', pr: { number: 305, url: 'fixture://pr/305' } }), { subject: '#7', stage: 'pr', role: 'werk', text: 'opened PR #305 fixture://pr/305', tone: 'plain', at });
    assert.equal(line({ kind: 'effect', effect: 'pr-ready', pr: { number: 305, url: 'u' } })?.text, 'marked PR #305 ready');
  });

  it('says a merge and a landing', () => {
    assert.deepEqual(line({ kind: 'effect', effect: 'merge', pr: { number: 305, url: 'u' } }), { subject: '#7', stage: 'merge', role: 'werk', text: 'merged PR #305', tone: 'ok', at });
    assert.equal(line({ kind: 'effect', effect: 'land', commit: 'abc123', branch: 'main' })?.text, 'landed abc123 on main');
    assert.equal(line({ kind: 'effect', effect: 'land' })?.text, 'landed');
  });

  it('skips the other effects', () => {
    assert.equal(line({ kind: 'effect', effect: 'push' }), undefined);
  });

  it('says a held merge only when it lists paths', () => {
    assert.deepEqual(line({ kind: 'merge-hold', paths: ['a.ts', 'b.ts'] }), { subject: '#7', stage: 'merge', role: 'werk', text: 'held: the PR changes a.ts, b.ts; merge it yourself', tone: 'person', at });
    assert.equal(line({ kind: 'merge-hold', paths: [] }), undefined);
  });

  it('says a refused merge and a refused landing', () => {
    assert.deepEqual([line({ kind: 'merge-refused', pr: 1, head: 'aaa', gated: 'bbb' })?.text, line({ kind: 'merge-refused', pr: 1, head: 'aaa', gated: 'bbb' })?.tone], ['refused: the PR head is aaa, the gate passed on bbb', 'bad']);
    assert.deepEqual([line({ kind: 'land-refused', gated: 'g', detail: 'the base moved' })?.text, line({ kind: 'land-refused', gated: 'g', detail: 'the base moved' })?.tone], ['land refused: the base moved', 'bad']);
  });

  it('says a job done or rejected', () => {
    assert.deepEqual(line({ kind: 'transition', from: 'ready-to-merge', to: 'done', event: 'merged' }), { subject: '#7', stage: 'done', role: 'done', text: 'ready-to-merge → done', tone: 'ok', at });
    assert.deepEqual(line({ kind: 'transition', from: 'spec', to: 'rejected', event: 'reject', reason: 'duplicate' }), { subject: '#7', stage: 'rejected', role: 'rejected', text: 'spec → rejected: duplicate', tone: 'bad', at });
    assert.equal(line({ kind: 'transition', from: 'spec', to: 'rejected', event: 'reject' })?.text, 'spec → rejected');
    assert.equal(line({ kind: 'transition', from: 'build', to: 'gate', event: 'report' }), undefined);
  });

  it('skips the entries the report and gate lines already cover, and a routine\'s', () => {
    assert.equal(line({ kind: 'report', stage: 'build', valid: true }), undefined);
    assert.equal(line({ kind: 'started', stage: 'build' }), undefined);
    assert.equal(line({ kind: 'gate', pass: true, duration_ms: 1, log: 'l' }), undefined);
    assert.equal(journalLine({ at, routine: 'deps', kind: 'filed', fp: 'x', number: 1, title: 't' }, ref), undefined);
  });
});
