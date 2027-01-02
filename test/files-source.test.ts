// The files issue source on a temp directory: .werk/issues/<n>-<slug>.md written by people, <n>.log.md written by werk.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FilesSource, parseIssueFile } from '../src/files.js';

let root: string;
let dir: string;
let src: FilesSource;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-files-'));
  dir = join(root, '.werk', 'issues');
  mkdirSync(dir, { recursive: true });
  src = new FilesSource(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
const read = (name: string) => readFileSync(join(dir, name), 'utf8');
const issueText = (status: string, extra = '', body = 'Body.\n') => `---\nstatus: ${status}\nlabels: [enhancement, "ui"]\ncreated: 2026-12-31T14:00:00Z\nauthor: chris\nclosed_as:\n${extra}---\n# The title\n\n${body}`;

describe('listing', () => {
  it('ready() returns only ready issues, ascending by number', async () => {
    put('10-ten.md', issueText('ready'));
    put('2-two.md', issueText('ready'));
    put('3-three.md', issueText('in_progress'));
    put('4-four.md', issueText('backlog'));
    assert.deepEqual((await src.ready()).map((i) => i.number), [2, 10]);
  });

  it('open() leaves out done and rejected and shows backlog with a null status', async () => {
    put('1-a.md', issueText('done'));
    put('2-b.md', issueText('rejected'));
    put('3-c.md', issueText('backlog'));
    put('4-d.md', issueText('approved'));
    assert.deepEqual(await src.open(), [
      { number: 3, title: 'The title', status: null },
      { number: 4, title: 'The title', status: 'approved' },
    ]);
  });

  it('ignores log files, temp files and other files', async () => {
    put('1-a.md', issueText('ready'));
    put('1.log.md', 'x');
    put('.tmp-1-abc', 'x');
    put('notes.md', 'x');
    assert.deepEqual((await src.open()).map((i) => i.number), [1]);
  });

  it('an empty or missing directory has no issues', async () => {
    rmSync(dir, { recursive: true });
    assert.deepEqual(await src.ready(), []);
    assert.deepEqual(await src.open(), []);
  });

  it('a duplicate number throws, naming both files', async () => {
    put('5-a.md', issueText('ready'));
    put('5-b.md', issueText('ready'));
    for (const call of [() => src.ready(), () => src.open(), () => src.get(5), () => src.mentions('2020-01-01'), () => src.fileIssue('x', 'y')]) {
      await assert.rejects(call, /5-a\.md.*5-b\.md/);
    }
  });
});

describe('get', () => {
  it('reads title, body, labels, author and created from the file', async () => {
    put('12-add-login.md', issueText('ready', '', 'Line 1.\n\n## Heading\nMore.\n'));
    const i = await src.get(12);
    assert.deepEqual(i, { number: 12, title: 'The title', body: 'Line 1.\n\n## Heading\nMore.\n', author: 'chris', labels: ['enhancement', 'ui'], comments: [], status: 'ready', open: true });
  });

  it('takes the title from the slug without a heading, and the whole rest as the body', async () => {
    put('12-add-login.md', '---\nstatus: ready\n---\n\nJust text.\n');
    const i = await src.get(12);
    assert.equal(i.title, 'add login');
    assert.equal(i.body, 'Just text.\n');
    assert.equal(i.author, 'unknown');
    assert.deepEqual(i.labels, []);
  });

  it('a missing number throws', async () => {
    await assert.rejects(src.get(9), { message: 'issue W-9 not found in .werk/issues/' });
  });

  it('closedAs defaults for a hand-set done and rejected, and an explicit value wins', async () => {
    put('1-a.md', issueText('done'));
    put('2-b.md', issueText('rejected'));
    put('3-c.md', issueText('done').replace('closed_as:', 'closed_as: duplicate'));
    assert.equal((await src.get(1)).closedAs, 'completed');
    assert.equal((await src.get(1)).open, false);
    assert.equal((await src.get(2)).closedAs, 'not_planned');
    assert.equal((await src.get(3)).closedAs, 'duplicate');
  });

  it('refuses a bad status, a bad closed_as and a file without frontmatter, naming the file', async () => {
    put('1-a.md', issueText('nope'));
    await assert.rejects(src.get(1), /1-a\.md.*status/);
    put('1-a.md', issueText('done').replace('closed_as:', 'closed_as: maybe'));
    await assert.rejects(src.get(1), /1-a\.md.*closed_as/);
    put('1-a.md', '# Just a title\n');
    await assert.rejects(src.get(1), /1-a\.md.*frontmatter/);
  });
});

describe('parseIssueFile', () => {
  it('keeps unknown keys and handles CRLF', () => {
    const p = parseIssueFile('1-a.md', '---\r\nstatus: ready\r\nowner: bob\r\nlabels: []\r\n---\r\n# T\r\n\r\nB\r\n');
    assert.equal(p.fm.owner, 'bob');
    assert.equal(p.title, 'T');
  });
});

describe('setStatus', () => {
  const original = `---\nstatus: ready\n# a comment\nlabels: [x]\nowner:   bob\nclosed_as:\ncreated: 2026-12-31T14:00:00Z\n---\n# Title\n\nBody\n---\nstatus: done\n---\n`;

  it('changes only the status and closed_as lines', async () => {
    put('1-a.md', original);
    await src.setStatus(1, 'in_progress');
    assert.equal(read('1-a.md'), original.replace('status: ready', 'status: in_progress'));
    await src.setStatus(1, 'done');
    assert.equal(read('1-a.md'), original.replace('status: ready', 'status: done').replace('closed_as:\n', 'closed_as: completed\n'));
  });

  it('rejected sets not_planned, an existing closed_as stays, and any other status empties it', async () => {
    put('1-a.md', original);
    await src.setStatus(1, 'rejected');
    assert.match(read('1-a.md'), /^closed_as: not_planned$/m);
    put('2-b.md', original.replace('closed_as:', 'closed_as: duplicate'));
    await src.setStatus(2, 'done');
    assert.match(read('2-b.md'), /^closed_as: duplicate$/m);
    await src.setStatus(2, 'ready');
    assert.equal(read('2-b.md'), original.replace('status: ready', 'status: ready'));
  });

  it('appends a missing status or closed_as line before the closing ---, and keeps CRLF', async () => {
    put('1-a.md', '---\r\nlabels: []\r\n---\r\n# T\r\n');
    await src.setStatus(1, 'done');
    assert.equal(read('1-a.md'), '---\r\nlabels: []\r\nstatus: done\r\nclosed_as: completed\r\n---\r\n# T\r\n');
  });

  it('throws on a file whose frontmatter does not parse and leaves it untouched', async () => {
    put('1-a.md', '---\nstatus ready\n---\n# T\n');
    await assert.rejects(src.setStatus(1, 'done'), /1-a\.md/);
    assert.equal(read('1-a.md'), '---\nstatus ready\n---\n# T\n');
    put('2-b.md', 'no frontmatter\n');
    await assert.rejects(src.setStatus(2, 'done'));
    assert.equal(read('2-b.md'), 'no frontmatter\n');
  });

  it('keeps a hand edit made between werk calls', async () => {
    put('1-a.md', issueText('ready'));
    await src.comment(1, 'first');
    put('1-a.md', issueText('ready', 'owner: bob\n', 'Rewritten by hand.\n'));
    await src.setStatus(1, 'in_progress');
    await src.comment(1, 'second');
    const text = read('1-a.md');
    assert.match(text, /^owner: bob$/m);
    assert.match(text, /^status: in_progress$/m);
    assert.ok(text.endsWith('# The title\n\nRewritten by hand.\n'));
    assert.deepEqual((await src.get(1)).comments.map((c) => c.body), ['first', 'second']);
  });
});

describe('log file', () => {
  it('comment and upsertSticky write only the log file', async () => {
    put('1-a.md', issueText('ready'));
    const before = read('1-a.md');
    await src.comment(1, 'hello');
    await src.upsertSticky(1, '<!-- werk:sticky -->\n**werk** · stage: `intake`');
    assert.equal(read('1-a.md'), before);
    assert.deepEqual(readdirSync(dir).sort(), ['1-a.md', '1.log.md']);
  });

  it('two upsertSticky calls leave one sticky section at the top, and the comments after it', async () => {
    put('1-a.md', issueText('ready'));
    await src.comment(1, 'c1');
    await src.upsertSticky(1, 'first');
    await src.comment(1, 'c2');
    await src.upsertSticky(1, '<!-- werk:sticky -->\nsecond');
    const log = read('1.log.md');
    assert.ok(log.startsWith('<!-- werk:sticky -->\nsecond\n<!-- werk:sticky -->\n'));
    assert.equal(log.split('<!-- werk:sticky -->').length - 1, 2);
    assert.ok(!log.includes('first'));
    assert.deepEqual((await src.get(1)).comments.map((c) => c.body), ['c1', 'c2']);
  });

  it('comment appends the marker, a heading and the body; get returns bodies with their own ## headings', async () => {
    put('1-a.md', issueText('ready'));
    await src.comment(1, '## Spec\n\nDo it.\n\n## Files\n\n- a');
    const log = read('1.log.md');
    assert.match(log, /^\n<!-- werk:comment (\S+) werk -->\n## \1 · werk\n\n## Spec\n\nDo it\.\n\n## Files\n\n- a\n$/);
    assert.deepEqual((await src.get(1)).comments, [{ author: 'werk', body: '## Spec\n\nDo it.\n\n## Files\n\n- a' }]);
  });

  it('reads a comment a person appended with the same marker', async () => {
    put('1-a.md', issueText('needs_info'));
    await src.comment(1, 'What do you mean?');
    put('1.log.md', `${read('1.log.md')}\n<!-- werk:comment 2026-12-31T15:00:00Z chris -->\nI mean the left one.\n`);
    assert.deepEqual((await src.get(1)).comments, [
      { author: 'werk', body: 'What do you mean?' },
      { author: 'chris', body: 'I mean the left one.' },
    ]);
  });

  it('a log for a missing issue is refused', async () => {
    await assert.rejects(src.comment(3, 'x'), /W-3 not found/);
  });
});

describe('fileIssue', () => {
  it('allocates the highest number plus one and writes a backlog file', async () => {
    put('4-a.md', issueText('ready'));
    put('9-z.md', issueText('done'));
    const n = await src.fileIssue('Fix: the "thing"!  now', 'The body.\n\nMore.');
    assert.equal(n, 10);
    const text = read('10-fix-the-thing-now.md');
    assert.match(text, /^---\nstatus: backlog\nlabels: \[\]\ncreated: \d{4}-\d\d-\d\dT[\d:.]+Z\nauthor: werk\nclosed_as:\n---\n# Fix: the "thing"!  now\n\nThe body\.\n\nMore\.\n$/);
    const i = await src.get(10);
    assert.equal(i.status, null);
    assert.equal(i.author, 'werk');
    assert.equal(i.title, 'Fix: the "thing"!  now');
  });

  it('starts at 1 and creates the directory', async () => {
    rmSync(dir, { recursive: true });
    assert.equal(await src.fileIssue('First', 'b'), 1);
    assert.deepEqual(readdirSync(dir), ['1-first.md']);
  });

  it('cuts the slug to 50 characters and falls back to "issue"', async () => {
    await src.fileIssue('a'.repeat(80), 'b');
    await src.fileIssue('???', 'b');
    assert.deepEqual(readdirSync(dir).sort(), [`1-${'a'.repeat(50)}.md`, '2-issue.md']);
  });

  it('two concurrent calls get different numbers', async () => {
    const [a, b, c] = await Promise.all([src.fileIssue('A', 'x'), src.fileIssue('B', 'x'), new FilesSource(root).fileIssue('C', 'x')]);
    assert.deepEqual([a, b, c].sort(), [1, 2, 3]);
  });

  it('leaves no temp file behind', async () => {
    await src.fileIssue('A', 'x');
    await src.comment(1, 'x');
    assert.ok(readdirSync(dir).every((f) => !f.startsWith('.tmp-')));
  });
});

describe('fileIssue bytes', () => {
  it('writes exactly the backlog file it always wrote', async () => {
    await src.fileIssue('Fix it', 'The body.');
    assert.equal(read('1-fix-it.md').replace(/created: \S+/, 'created: T'), '---\nstatus: backlog\nlabels: []\ncreated: T\nauthor: werk\nclosed_as:\n---\n# Fix it\n\nThe body.\n');
  });
});

describe('create', () => {
  it('allocates the highest number plus one and writes a file parseIssueFile accepts', async () => {
    put('4-a.md', issueText('ready'));
    put('9-z.md', issueText('done'));
    const { number, path } = await src.create('Add  x\nnow', { status: 'ready', labels: ['a', 'b'], author: 'chris' });
    assert.equal(number, 10);
    assert.equal(path, join(dir, '10-add-x-now.md'));
    const text = read('10-add-x-now.md');
    assert.equal(text.replace(/created: \S+/, 'created: T'), '---\nstatus: ready\nlabels: [a, b]\ncreated: T\nauthor: chris\nclosed_as:\n---\n# Add  x now\n\n');
    const p = parseIssueFile('10-add-x-now.md', text);
    assert.equal(p.fm.status, 'ready');
    assert.deepEqual(p.fm.labels, ['a', 'b']);
    assert.equal(p.fm.author, 'chris');
    assert.equal(p.title, 'Add  x now');
    assert.equal(p.body, '');
  });

  it('counts a log left without its issue file as taken', async () => {
    put('9-z.md', issueText('done'));
    put('12.log.md', 'leftover\n');
    const { number } = await src.create('Next', { status: 'backlog', labels: [], author: 'u' });
    assert.equal(number, 13);
    assert.equal(read('12.log.md'), 'leftover\n');
  });

  it('writes status backlog and empty labels as a flow list', async () => {
    const { number } = await src.create('Y', { status: 'backlog', labels: [], author: 'u' });
    assert.equal(number, 1);
    assert.match(read('1-y.md'), /^---\nstatus: backlog\nlabels: \[\]\n/);
    assert.equal((await src.get(1)).status, null);
  });

  it('numbers above the jobs in .werk/state/ and their PRs', async () => {
    const state = (n: number, job: object) => {
      mkdirSync(join(root, '.werk', 'state'), { recursive: true });
      writeFileSync(join(root, '.werk', 'state', `${n}.json`), JSON.stringify({ issue: n, ...job }));
    };
    state(2, { stage: 'done' });
    assert.equal((await src.create('A', { status: 'backlog', labels: [], author: 'u' })).number, 3);
    state(5, { stage: 'done', pr: { number: 11, url: 'u' } });
    assert.equal(await src.fileIssue('B', 'b'), 12);
  });

  it('stops on a state file that does not parse, naming it, and allocates again once it is fixed', async () => {
    put('1-a.md', issueText('ready'));
    const dir = join(root, '.werk', 'state');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '4.json'), '{not json');
    await assert.rejects(src.create('A', { status: 'backlog', labels: [], author: 'u' }), /4\.json/);
    assert.deepEqual(readdirSync(join(root, '.werk', 'issues')).filter((f) => f.endsWith('.md')), ['1-a.md']);
    assert.equal(existsSync(join(dir, 'issues.lock')), false);
    rmSync(join(dir, '4.json'));
    assert.equal((await src.create('A', { status: 'backlog', labels: [], author: 'u' })).number, 2);
  });

  it('stops on a state file without a numeric issue, naming it', async () => {
    const dir = join(root, '.werk', 'state');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '3.json'), '{"stage":"done"}');
    await assert.rejects(src.create('A', { status: 'backlog', labels: [], author: 'u' }), /3\.json/);
    assert.deepEqual(readdirSync(join(root, '.werk', 'issues')).filter((f) => f.endsWith('.md')), []);
  });

  it('starts at 1 with an empty state directory', async () => {
    mkdirSync(join(root, '.werk', 'state'), { recursive: true });
    assert.equal((await src.create('A', { status: 'backlog', labels: [], author: 'u' })).number, 1);
  });

  it('numbers concurrent calls apart', async () => {
    const all = await Promise.all([1, 2, 3].map(() => new FilesSource(root).create('A', { status: 'backlog', labels: [], author: 'u' })));
    assert.deepEqual(all.map((r) => r.number).sort(), [1, 2, 3]);
  });
});

