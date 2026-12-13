import assert from 'node:assert/strict';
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
