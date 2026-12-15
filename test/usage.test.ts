// Token usage: the usage file shapes, and Claude Code transcripts found by session or worktree.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { describe as line } from '../src/journal.js';
import { claudeProjectDir, findTranscripts, formatTokens, parseUsageFile, transcriptUsage } from '../src/usage.js';

const T = Date.parse('2026-12-12T10:00:00Z');
const msg = (min: number, id: string, usage: object, model = 'claude-sonnet-5-5') =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(T + min * 60e3).toISOString(), message: { id, model, usage } });

describe('usage', () => {
  it("reads werk's own usage file and claude -p's JSON", () => {
    assert.deepEqual(parseUsageFile('{"tokens": 1200, "output": 30, "cost_usd": 0.1, "extra": 1}'), { tokens: 1200, output: 30, cost_usd: 0.1, source: 'file' });
    assert.deepEqual(parseUsageFile('{"type":"result","total_cost_usd":0.2,"usage":{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":3,"cache_creation_input_tokens":4}}'), {
      tokens: 10,
      input: 1,
      output: 2,
      cache_read: 3,
      cache_write: 4,
      cost_usd: 0.2,
      source: 'file',
    });
    assert.equal(parseUsageFile('not json'), null);
    assert.equal(parseUsageFile('{"tokens": -1}'), null);
  });

  it('counts each transcript message once, inside the run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-usage-'));
    const file = join(dir, 's.jsonl');
    const u = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };
    writeFileSync(
      file,
      [
        msg(-5, 'before', u),
        msg(1, 'a', u),
        msg(1, 'a', u), // the same message, streamed in two parts
        msg(2, 'b', { ...u, output_tokens: 50 }, 'claude-opus-5-5'),
        JSON.stringify({ type: 'user', timestamp: new Date(T + 3 * 60e3).toISOString(), message: { content: 'hi' } }),
        'not json',
      ].join('\n'),
    );
    const got = transcriptUsage([file], T, T + 10 * 60e3)!;
    assert.deepEqual({ ...got, model: undefined }, { tokens: 115 + 160, input: 20, output: 55, cache_read: 200, cache_write: 0, model: undefined, source: 'transcript' });
    assert.equal(got.model, 'claude-opus-5-5', 'the model that used most');
    assert.equal(transcriptUsage([file], T + 60 * 60e3, T + 70 * 60e3), null);
  });

  it("finds a driver's subagent by its handle, and a build's sessions by its worktree", () => {
    const config = mkdtempSync(join(tmpdir(), 'werk-claude-'));
    process.env.CLAUDE_CONFIG_DIR = config;
    try {
      const root = '/work/app';
      const wt = '/work/app.feature-x-#7';
      assert.equal(claudeProjectDir(wt), join(config, 'projects', '-work-app-feature-x--7'));
      const sub = join(claudeProjectDir(root), 'driver-session', 'subagents');
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, 'agent-abc123.jsonl'), '');
      const builder = claudeProjectDir(wt);
      mkdirSync(join(builder, 's1', 'subagents'), { recursive: true });
      writeFileSync(join(builder, 's1.jsonl'), '');
      writeFileSync(join(builder, 's1', 'subagents', 'agent-x.jsonl'), '');
      assert.deepEqual(findTranscripts({ root, cwd: root, session: 'abc123', worktreeScan: false }), [join(sub, 'agent-abc123.jsonl')]);
      assert.deepEqual(findTranscripts({ root, cwd: wt, session: 'block:abc', worktreeScan: true }).sort(), [join(builder, 's1.jsonl'), join(builder, 's1', 'subagents', 'agent-x.jsonl')]);
      assert.deepEqual(findTranscripts({ root, cwd: wt, session: null, worktreeScan: false }), []);
      // A driver started in the parent folder: found in another project folder.
      const parent = join(claudeProjectDir('/work'), 'driver-session', 'subagents');
      mkdirSync(parent, { recursive: true });
      writeFileSync(join(parent, 'agent-def456.jsonl'), '');
      writeFileSync(join(config, 'projects', 'stray-file'), '');
      assert.deepEqual(findTranscripts({ root, cwd: root, session: 'def456', worktreeScan: false }), [join(parent, 'agent-def456.jsonl')]);
      assert.deepEqual(findTranscripts({ root, cwd: root, session: 'nowhere', worktreeScan: false }), []);
      // A top-level session in another folder is not picked up.
      writeFileSync(join(claudeProjectDir('/work'), 'top.jsonl'), '');
      assert.deepEqual(findTranscripts({ root, cwd: root, session: 'top', worktreeScan: false }), []);
      // The root folder wins over another folder.
      const other = join(claudeProjectDir('/work'), 'driver-session', 'subagents', 'agent-abc123.jsonl');
      writeFileSync(other, '');
      assert.deepEqual(findTranscripts({ root, cwd: root, session: 'abc123', worktreeScan: false }), [join(sub, 'agent-abc123.jsonl')]);
      // No projects folder at all.
      const empty = mkdtempSync(join(tmpdir(), 'werk-claude-'));
      process.env.CLAUDE_CONFIG_DIR = empty;
      assert.deepEqual(findTranscripts({ root, cwd: root, session: 'def456', worktreeScan: false }), []);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });

  it('reads only the given config dir when a job has its own', () => {
    const mine = mkdtempSync(join(tmpdir(), 'werk-claude-'));
    const users = mkdtempSync(join(tmpdir(), 'werk-claude-'));
    const wt = '/work/wt';
    for (const [dir, name] of [[mine, 'own.jsonl'], [users, 'users.jsonl']] as const) {
      mkdirSync(claudeProjectDir(wt, dir), { recursive: true });
      writeFileSync(join(claudeProjectDir(wt, dir), name), '');
    }
    process.env.CLAUDE_CONFIG_DIR = users;
    try {
      assert.deepEqual(findTranscripts({ root: '/work', cwd: wt, worktreeScan: true, configDir: mine }), [join(claudeProjectDir(wt, mine), 'own.jsonl')]);
      assert.deepEqual(findTranscripts({ root: '/work', cwd: wt, session: 'own', worktreeScan: false, configDir: mine }), [join(claudeProjectDir(wt, mine), 'own.jsonl')]);
      assert.deepEqual(findTranscripts({ root: '/work', cwd: wt, session: 'users', worktreeScan: false, configDir: mine }), [], 'a session in the user\'s dir is not looked for');
      assert.deepEqual(findTranscripts({ root: '/work', cwd: wt, worktreeScan: true }), [join(claudeProjectDir(wt, users), 'users.jsonl')]);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });

  it('writes counts short', () => {
    assert.deepEqual([950, 6000, 12_345, 340_000, 999_600, 1_234_567, 23_000_000].map(formatTokens), ['950', '6k', '12.3k', '340k', '1M', '1.2M', '23M']);
    const text = line({ at: '2026-12-12T10:00:00Z', issue: 7, kind: 'report', stage: 'build', valid: true, usage: { tokens: 6000, cost_usd: 0.42, source: 'file' } });
    assert.match(text, /#7  report build: valid; 6k tokens \(\$0\.42\)$/);
  });
});
