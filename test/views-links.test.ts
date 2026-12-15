// The detail view and the full gate log never show what a planted link or FIFO points at.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { detailSections, fullGateLog, gateLogFile, jobRows } from '../src/views/model.js';
import { fixtureProject } from './views-fixture.js';

let p: ReturnType<typeof fixtureProject>;
beforeEach(() => (p = fixtureProject()));
afterEach(() => rmSync(p.root, { recursive: true, force: true }));

const MARKER = 'SECRET-MARKER';
const detail = () => {
  const row = jobRows(p.snap, p.live, true).find((r) => r.job.issue === 13)!;
  return detailSections(p.snap, row, p.live).flatMap((s) => [...(s.lines ?? []), ...(s.markdown?.split('\n') ?? [])]);
};

describe('views and planted links', () => {
  it('a gate.log link shows an error line, never the target', () => {
    const target = join(p.root, 'target');
    writeFileSync(target, `${MARKER}\n`);
    const log = gateLogFile(p.root, 13);
    rmSync(log);
    symlinkSync(target, log);
    for (const lines of [detail(), fullGateLog(p.root, 13)]) {
      assert.ok(!lines.some((l) => l.includes(MARKER)));
      assert.ok(lines.some((l) => /not a regular file/.test(l)));
    }
  });

  it('a spec.md link shows no target content', () => {
    const target = join(p.root, 'target');
    writeFileSync(target, `${MARKER}\n`);
    const spec = join(p.root, '.werk', 'state', '13', 'spec.md');
    rmSync(spec);
    symlinkSync(target, spec);
    assert.ok(!detail().some((l) => l.includes(MARKER)));
  });

  it('a FIFO as gate.log does not hang', () => {
    const log = gateLogFile(p.root, 13);
    rmSync(log);
    assert.equal(spawnSync('mkfifo', [log]).status, 0);
    assert.ok(fullGateLog(p.root, 13).some((l) => /not a regular file/.test(l)));
  });

  it('a missing gate.log is still "no gate log yet"', () => {
    rmSync(gateLogFile(p.root, 13));
    assert.deepEqual(fullGateLog(p.root, 13), ['(no gate log yet)']);
    assert.ok(!detail().some((l) => /gate log/.test(l)));
  });

  it('an unreadable state folder shows the error instead of throwing', { skip: process.getuid?.() === 0 }, () => {
    const dir = join(p.root, '.werk', 'state', '13');
    chmodSync(dir, 0o000);
    try {
      for (const lines of [detail(), fullGateLog(p.root, 13)]) assert.ok(lines.some((l) => /EACCES|permission denied/i.test(l)), lines.join('\n'));
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});
