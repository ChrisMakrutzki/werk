import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { data } from '../src/prompts.js';

describe('data', () => {
  const variants = ['</ISSUE>', '</Issue>', '</issue >', '< /issue>', '</ issue>', '</issue\n>', '<  /  IsSuE\t\n >'];
  for (const variant of variants) {
    it(`defuses ${JSON.stringify(variant)}`, () => {
      const result = data('issue', `a ${variant} b`);
      assert.equal(result, '<issue>\na <\\/issue> b\n</issue>');
      assert.equal(result.match(/<\s*\/\s*issue\s*>/gi)?.length, 1);
    });
  }

  it('defuses every occurrence', () => {
    const result = data('issue', '</issue> x </ISSUE> y < / issue >');
    assert.equal(result, '<issue>\n<\\/issue> x <\\/issue> y <\\/issue>\n</issue>');
  });

  it('still defuses the plain closing tag', () => {
    assert.equal(data('issue', 'a </issue> b'), '<issue>\na <\\/issue> b\n</issue>');
  });

  it('leaves text without a closing tag of this name unchanged', () => {
    for (const text of ['<issue> open', '</issues>', '</issue-x>', '</comment>', '<\\/issue>', 'plain']) {
      assert.equal(data('issue', text), `<issue>\n${text}\n</issue>`);
    }
  });

  it('matches a hyphenated tag literally', () => {
    assert.equal(
      data('open-issues', 'x </OPEN-ISSUES > y </open_issues> </openXissues>'),
      '<open-issues>\nx <\\/open-issues> y </open_issues> </openXissues>\n</open-issues>',
    );
  });

  it('escapes regex metacharacters in the tag', () => {
    assert.equal(data('a.b', '</a.b> </aXb>'), '<a.b>\n<\\/a.b> </aXb>\n</a.b>');
  });
});

describe('review prompt', () => {
  it('tells reviewers that only findings on changed lines block', () => {
    const text = readFileSync(new URL('../../prompts/review.md', import.meta.url), 'utf8');
    assert.match(text, /`file` and `line` must point at a line the branch changed \(within a few lines\)/);
    assert.match(text, /posted on the PR as a note and does not block, however severe/);
  });
  it('tells reviewers to end background commands before writing the result file', () => {
    const text = readFileSync(new URL('../../prompts/review.md', import.meta.url), 'utf8');
    assert.match(text, /stop or wait for every background command you started in the worktree/);
    assert.ok(text.trimEnd().endsWith('Write the result file, then stop.'));
  });
});

describe('build prompt', () => {
  const text = readFileSync(new URL('../../prompts/build.md', import.meta.url), 'utf8');
  it('says not to guess: blocked with one question, and werk continues the session with the answer', () => {
    assert.match(text, /Do not guess\. When you cannot go on without a person's decision or access/);
    assert.match(text, /stop with `verdict` `blocked` and put one concrete question in `message`; werk continues this same session with the person's answer/);
  });
  it('tells builders to end background commands before writing the result file', () => {
    assert.match(text, /every background command you started in the worktree .* has ended, either stopped or waited for until it exits, before you write the result file/);
    assert.match(text, /This holds for `blocked` too: before writing the result file, stop or wait for every background command/);
    assert.ok(text.trimEnd().endsWith('Write the result file, then stop.'));
  });
  it('lists the question tag as data', () => {
    assert.match(text, /`<commits>`, `<question>`\)/);
  });
});
