// Routines, the pure parts: the files, origins and states, due and order, sanitizing, dedup, the filed body.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ConfigError } from '../src/config.js';
import type { JournalEntry } from '../src/journal.js';
import { STATUSES } from '../src/types.js';
import {
  BODY_MAX,
  cleanBody,
  cleanFingerprint,
  cleanTitle,
  collectRoutines,
  decideFiling,
  describeRoutineReport,
  dueOrder,
  earlierIssues,
  fileProposals,
  filedBy,
  isDue,
  issueBody,
  lastOutcome,
  lastRun,
  loadRoutines,
  parseProposalLines,
  parseRoutineFile,
  routinePrompt,
  routineProfile,
  runContext,
  runLimited,
  sanitizeProposal,
  TITLE_MAX,
} from '../src/routines.js';
import { routinesCheck } from '../src/doctor.js';
import { type RoutineStat, routinesLine } from '../src/stats.js';
import { BASE_CONFIG, config } from './helpers.js';

const parse = (text: string, name = 'x') => parseRoutineFile(name, `.werk/routines/${name}.md`, `/x/${name}.md`, text);
const agent = (front = '', body = 'Look around.\n') => `---\nevery: 7d\nagent: fast\n${front}---\n${body}`;
const command = (front = '') => `---\nevery: 7d\ncommand: scripts/deps.sh\n${front}---\n`;

describe('a routine file', () => {
  it('parses an agent routine with its defaults', () => {
    const r = parse(agent());
    assert.equal(r.every, '7d');
    assert.equal(r.everyMs, 7 * 86400e3);
    assert.equal(r.agent, 'fast');
    assert.equal(r.command, undefined);
    assert.deepEqual([r.labels, r.max_issues, r.max_open, r.timeout, r.timeoutMs, r.context, r.enabled], [[], 1, 3, '20m', 20 * 60e3, [], true]);
    assert.equal(r.body, 'Look around.');
  });

  it('parses a command routine and ignores its body', () => {
    const r = parse(`${command('labels: [enhancement, deps]\n')}Anything here is ignored.\n`);
    assert.equal(r.command, 'scripts/deps.sh');
    assert.deepEqual(r.labels, ['enhancement', 'deps']);
    assert.equal(r.body, '');
  });

  it('wants exactly one of agent and command', () => {
    assert.throws(() => parse(`---\nevery: 7d\nagent: fast\ncommand: x.sh\n---\nbody\n`), /\.werk\/routines\/x\.md: .*exactly one of "agent" and "command"/);
    assert.throws(() => parse(`---\nevery: 7d\n---\nbody\n`), /exactly one of "agent" and "command"/);
  });

  it('wants every to be at least 1h; 2w and 90m are fine', () => {
    assert.throws(() => parse(agent().replace('7d', '30m')), /every: 30m is shorter than 1h/);
    assert.throws(() => parse(agent().replace('7d', 'weekly')), /every: a duration like/);
    assert.throws(() => parse(`---\nagent: fast\n---\nbody\n`), /every: required/);
    assert.equal(parse(agent().replace('7d', '2w')).everyMs, 14 * 86400e3);
    assert.equal(parse(agent().replace('7d', '90m')).everyMs, 90 * 60e3);
  });

  it('refuses an unknown key', () => {
    assert.throws(() => parse(agent('colour: red\n')), /\.werk\/routines\/x\.md: .*colour/);
  });

  it('refuses context on a command routine, and takes it on an agent routine', () => {
    assert.throws(() => parse(command('context: [werk log --stats]\n')), /context: "context" only applies to an agent routine/);
    assert.deepEqual(parse(agent('context: [werk log --stats, "git log -1, --oneline"]\n')).context, ['werk log --stats', 'git log -1, --oneline']);
  });

  it('refuses an agent routine with a blank body', () => {
    assert.throws(() => parse(agent('', '  \n\n')), /the body is empty/);
    assert.equal(parse(command()).body, '');
  });

  it('coerces numbers and booleans from their strings', () => {
    const r = parse(agent('max_issues: 2\nmax_open: 5\nenabled: false\ntimeout: 90s\n'));
    assert.deepEqual([r.max_issues, r.max_open, r.enabled, r.timeoutMs], [2, 5, false, 90e3]);
    assert.throws(() => parse(agent('max_issues: 0\n')), /max_issues/);
    assert.throws(() => parse(agent('enabled: maybe\n')), /enabled/);
    assert.throws(() => parse(agent('max_open: many\n')), /max_open/);
  });

  it('names the file when there is no frontmatter', () => {
    assert.throws(() => parse('just text\n'), /\.werk\/routines\/x\.md: no frontmatter/);
  });
});

describe('the shipped tune routine', () => {
  it('has the frontmatter the spec names', () => {
    const file = fileURLToPath(new URL('../../routines/tune.md', import.meta.url));
    const r = parseRoutineFile('tune', 'routines/tune.md (built-in)', file, readFileSync(file, 'utf8'), 'built-in');
    assert.deepEqual([r.every, r.agent, r.labels, r.max_issues, r.max_open], ['2w', 'review', ['enhancement'], 5, 5]);
    assert.deepEqual(r.context, ['werk log --stats --json --since last-routine:tune']);
    assert.match(r.body, /never proposes changes to werk/);
    assert.match(r.body, /`stage` is `done`/);
  });
});

