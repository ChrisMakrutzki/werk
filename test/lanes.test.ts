import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { flagCheck } from '../src/doctor.js';
import { findTemplate, SHIPPED_PROMPTS } from '../src/prompts.js';
import { routeReviewers } from '../src/routing.js';
import type { IntakeResult } from '../src/results.js';
import { config } from './helpers.js';

const repo = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));

interface Lane {
  name: string;
  summary: string;
  agent: string;
  flags: unknown[];
  paths: string[];
  hints: string[];
}

const catalogue = parse(readFileSync(repo('skills/werk-setup/reviewers.toml'), 'utf8')) as unknown as { lanes: Lane[] };
const lanes = catalogue.lanes;
const EXPECTED = ['ux', 'ui-design', 'security', 'a11y', 'perf', 'api-compat', 'db', 'docs', 'tests', 'deps', 'i18n'];

const cfg = () =>
  config({
    reviewers: [
      { name: 'code', agent: 'fast' },
      ...lanes.map(({ name, agent, flags, paths }) => ({ name, agent, flags, paths })),
    ],
  });

describe('reviewer lane catalogue', () => {
  it('lists the shipped lanes except code', () => {
    assert.deepEqual(lanes.map((l) => l.name).sort(), [...EXPECTED].sort());
  });

  it('gives every lane the same keys', () => {
    for (const l of lanes) {
      assert.deepEqual(Object.keys(l).sort(), ['agent', 'flags', 'hints', 'name', 'paths', 'summary'], l.name);
      assert.ok(l.summary.trim(), `${l.name} summary`);
      assert.ok(l.hints.length > 0 && l.hints.every((h) => h.trim()), `${l.name} hints`);
      assert.ok(['fast', 'balanced', 'strong'].includes(l.agent), `${l.name} agent`);
    }
  });

  it('ships a focus prompt per lane and for code', () => {
    for (const name of ['code', ...lanes.map((l) => l.name)]) {
      const file = repo(`prompts/review-${name}.md`);
      assert.ok(existsSync(file), name);
      const text = readFileSync(file, 'utf8');
      assert.ok(text.trim(), `${name} is empty`);
      assert.ok(!text.includes('{{'), `${name} has a placeholder`);
    }
  });

  it('builds a valid config whose flags all have a meaning', () => {
    const c = cfg();
    assert.equal(c.reviewers.length, EXPECTED.length + 1);
    assert.equal(flagCheck(c).warn, undefined);
  });

  it('routes by paths and flags', () => {
    const c = cfg();
    assert.ok(routeReviewers(c, undefined, ['db/migrations/001_init.sql']).includes('db'));
    assert.ok(routeReviewers(c, undefined, ['package.json']).includes('deps'));
    assert.ok(routeReviewers(c, undefined, ['api/openapi.yaml']).includes('api-compat'));
    assert.ok(routeReviewers(c, undefined, ['src/locales/de.json']).includes('i18n'));
    assert.deepEqual(routeReviewers(c, undefined, ['src/x.ts']), ['code']);
    const intake = { flags: ['a11y'] } as IntakeResult;
    assert.ok(routeReviewers(c, intake, ['src/x.ts']).includes('a11y'));
  });

  it('resolves a shipped lane without a project copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'werk-lanes-'));
    try {
      assert.equal(findTemplate(root, ['review-db']), join(SHIPPED_PROMPTS, 'review-db.md'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
