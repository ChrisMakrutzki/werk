// The skills and the reference name no terminal host.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SKILLS = fileURLToPath(new URL('../../skills/', import.meta.url));
const REFERENCE = fileURLToPath(new URL('../../docs/reference.md', import.meta.url));

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));

describe('docs', () => {
  it('skills and docs/reference.md name no Rex and no rex-crew', () => {
    const all = [...files(SKILLS), REFERENCE];
    assert.ok(all.length > 5);
    for (const f of all) {
      const text = readFileSync(f, 'utf8');
      assert.doesNotMatch(text, /\brex\b/i, f);
      assert.ok(!text.includes('rex-crew'), f);
    }
  });
});