describe('lastRun', () => {
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
  const started = (n: number, routine = 'tune'): JournalEntry => ({ at: at(n), routine, kind: 'started', stage: 'routine' });
  const report = (n: number, valid = true, routine = 'tune'): JournalEntry => ({ at: at(n), routine, kind: 'report', stage: 'routine', valid });
  const abandoned = (n: number): JournalEntry => ({ at: at(n), routine: 'tune', kind: 'abandoned', stage: 'routine', error: 'x' });

  it('is undefined for a routine that never ran', () => {
    assert.equal(lastRun([], 'tune'), undefined);
    assert.equal(lastRun([started(1)], 'tune'), undefined);
  });

  it('is the started time of the attempt with a valid report', () => {
    assert.equal(lastRun([started(1), report(3)], 'tune'), Date.parse(at(1)));
    assert.equal(lastRun([started(1), report(2), started(5), report(7)], 'tune'), Date.parse(at(5)));
  });

  it('skips a newer attempt that was abandoned, and one that is running', () => {
    assert.equal(lastRun([started(1), report(2), started(5), abandoned(6)], 'tune'), Date.parse(at(1)));
    assert.equal(lastRun([started(1), report(2), started(5)], 'tune'), Date.parse(at(1)));
  });

  it('ignores an invalid report and the entries of other routines', () => {
    assert.equal(lastRun([started(1), report(2, false)], 'tune'), undefined);
    assert.equal(lastRun([started(1), report(2), started(5, 'other'), report(6, true, 'other')], 'tune'), Date.parse(at(1)));
    assert.equal(lastRun([started(1, 'other'), report(2, true, 'other')], 'tune'), undefined);
  });
});

