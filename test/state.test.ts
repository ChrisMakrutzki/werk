// StateStore.remove clears one issue's state, job dir and live-log folder, and leaves other issues alone.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { StateStore } from '../src/state.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-state-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('StateStore.remove', () => {
  it("clears the issue's live-log folder and keeps another issue's", () => {
    const store = new StateStore(root);
    const write = (issue: number, content: string) => {
      const file = store.liveLogFile(issue, 'build');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    };
    const log7 = write(7, 'seven\n');
    const log8 = write(8, 'eight\n');
    assert.ok(existsSync(log7));

    store.remove(7);

    assert.equal(existsSync(join(root, '.werk', 'state', 'live', '7')), false);
    assert.equal(readFileSync(log8, 'utf8'), 'eight\n');
    assert.doesNotThrow(() => store.remove(9));
  });
});