describe('setFrontmatterStatus', () => {
  const BODY = '# Add the thing\n\nA body with a rule\n---\nand a "status: done" line.\n';
  const FILE = (status: string, closed = '') => `---\nstatus: ${status}\nlabels: [enhancement]\n# a comment\ncreated: 2026-12-31T14:00:00Z\nauthor: chris\nowner: bob\nclosed_as:${closed}\n---\n${BODY}`;

  it('moves ready to backlog and returns the old status, changing only the status line', async () => {
    put('1-a.md', FILE('ready'));
    assert.equal(src.setFrontmatterStatus(1, 'backlog'), 'ready');
    assert.equal(read('1-a.md'), FILE('backlog'));
  });

  it('closes as duplicate over an existing closed_as: completed, changing only those two lines', async () => {
    put('1-a.md', FILE('done', ' completed'));
    assert.equal(src.setFrontmatterStatus(1, 'rejected', 'duplicate'), 'done');
    assert.equal(read('1-a.md'), FILE('rejected', ' duplicate'));
  });

  it('keeps an existing closed_as without an explicit one, like setStatus', async () => {
    put('1-a.md', FILE('ready', ' duplicate'));
    src.setFrontmatterStatus(1, 'rejected');
    assert.equal(read('1-a.md'), FILE('rejected', ' duplicate'));
    src.setFrontmatterStatus(1, 'ready');
    assert.equal(read('1-a.md'), FILE('ready'));
  });

  it('keeps CRLF line endings and writes nothing when nothing changes', async () => {
    const crlf = FILE('ready').replace(/\n/g, '\r\n');
    put('1-a.md', crlf);
    src.setFrontmatterStatus(1, 'rejected', 'not_planned');
    assert.equal(read('1-a.md'), crlf.replace('status: ready', 'status: rejected').replace('closed_as:', 'closed_as: not_planned'));
    put('2-b.md', FILE('approved'));
    src.setFrontmatterStatus(2, 'approved');
    assert.equal(read('2-b.md'), FILE('approved'));
    assert.ok(readdirSync(dir).every((f) => !f.startsWith('.tmp-')));
  });

  it('refuses a file whose frontmatter does not parse and leaves it', async () => {
    put('1-a.md', 'no frontmatter\n');
    assert.throws(() => src.setFrontmatterStatus(1, 'ready'), /1-a\.md/);
    assert.equal(read('1-a.md'), 'no frontmatter\n');
  });
});