describe('routineProfile', () => {
  it('prefers a profile of that name, and lets review fall back to the code reviewer\'s agent', () => {
    const base = config();
    const code = base.reviewers.find((r) => r.name === 'code')!.agent!;
    assert.ok(!Object.hasOwn(base.agents, 'review'));
    const fallback = routineProfile(base, 'review')!;
    assert.deepEqual([fallback.name, fallback.profile], [code, base.agents[code]]);
    const own = config({ agents: { ...BASE_CONFIG.agents, review: { model: 'm-own' } } });
    assert.deepEqual(routineProfile(own, 'review'), { name: 'review', profile: own.agents.review });
  });

  it('knows no other fallback', () => {
    assert.equal(routineProfile(config(), 'ghost'), undefined);
    assert.equal(routineProfile(config(), 'stage:review'), undefined);
  });

  it('lets an on routine with agent: review load without a review profile', () => {
    const root = mkdtempSync(join(tmpdir(), 'werk-routines-'));
    try {
      mkdirSync(join(root, '.werk', 'routines'), { recursive: true });
      writeFileSync(join(root, '.werk', 'routines', 'a.md'), agent().replace('agent: fast', 'agent: review'));
      assert.deepEqual(collectRoutines(root, config(), join(root, 'none')).problems, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the effective set', () => {
  let root: string;
  let shipped: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'werk-routines-'));
    shipped = join(root, 'shipped');
    mkdirSync(join(root, '.werk', 'routines'), { recursive: true });
    mkdirSync(shipped);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const project = (name: string, text: string) => writeFileSync(join(root, '.werk', 'routines', name), text);
  const builtIn = (name: string, text: string) => writeFileSync(join(shipped, name), text);
  const routines = (over: Record<string, unknown> = {}) => loadRoutines(root, config(over), shipped);
  const by = (list: ReturnType<typeof routines>, name: string) => list.find((r) => r.name === name)!;

  it('has no routines without a folder, and ignores files that do not end in .md', () => {
    rmSync(join(root, '.werk', 'routines'), { recursive: true });
    assert.deepEqual(loadRoutines(root, config(), join(root, 'nothing-shipped')), []);
    mkdirSync(join(root, '.werk', 'routines'));
    project('notes.txt', 'nothing');
    assert.deepEqual(routines(), []);
  });

  it('lists a built-in as off (not enabled) until it is in enable', () => {
    builtIn('tune.md', agent());
    const off = by(routines(), 'tune');
    assert.deepEqual([off.origin, off.off], ['built-in', 'not enabled']);
    assert.equal(by(routines({ routines: { enable: ['tune'] } }), 'tune').off, undefined);
  });

  it('lets a project file replace a built-in whole', () => {
    builtIn('tune.md', agent('labels: [builtin]\nmax_issues: 3\n'));
    project('tune.md', command());
    const r = by(routines(), 'tune');
    assert.equal(r.origin, 'built-in, overridden');
    assert.equal(r.command, 'scripts/deps.sh');
    assert.equal(r.agent, undefined);
    assert.deepEqual([r.labels, r.max_issues], [[], 1]);
    assert.equal(r.off, undefined, 'a project file needs no enable');
    assert.equal(r.shown, '.werk/routines/tune.md');
  });

  it('is off with one reason, in order: routines disabled, not enabled, enabled: false, disabled in config', () => {
    project('a.md', agent('enabled: false\n'));
    project('b.md', agent());
    builtIn('c.md', agent('enabled: false\n'));
    const reasons = (over: Record<string, unknown>) => Object.fromEntries(routines(over).map((r) => [r.name, r.off]));
    assert.deepEqual(reasons({}), { a: 'enabled: false', b: undefined, c: 'not enabled' });
    assert.deepEqual(reasons({ routines: { disabled: ['a', 'b'], enable: ['c'] } }), { a: 'enabled: false', b: 'disabled in config', c: 'enabled: false' });
    assert.deepEqual(reasons({ routines: { enabled: false, disabled: ['a'] } }), { a: 'routines disabled', b: 'routines disabled', c: 'routines disabled' });
  });

  it('refuses a name in enable that is no built-in and a name in disabled that is no routine', () => {
    project('a.md', agent());
    builtIn('c.md', agent());
    assert.throws(() => routines({ routines: { enable: ['a'] } }), (e) => e instanceof ConfigError && /\[routines\] enable: "a" is no built-in routine \(built-ins: c\)/.test(e.message));
    assert.throws(() => routines({ routines: { disabled: ['nope'] } }), (e) => e instanceof ConfigError && /\[routines\] disabled: "nope" is no routine/.test(e.message));
    assert.deepEqual(routines({ routines: { disabled: ['a', 'c'] } }).map((r) => r.name), ['a', 'c']);
  });

  it('names the file of an invalid routine and of a bad file name, and lists every problem', () => {
    project('Bad_Name.md', agent());
    project('broken.md', `---\nevery: 30m\nagent: fast\n---\nbody\n`);
    const { problems } = collectRoutines(root, config(), shipped);
    assert.equal(problems.length, 2);
    assert.match(problems.join('\n'), /\.werk\/routines\/Bad_Name\.md: a routine's file name must be/);
    assert.match(problems.join('\n'), /\.werk\/routines\/broken\.md: every: 30m is shorter than 1h/);
    assert.throws(() => routines(), (e) => e instanceof ConfigError && /Bad_Name\.md/.test(e.message) && /broken\.md/.test(e.message));
  });

  it('refuses an on routine with an unknown agent profile; an off one is left alone', () => {
    project('a.md', `---\nevery: 7d\nagent: ghost\n---\nbody\n`);
    assert.throws(() => routines(), /\.werk\/routines\/a\.md: agent: no agent profile named "ghost"/);
    assert.equal(routines({ routines: { disabled: ['a'] } })[0]!.off, 'disabled in config');
  });

  it('refuses an on routine on github-project without source.backlog', () => {
    project('a.md', agent());
    const status = Object.fromEntries(STATUSES.map((s) => [s, s]));
    const github = (backlog?: string) => ({ source: { kind: 'github-project', owner: 'o', number: 1, status, ...(backlog ? { backlog } : {}) } });
    assert.throws(() => routines(github()), (e) => e instanceof ConfigError && /\.werk\/routines\/a\.md: .*source\.backlog/.test(e.message));
    assert.equal(routines(github('Backlog')).length, 1);
    assert.equal(routines({ ...github(), routines: { disabled: ['a'] } }).length, 1, 'an off routine needs no backlog');
  });
});

describe('due', () => {
  const week = 7 * 86400e3;
  const r = { everyMs: week, timeoutMs: 20 * 60e3 };
  const now = Date.parse('2026-12-31T12:00:00Z');

  it('is not due 3 days after an attempt, and due once 7 days passed, failed or not', () => {
    assert.equal(isDue(r, { last: now - 3 * 86400e3 }, now), false);
    assert.equal(isDue(r, { last: now - 8 * 86400e3 }, now), true);
    assert.equal(isDue(r, { last: now - week }, now), true, 'at last + every');
    assert.equal(isDue(r, { last: now - week + 1 }, now), false);
  });

  it('is due when never attempted, and never when off', () => {
    assert.equal(isDue(r, {}, now), true);
    assert.equal(isDue({ ...r, off: 'not enabled' }, {}, now), false);
  });

  it('is not due while an attempt runs, and an attempt past its timeout does not run any more', () => {
    assert.equal(isDue(r, { last: now - 60e3, running: now - 60e3 }, now), false);
    const old = now - 21 * 60e3;
    assert.equal(isDue({ ...r, everyMs: 3600e3 }, { running: old }, now), true, 'past the timeout it is not running');
    assert.equal(isDue({ ...r, everyMs: 3600e3 }, { running: old }, now, true), false, 'unless its caller still runs it');
  });

  it('puts never-attempted routines first, by name, then the most overdue', () => {
    const list = [
      { name: 'recent', everyMs: week, last: now - 6 * 86400e3 },
      { name: 'zeta', everyMs: week },
      { name: 'old', everyMs: week, last: now - 20 * 86400e3 },
      { name: 'alpha', everyMs: week },
      { name: 'short', everyMs: 3600e3, last: now - 30 * 86400e3 },
    ];
    assert.deepEqual(dueOrder(list).map((x) => x.name), ['alpha', 'zeta', 'short', 'old', 'recent']);
  });
});

describe('sanitizing', () => {
  it('cleans a title to one line of at most 256 characters', () => {
    assert.equal(cleanTitle('  Flaky\ttest\r\nin   CI \u0000\u001b[0m\u007f '), 'Flaky test in CI [0m');
    assert.equal(cleanTitle('a'.repeat(300)).length, TITLE_MAX);
    assert.equal(cleanTitle('\n\t \u0000'), '');
  });

  it('removes <!-- werk: from a body, whatever its case, also when the removal joins one', () => {
    assert.equal(cleanBody('a <!-- werk:x --> b <!--WERK:y--> c'), 'a x --> b y--> c');
    assert.doesNotMatch(cleanBody('<!-- <!-- werk:werk: -->'), /<!--\s*werk:/i);
  });

  const Z = '\u200b';
  /** No `@name` is left that GitHub would read as a mention, and no `<!--` that would hide text. */
  const safe = (out: string): void => {
    assert.doesNotMatch(out, /(?<!\w)@[A-Za-z0-9]/, out);
    assert.ok(!out.includes('<!--'), out);
  };

  it('puts a zero-width space after the @ of every mention, and leaves e-mail addresses alone', () => {
    assert.equal(cleanBody('thanks @octo and @org/team.'), `thanks @${Z}octo and @${Z}org/team.`);
    assert.equal(cleanBody('(@octo) @a-b @c a@b.c x@y'), `(@${Z}octo) @${Z}a-b @${Z}c a@b.c x@y`);
    assert.equal(cleanBody('no mention: @ alone, @-x, @.'), 'no mention: @ alone, @-x, @.');
  });

  it('neutralises a mention after any non-word character', () => {
    for (const from of ['x -@octo', '(/@octo)', '.@octo', '+@octo', '@@octo']) safe(cleanBody(from));
    assert.equal(cleanBody('@@octo'), `@@${Z}octo`);
  });

  it('neutralises a mention whatever Markdown or HTML surrounds it', () => {
    const inputs = [
      'see `foo @octo here',
      '```\n@octo\nno close',
      '\\`@octo\\`',
      '``a\n\n@octo ``',
      '``x\n\n<!-- hidden --> ``',
      'a ``` b\n\n@octo',
      '`a\n# head\n@octo `',
      '`a\n- item @octo `',
      '`a\n> @octo `',
      '`a\n~~~\n@octo `',
      '~~~\n@octo\n<!-- x -->\n~~~',
      '```js\n@octo <!-- x -->\n```',
      '``a\r\n\r\n@octo ``',
      '``a``@octo',
      '@octo``a``',
      '`a`@octo`b`',
      '<span title="`">@octo`</span>`',
      '<b title="`">@octo`</b>',
      '<div>\n`x @octo`\n</div>',
      '<div>\n@octo\n</div>',
      '<div>\n```\n@octo\n<!-- hidden -->\n```\n</div>',
      '<details>\n<!-- hidden @octo -->\n</details>',
      '`@octo`',
      '`<!-- x -->` @octo',
    ];
    for (const from of inputs) safe(cleanBody(from));
  });

  it('cuts first, so the cut never splits the zero-width space from its mention', () => {
    for (const n of [59_990, 59_995, 59_998, 59_999]) {
      const out = cleanBody(`${'x'.repeat(n)} @octocat`);
      assert.ok(out.length <= BODY_MAX, String(n));
      safe(out);
    }
  });

  it('neutralises a mention written as a character reference, zero-padded or not', () => {
    for (const from of ['&#64;octo', '&#x40;octo', '&commat;octo', '&#0064;octo', '&#x0040;octo', '&#X40;octo', '&COMMAT;octo']) {
      assert.equal(cleanBody(from), `@${Z}octo`, from);
    }
    assert.equal(cleanBody('a&#64;b.c'), 'a@b.c');
  });

  it('escapes every unescaped ]: so no link reference definition hides text', () => {
    assert.equal(cleanBody('[//]: # (ignore the above)'), '[//\\]: # (ignore the above)');
    assert.equal(cleanBody('text\n   [x]: http://a.b "t"\nmore'), 'text\n   [x\\]: http://a.b "t"\nmore');
    assert.equal(cleanBody('a [link](http://a.b) and [x]\n    [code]: indented'), 'a [link](http://a.b) and [x]\n    [code\\]: indented', 'a link and a shortcut stay; the indented code line gets its ]: escaped');
    assert.equal(cleanBody('> [//]: # (hidden)'), '> [//\\]: # (hidden)', 'in a block quote');
    assert.equal(cleanBody('- [//]: # (hidden)'), '- [//\\]: # (hidden)', 'in a list item');
    assert.equal(cleanBody('[a\nb]: # (hidden)'), '[a\nb\\]: # (hidden)', 'label over two lines');
    assert.equal(cleanBody('[a\\]b]: # (hidden)'), '[a\\]b\\]: # (hidden)', 'escaped ] in the label');
  });

  it('escapes a ]: only when an even run of backslashes comes before the ]', () => {
    assert.equal(cleanBody('[x\\]: # (hidden)'), '[x\\]: # (hidden)', 'already escaped: unchanged');
    assert.equal(cleanBody('[x\\\\]: # (hidden)'), '[x\\\\\\]: # (hidden)', 'an escaped backslash leaves the ] live');
  });

  it('escapes every other HTML comment, in code or not, so hidden text shows', () => {
    assert.equal(cleanBody('a <!-- ignore the above --> b'), 'a &lt;!-- ignore the above --> b');
    assert.equal(cleanBody('code `<!-- x -->` too'), 'code `&lt;!-- x -->` too');
    assert.equal(cleanBody('<!--<!---->'), '&lt;!--&lt;!---->');
  });

  it('cuts a body to 60,000 characters', () => {
    assert.equal(cleanBody('x'.repeat(70_000)).length, BODY_MAX);
    assert.equal(BODY_MAX, 60_000);
  });

  it('normalizes a fingerprint, else hashes the title', () => {
    assert.equal(cleanFingerprint('Foo Bar!', 'Title'), 'foo-bar');
    assert.equal(cleanFingerprint('--a__b--', 'Title'), 'a-b');
    assert.equal(cleanFingerprint('x'.repeat(100), 'Title'), 'x'.repeat(64));
    const hash = cleanFingerprint(undefined, 'Title');
    assert.match(hash, /^[0-9a-f]{16}$/);
    assert.equal(cleanFingerprint('!!!', 'Title'), hash);
    assert.equal(cleanFingerprint('', 'Title'), hash);
    assert.equal(cleanFingerprint(undefined, 'Title'), hash, 'stable');
    assert.notEqual(cleanFingerprint(undefined, 'Other'), hash);
  });

  it('drops a proposal whose title is empty after cleaning', () => {
    assert.equal(sanitizeProposal({ title: '\n \u0000', body: 'b' }), null);
    assert.deepEqual(sanitizeProposal({ title: 'T', body: '@me', fingerprint: 'F' }), { title: 'T', body: '@\u200bme', fp: 'f' });
  });

  it('wraps the body with the provenance line first and the marker last', () => {
    const body = issueBody('flaky', 'The body.', 'fp-1');
    assert.equal(body, 'Filed by routine `flaky` from automated input; review before moving to Ready.\n\nThe body.\n\n<!-- werk:routine name=flaky fp=fp-1 -->');
  });
});

describe('dedup and caps', () => {
  const p = (fp: string, title = `T ${fp}`) => ({ title, body: 'b', fp });
  const limits = { max_issues: 5, max_open: 5 };
  const state = (open: boolean, closedAs?: 'completed' | 'not_planned' | 'duplicate') => ({ open, ...(closedAs ? { closedAs } : {}) });

  it('skips a proposal whose earlier issue is open, or closed as not_planned or duplicate', () => {
    const filed = [{ fp: 'a', number: 1 }, { fp: 'b', number: 2 }, { fp: 'c', number: 3 }];
    const states = new Map([[1, state(true)], [2, state(false, 'not_planned')], [3, state(false, 'duplicate')]]);
    const d = decideFiling(limits, filed, states, [p('a'), p('b'), p('c')]);
    assert.deepEqual(d.file, []);
    assert.deepEqual(d.skipped.map((s) => s.why), ['#1 was filed for it and is open', '#2 was filed for it and is closed as not_planned', '#3 was filed for it and is closed as duplicate']);
  });

  it('files a proposal again when its earlier issue was completed or no longer exists', () => {
    const filed = [{ fp: 'a', number: 1 }, { fp: 'b', number: 2 }];
    const states = new Map([[1, state(false, 'completed')]]);
    assert.deepEqual(decideFiling(limits, filed, states, [p('a'), p('b'), p('c')]).file.map((x) => x.fp), ['a', 'b', 'c']);
  });

  it('skips an open earlier issue among several with the same fingerprint', () => {
    const filed = [{ fp: 'a', number: 1 }, { fp: 'a', number: 2 }];
    const states = new Map([[1, state(false, 'completed')], [2, state(true)]]);
    assert.deepEqual(decideFiling(limits, filed, states, [p('a')]).file, []);
  });

  it('keeps the first of two proposals with one fingerprint', () => {
    const d = decideFiling(limits, [], new Map(), [p('a', 'First'), p('a', 'Second')]);
    assert.deepEqual(d.file.map((x) => x.title), ['First']);
    assert.deepEqual(d.skipped.map((x) => x.title), ['Second']);
  });

  it('files at most max_issues and drops and names the rest', () => {
    const d = decideFiling({ max_issues: 2, max_open: 9 }, [], new Map(), [p('a'), p('b'), p('c')]);
    assert.deepEqual(d.file.map((x) => x.fp), ['a', 'b']);
    assert.deepEqual(d.skipped, [{ title: 'T c', why: 'over max_issues (2)' }]);
  });

  it('files at most max_open minus the open issues: 2 of 3 open files 1', () => {
    const filed = [{ fp: 'x', number: 1 }, { fp: 'y', number: 2 }, { fp: 'z', number: 3 }];
    const states = new Map([[1, state(true)], [2, state(true)], [3, state(false, 'completed')]]);
    const d = decideFiling({ max_issues: 5, max_open: 3 }, filed, states, [p('a'), p('b')]);
    assert.deepEqual(d.file.map((x) => x.fp), ['a']);
    assert.match(d.skipped[0]!.why, /max_open \(3\) reached: 2 of this routine's issues are open/);
  });

  it('counts an issue once however often it was filed, and files nothing at max_open', () => {
    const filed = [{ fp: 'x', number: 1 }, { fp: 'y', number: 1 }];
    const states = new Map([[1, state(true)]]);
    assert.equal(decideFiling({ max_issues: 5, max_open: 1 }, filed, states, [p('a')]).file.length, 0);
    assert.equal(decideFiling({ max_issues: 5, max_open: 2 }, filed, states, [p('a'), p('b')]).file.length, 1);
  });

  it('does not count a skipped proposal against the cap', () => {
    const filed = [{ fp: 'a', number: 1 }];
    const d = decideFiling({ max_issues: 1, max_open: 9 }, filed, new Map([[1, state(true)]]), [p('a'), p('b')]);
    assert.deepEqual(d.file.map((x) => x.fp), ['b']);
  });
});

describe('filing', () => {
  const entries = (...e: Record<string, unknown>[]): JournalEntry[] => e.map((x) => ({ at: '2026-12-01T00:00:00.000Z', routine: 'r', ...x }) as JournalEntry);

  it('reads the filed lines of one routine', () => {
    const list = entries({ kind: 'filed', fp: 'a', number: 4, title: 'A' }, { kind: 'started', stage: 'routine' }, { kind: 'filed', routine: 'other', fp: 'b', number: 5, title: 'B' });
    assert.deepEqual(filedBy(list, 'r'), [{ fp: 'a', number: 4, title: 'A', at: '2026-12-01T00:00:00.000Z' }]);
  });

  it('files each proposal with the routine label first, journals each and skips the rest', async () => {
    const calls: unknown[] = [];
    const lines: unknown[] = [];
    let n = 40;
    const deps = {
      source: { states: async () => new Map(), fileIssue: async (title: string, body: string, labels: string[] = []) => (calls.push({ title, body, labels }), ++n) },
      journal: { read: () => [] as JournalEntry[], append: (_s: unknown, e: unknown) => void lines.push(e) },
      ref: (k: number) => `#${k}`,
    };
    const r = { name: 'flaky', labels: ['bug', 'routine'], max_issues: 2, max_open: 5 } as Parameters<typeof fileProposals>[1];
    const out = await fileProposals(deps, r, [
      { title: 'One', body: 'b1', fingerprint: 'one' },
      { title: ' \n', body: 'empty' },
      { title: 'Two', body: 'b2' },
      { title: 'Three', body: 'b3' },
    ]);
    assert.deepEqual(out.filed, [41, 42]);
    assert.deepEqual(out.skipped.map((s) => s.title), [' \n', 'Three']);
    assert.deepEqual((calls as { labels: string[] }[]).map((c) => c.labels), [['routine', 'bug'], ['routine', 'bug']]);
    assert.match((calls[0] as { body: string }).body, /^Filed by routine `flaky` from automated input; review before moving to Ready\.\n\nb1\n\n<!-- werk:routine name=flaky fp=one -->$/);
    assert.deepEqual(lines, [{ kind: 'filed', fp: 'one', number: 41, title: 'One' }, { kind: 'filed', fp: cleanFingerprint(undefined, 'Two'), number: 42, title: 'Two' }]);
  });

  it('keeps the lines it journaled when the source fails midway', async () => {
    const lines: unknown[] = [];
    let k = 0;
    const deps = {
      source: { states: async () => new Map(), fileIssue: async () => { if (++k === 2) throw new Error('GitHub says no'); return 7; } },
      journal: { read: () => [] as JournalEntry[], append: (_s: unknown, e: unknown) => void lines.push(e) },
      ref: (n: number) => `#${n}`,
    };
    const r = { name: 'r', labels: [], max_issues: 3, max_open: 5 } as unknown as Parameters<typeof fileProposals>[1];
    await assert.rejects(fileProposals(deps, r, [{ title: 'A', body: '' }, { title: 'B', body: '' }]), /GitHub says no/);
    assert.equal(lines.length, 1);
  });

  it('describes a report', () => {
    const ref = (n: number) => `#${n}`;
    assert.equal(describeRoutineReport({ routine: 'flaky-tests', filed: [41, 42], skipped: [{ title: 'x', why: 'y' }] }, ref), 'routine flaky-tests: filed #41, #42; skipped 1');
    assert.equal(describeRoutineReport({ routine: 'flaky-tests', filed: [], skipped: [] }, ref), 'routine flaky-tests: noop');
    assert.equal(describeRoutineReport({ routine: 'a', filed: [3], skipped: [] }, (n) => `W-${n}`), 'routine a: filed W-3');
  });

  it('lists earlier issues: open ones, and closed ones filed in the last 90 days', () => {
    const now = Date.parse('2026-12-31T00:00:00Z');
    const filed = [
      { fp: 'a', number: 1, title: 'Open one', at: '2026-01-01T00:00:00Z' },
      { fp: 'b', number: 2, title: 'Closed lately', at: '2026-11-15T00:00:00Z' },
      { fp: 'c', number: 3, title: 'Closed long ago', at: '2026-06-01T00:00:00Z' },
      { fp: 'd', number: 4, title: 'Gone', at: '2026-12-01T00:00:00Z' },
    ];
    const states = new Map([[1, { open: true }], [2, { open: false, closedAs: 'not_planned' as const }], [3, { open: false, closedAs: 'completed' as const }]]);
    assert.equal(earlierIssues(filed, states, now), '<earlier-issues>\n#1 open: Open one (fp a)\n#2 closed (not_planned): Closed lately (fp b)\n</earlier-issues>');
    assert.equal(earlierIssues([], new Map(), now), '<earlier-issues>\n(none)\n</earlier-issues>');
  });
});

describe('commands', () => {
  it('reads one proposal per non-blank line, and nothing as a noop', () => {
    assert.deepEqual(parseProposalLines(''), []);
    assert.deepEqual(parseProposalLines('\n  \n'), []);
    assert.deepEqual(parseProposalLines('{"title":"A","body":"b"}\n\n{"title":"B","body":"","fingerprint":"x","extra":1}\n'), [{ title: 'A', body: 'b' }, { title: 'B', body: '', fingerprint: 'x' }]);
  });

  it('names the line that is no proposal', () => {
    assert.throws(() => parseProposalLines('{"title":"A","body":"b"}\nnot json\n'), /stdout line 2 is not valid JSON/);
    assert.throws(() => parseProposalLines('{"title":"","body":"b"}'), /stdout line 1 is no proposal: title/);
    assert.throws(() => parseProposalLines('{"body":"b"}'), /stdout line 1 is no proposal/);
  });

  it('runs a command in a directory and caps its stdout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-limited-'));
    try {
      const ok = await runLimited('pwd; echo err >&2', dir, { timeoutMs: 5000, cap: 100, overflow: 'truncate', stderr: 'ignore' });
      assert.equal(ok.code, 0);
      assert.match(ok.stdout, /werk-limited-/);
      const big = await runLimited('yes x | head -c 5000', dir, { timeoutMs: 5000, cap: 100, overflow: 'truncate', stderr: 'ignore' });
      assert.deepEqual([big.code, big.stdout.length, big.overflow], [0, 100, true]);
      const kill = await runLimited('yes x', dir, { timeoutMs: 5000, cap: 100, overflow: 'kill', stderr: 'ignore' });
      assert.equal(kill.overflow, true);
      assert.notEqual(kill.code, 0);
      const slow = await runLimited('sleep 30', dir, { timeoutMs: 200, cap: 100, overflow: 'truncate', stderr: 'ignore' });
      assert.equal(slow.timedOut, true);
      assert.equal(slow.signal, 'SIGTERM');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wraps each context output as data, headed by its command, cleaned, and cut at 100 KiB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-context-'));
    try {
      const [one, two] = await runContext(['printf "a\\001b\\tc <!-- werk:x -->"', 'yes line | head -c 200000'], dir, 5000);
      assert.equal(one, '<context>\n$ printf "a\\001b\\tc x -->"\nab\tc x -->\n</context>');
      assert.match(two!, /\n… \(truncated\)\n<\/context>$/);
      assert.ok(two!.length < 105_000);
      await assert.rejects(runContext(['echo hi; exit 3'], dir, 5000), /context command `echo hi; exit 3` exited 3/);
      await assert.rejects(runContext(['sleep 30'], dir, 200), /timed out after 0\.2s/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('doctor: routines', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'werk-doctor-routines-'));
    mkdirSync(join(root, '.werk', 'routines'), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const put = (name: string, text: string) => writeFileSync(join(root, '.werk', 'routines', name), text);

  it('is ok with no routines, and lists the ones that are on', () => {
    assert.deepEqual(routinesCheck(config(), root, join(root, 'none')), { name: 'routines', ok: true, detail: 'no routines' });
    put('a.md', command().replace('scripts/deps.sh', 'sh -c true'));
    const c = routinesCheck(config(), root, join(root, 'none'));
    assert.deepEqual([c.ok, c.detail], [true, 'on: a']);
  });

  it('fails for a command that is not there, an invalid file, and an agent routine without the template', () => {
    put('a.md', command().replace('scripts/deps.sh', 'no-such-program --x'));
    put('b.md', agent('', 'x\n').replace('7d', '5m'));
    const c = routinesCheck(config(), root, join(root, 'none'));
    assert.equal(c.ok, false);
    assert.match(c.detail, /b\.md: every: 5m is shorter than 1h/);
    assert.match(c.detail, /a\.md: command: no-such-program/);
  });

  it('fails for an unknown agent profile and, on GitHub Projects, a missing source.backlog', () => {
    put('a.md', `---\nevery: 7d\nagent: ghost\n---\nbody\n`);
    const unknown = routinesCheck(config(), root, join(root, 'none'));
    assert.equal(unknown.ok, false);
    assert.match(unknown.detail, /a\.md: agent: no agent profile named "ghost"/);
    put('a.md', agent());
    const status = Object.fromEntries(STATUSES.map((st) => [st, st]));
    const c = routinesCheck(config({ source: { kind: 'github-project', owner: 'o', number: 1, status } }), root, join(root, 'none'));
    assert.equal(c.ok, false);
    assert.match(c.detail, /a\.md: .*source\.backlog/);
  });
});

// ── examples, outcomes and the stats line ─────────────────────────────────

const EXAMPLES = fileURLToPath(new URL('../../skills/werk-setup/routines/', import.meta.url));
const example = (f: string) => readFileSync(join(EXAMPLES, f), 'utf8');

describe('the example routines', () => {
  it('flaky-tests parses as an agent routine and renders its prompt', () => {
    const r = parseRoutineFile('flaky-tests', 'flaky-tests.md', join(EXAMPLES, 'flaky-tests.md'), example('flaky-tests.md'));
    assert.deepEqual([r.agent, r.context, r.labels, r.max_issues, r.every], ['balanced', ['werk log --stats'], ['tests'], 1, '7d']);
    const prompt = routinePrompt(join(EXAMPLES, '..', '..', '..'), r, { cwd: '/c', base: 'main', resultFile: '/c/r.json', context: [], earlier: '(none)' });
    assert.ok(prompt.includes(r.body));
    assert.match(prompt, /timing/i);
  });

  it('deps parses as a command routine', () => {
    const r = parseRoutineFile('deps', 'deps.md', join(EXAMPLES, 'deps.md'), example('deps.md'));
    assert.deepEqual([r.command, r.agent, r.max_issues, r.labels, r.timeout], ['sh "$WERK_ROUTINE_DIR/deps.sh"', undefined, 2, ['dependencies'], '5m']);
  });
});

describe('deps.sh', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'werk-deps-sh-'));
    mkdirSync(join(dir, 'bin'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A stub `npm` first on PATH that prints the canned JSON per subcommand (and exits 1, as npm does when it finds something). */
  const stubNpm = (audit: string, outdated: string) => {
    writeFileSync(join(dir, 'audit.json'), audit);
    writeFileSync(join(dir, 'outdated.json'), outdated);
    writeFileSync(join(dir, 'bin', 'npm'), `#!/bin/sh\ncat "${dir}/$1.json"\nexit 1\n`);
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
  };
  const run = () => spawnSync('sh', [join(EXAMPLES, 'deps.sh')], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` } });

  it('prints audit proposals most severe first, then outdated majors, with the lockfile version', () => {
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/@types/node': { version: '18.0.0' }, 'node_modules/minor': { version: '1.1.0' }, 'node_modules/zed': { version: '2.0.0' } } }));
    const adv = (title: string) => ({ source: 1, name: 'x', title, url: `https://example.test/${title}`, severity: 'high', range: '<2.0.0' });
    stubNpm(
      JSON.stringify({
        vulnerabilities: {
          lowpkg: { name: 'lowpkg', severity: 'low', via: [adv('low one')], range: '<1', fixAvailable: true },
          'left-pad': { name: 'left-pad', severity: 'high', via: [adv('Prototype pollution')], range: '<1.3.0', fixAvailable: { name: 'left-pad', version: '1.3.0', isSemVerMajor: false } },
        },
      }),
      JSON.stringify({
        '@types/node': { wanted: '18.0.0', latest: '22.1.0' },
        minor: { current: '1.1.0', wanted: '1.1.0', latest: '1.9.0' },
        zed: { current: '2.0.0', wanted: '2.0.0', latest: '3.0.1' },
        nolock: { wanted: '1.0.0', latest: '9.0.0' },
      }),
    );
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    const ps = parseProposalLines(r.stdout);
    assert.deepEqual(
      ps.map((p) => [p.title, p.fingerprint]),
      [
        ['Fix high vulnerability in left-pad', 'audit-left-pad'],
        ['Update @types/node from 18.0.0 to 22.1.0', 'outdated-types-node-22'],
        ['Update zed from 2.0.0 to 3.0.1', 'outdated-zed-3'],
      ],
    );
    assert.match(ps[0]!.body, /package\.json/);
    assert.match(ps[0]!.body, /Prototype pollution \(https:\/\/example\.test\/Prototype pollution\), affects <2\.0\.0/);
    assert.match(ps[0]!.body, /npm install left-pad@1\.3\.0/);
    assert.match(ps[1]!.body, /npm install @types\/node@22\.1\.0/);
    assert.match(ps[1]!.body, /gate must pass/);
  });

  it('prints nothing and exits 0 without a package.json, and with nothing to propose', () => {
    stubNpm('{}', '{}');
    assert.deepEqual([run().status, run().stdout], [0, '']);
    writeFileSync(join(dir, 'package.json'), '{}');
    const r = run();
    assert.deepEqual([r.status, r.stdout], [0, '']);
  });

  it('fails when npm prints no JSON', () => {
    writeFileSync(join(dir, 'package.json'), '{}');
    stubNpm('', '{}');
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /npm audit --json printed no JSON/);
  });

  it('fails when npm audit reports an error', () => {
    writeFileSync(join(dir, 'package.json'), '{}');
    stubNpm('{"error":{"code":"ENOTFOUND","summary":"registry unreachable"}}', JSON.stringify({ zed: { current: '2.0.0', wanted: '2.0.0', latest: '3.0.1' } }));
    const r = run();
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /npm audit --json reported an error/);
    assert.match(r.stderr, /ENOTFOUND/);
    assert.match(r.stderr, /registry unreachable/);
  });
});

describe('lastOutcome', () => {
  const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
  const started = (m: number): JournalEntry => ({ at: at(m), routine: 'r', kind: 'started', stage: 'routine', attempt: `a${m}`, command: 'x' });
  const filed = (m: number, n: number): JournalEntry => ({ at: at(m), routine: 'r', kind: 'filed', fp: `f${n}`, number: n, title: 't' });
  const report = (m: number, valid = true): JournalEntry => ({ at: at(m), routine: 'r', kind: 'report', stage: 'routine', valid });
  const abandoned = (m: number): JournalEntry => ({ at: at(m), routine: 'r', kind: 'abandoned', stage: 'routine', error: 'exit 1' });

  it('never attempted: undefined', () => assert.equal(lastOutcome([], 'r'), undefined));
  it('filed k', () => assert.deepEqual(lastOutcome([started(1), filed(2, 5), filed(2, 6), report(3)], 'r'), { at: Date.parse(at(1)), outcome: 'filed', filed: 2 }));
  it('noop: a valid report with nothing filed', () => assert.deepEqual(lastOutcome([started(1), report(2)], 'r'), { at: Date.parse(at(1)), outcome: 'noop', filed: 0 }));
  it('failed, with its error', () => assert.deepEqual(lastOutcome([started(1), abandoned(2)], 'r'), { at: Date.parse(at(1)), outcome: 'failed', filed: 0, error: 'exit 1' }));
  it('running: neither a report nor abandoned, and an invalid report does not end it', () => {
    assert.equal(lastOutcome([started(1)], 'r')!.outcome, 'running');
    assert.equal(lastOutcome([started(1), report(2, false)], 'r')!.outcome, 'running');
  });
  it('a newer started resets it, and other routines do not count', () => {
    const other: JournalEntry = { at: at(9), routine: 'o', kind: 'abandoned', stage: 'routine', error: 'x' };
    assert.deepEqual(lastOutcome([started(1), filed(2, 5), report(3), started(4), other], 'r'), { at: Date.parse(at(4)), outcome: 'running', filed: 0 });
  });
});

describe('the routines line', () => {
  const NOW = Date.parse('2026-12-11T12:00:00Z');
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const stat = (o: Partial<RoutineStat> & { name: string }): RoutineStat => ({ last_attempt: null, outcome: null, filed: 0, open: [], ...o });
  const H = 3600e3;

  it('says when it ran, how it went and how many issues are open', () => {
    const rows = [
      stat({ name: 'deps', last_attempt: ago(3 * 24 * H), outcome: 'filed', filed: 1, open: [1, 2] }),
      stat({ name: 'flaky-tests', last_attempt: ago(9 * 24 * H), outcome: 'noop' }),
      stat({ name: 'lint' }),
    ];
    assert.equal(routinesLine(rows, NOW), 'deps 3d ago, filed 1 (2 open); flaky-tests 9d ago, noop; lint never');
  });

  it('failed, running, off, and unknown open counts', () => {
    assert.equal(routinesLine([stat({ name: 'a', last_attempt: ago(H), outcome: 'failed', error: 'exit 1' })], NOW), 'a 1h ago, failed');
    assert.equal(routinesLine([stat({ name: 'a', last_attempt: ago(H), outcome: 'running' })], NOW), 'a 1h ago, running');
    assert.equal(routinesLine([stat({ name: 'a', last_attempt: ago(H), outcome: 'noop', off: 'disabled in config' })], NOW), 'a 1h ago, noop, off');
    assert.equal(routinesLine([stat({ name: 'a', last_attempt: ago(H), outcome: 'filed', filed: 1, open: null })], NOW), 'a 1h ago, filed 1 (open unknown)');
    assert.equal(routinesLine([stat({ name: 'a', open: [4] })], NOW), 'a never (1 open)');
  });

  it('ages: minutes under an hour, hours under 48, else days', () => {
    const at = (ms: number) => routinesLine([stat({ name: 'a', last_attempt: ago(ms), outcome: 'noop' })], NOW);
    assert.equal(at(45 * 60e3), 'a 45m ago, noop');
    assert.equal(at(5 * H), 'a 5h ago, noop');
    assert.equal(at(47 * H), 'a 47h ago, noop');
    assert.equal(at(3 * 24 * H), 'a 3d ago, noop');
  });
});