describe('mentions', () => {
  it('returns issues created at or after since, ascending, with their bodies; none without created', async () => {
    put('3-c.md', issueText('ready').replace('2026-12-31T14:00:00Z', '2026-12-31T16:00:00Z'));
    put('1-a.md', issueText('ready'));
    put('2-b.md', '---\nstatus: ready\n---\n# No time\n\nx\n');
    assert.deepEqual(await src.mentions('2026-12-31T14:00:00Z'), [
      { number: 1, created: '2026-12-31T14:00:00Z', body: 'Body.\n' },
      { number: 3, created: '2026-12-31T16:00:00Z', body: 'Body.\n' },
    ]);
    assert.deepEqual((await src.mentions('2026-12-31T15:00:00Z')).map((m) => m.number), [3]);
  });
});

describe('fileIssue and states', () => {
  it('files a Backlog issue with its labels, the body as given, and the next number', async () => {
    put('4-four.md', issueText('ready'));
    const n = await src.fileIssue('Flaky: test, "quoted"', 'The body.\n\n<!-- werk:routine name=r fp=f -->', ['routine', 'a,b', '[c]']);
    assert.equal(n, 5);
    const text = read(readdirSync(dir).find((f) => f.startsWith('5-'))!);
    assert.match(text, /^---\nstatus: backlog\nlabels: \[routine, a b, c\]\ncreated: .*\nauthor: werk\nclosed_as:\n---\n# Flaky: test, "quoted"\n\nThe body\.\n/);
    assert.ok(text.includes('<!-- werk:routine name=r fp=f -->'));
    assert.deepEqual((await src.open()).map((i) => [i.number, i.status]), [[4, 'ready'], [5, null]]);
    assert.deepEqual((await src.ready()).map((i) => i.number), [4]);
  });

  it('reports open and closed_as of the numbers asked for, and leaves out a number with no file', async () => {
    put('1-a.md', issueText('ready'));
    put('2-b.md', issueText('done'));
    put('3-c.md', issueText('rejected'));
    put('4-d.md', issueText('done', '', 'Body.\n').replace('closed_as:', 'closed_as: duplicate'));
    put('5-e.md', issueText('backlog'));
    assert.deepEqual([...(await src.states([1, 2, 3, 4, 5, 9]))], [
      [1, { open: true }],
      [2, { open: false, closedAs: 'completed' }],
      [3, { open: false, closedAs: 'not_planned' }],
      [4, { open: false, closedAs: 'duplicate' }],
      [5, { open: true }],
    ]);
    assert.deepEqual([...(await src.states([]))], []);
  });
});
