import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clean, eventSession, formatLine, lastTool, LineSplitter, LoopCounter, parseEvent, readable, resultUsage, toolCalls, toolSummary } from '../src/stream.js';

const assistant = (...content: unknown[]) => ({ type: 'assistant', message: { content } });

describe('stream: readable lines', () => {
  it('turns system/init into an init line', () => {
    assert.deepEqual(readable({ type: 'system', subtype: 'init', session_id: 's1', model: 'opus' }), [{ kind: 'init', text: 'session s1 model opus' }]);
    assert.deepEqual(readable({ type: 'system', subtype: 'hook_started' }), []);
  });

  it('gives one line per text and tool_use block, text on one line and cut at 200 characters', () => {
    const long = 'x'.repeat(250);
    const lines = readable(assistant({ type: 'text', text: 'one\ntwo\r\nthree' }, { type: 'tool_use', name: 'Read', input: { file_path: '/a/b.ts' } }, { type: 'text', text: long }, { type: 'thinking', thinking: 'hm' }));
    assert.deepEqual(lines, [
      { kind: 'say', text: 'one two three' },
      { kind: 'tool', text: 'Read /a/b.ts' },
      { kind: 'say', text: `${'x'.repeat(200)}…` },
    ]);
  });

  it('summarises a tool call by its kind of input', () => {
    assert.equal(toolSummary('Bash', { command: 'npm test', description: 'x' }), 'npm test');
    for (const name of ['Read', 'Edit', 'Write', 'NotebookEdit']) assert.equal(toolSummary(name, { file_path: '/f' }), '/f');
    assert.equal(toolSummary('Grep', { pattern: 'foo', path: '.' }), 'foo');
    assert.equal(toolSummary('Glob', { pattern: '**/*.ts' }), '**/*.ts');
    assert.equal(toolSummary('WebFetch', { url: 'https://x.example', prompt: 'p' }), 'https://x.example');
    assert.equal(toolSummary('Task', { a: 1 }), '{"a":1}');
    assert.equal(toolSummary('Bash', { cmd: 'x' }), '{"cmd":"x"}', 'without the expected key: the whole input');
    const tool = readable(assistant({ type: 'tool_use', name: 'Bash', input: { command: 'y'.repeat(300) } }));
    assert.equal(tool[0]!.text, `Bash ${'y'.repeat(195)}…`, 'name and summary are cut together');
  });

  it('keeps the line breaks of a multi-line tool call visible as a separator', () => {
    const lines = readable(assistant({ type: 'tool_use', name: 'Bash', input: { command: "cat >> a.js <<'EOF'\nexport const x = 1;\r\nEOF" } }));
    assert.deepEqual(lines, [{ kind: 'tool', text: "Bash cat >> a.js <<'EOF' ⏎ export const x = 1; ⏎ EOF" }]);
    const out = formatLine(lines[0]!, new Date(2026, 0, 2, 3, 4, 5));
    assert.doesNotMatch(out, /[\u0000-\u001f\u007f-\u009f]/);
    assert.match(out, / ⏎ export const x = 1; ⏎ EOF/);
    const long = readable(assistant({ type: 'tool_use', name: 'Bash', input: { command: `${'a'.repeat(100)}\n${'b'.repeat(200)}` } }));
    assert.equal(long[0]!.text, `Bash ${'a'.repeat(100)} ⏎ ${'b'.repeat(200 - 5 - 100 - 3)}…`, 'separators count towards the cut');
  });

  it('gives the first line of a tool result that is an error, and nothing for others', () => {
    const user = (...content: unknown[]) => ({ type: 'user', message: { content } });
    assert.deepEqual(readable(user({ type: 'tool_result', is_error: true, content: 'boom\nmore' })), [{ kind: 'error', text: 'boom' }]);
    assert.deepEqual(readable(user({ type: 'tool_result', is_error: true, content: 'boom\r\nmore' })), [{ kind: 'error', text: 'boom' }]);
    assert.deepEqual(readable(user({ type: 'tool_result', is_error: true, content: 'a\rb' })), [{ kind: 'error', text: 'a' }]);
    assert.deepEqual(readable(user({ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'bad\nworse' }] })), [{ kind: 'error', text: 'bad' }]);
    assert.deepEqual(readable(user({ type: 'tool_result', content: 'fine' })), []);
  });

  it('gives a done line from the result event, tokens as fromApi counts them', () => {
    const e = { type: 'result', subtype: 'success', duration_ms: 83_000, num_turns: 4, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 30, cache_creation_input_tokens: 400 } };
    assert.deepEqual(readable(e), [{ kind: 'done', text: 'success in 1m23s, 4 turns, 433 tokens' }]);
    assert.deepEqual(readable({ type: 'rate_limit_event' }), []);
  });

  it('formats HH:MM:SS, two spaces between fields, and strips control characters', () => {
    const at = new Date(2026, 0, 2, 3, 4, 5);
    assert.equal(formatLine({ kind: 'tool', text: 'Bash echo' }, at), '03:04:05  tool  Bash echo');
    assert.equal(formatLine({ kind: 'say', text: 'a\u001b[31mred\tb\u0000\u007f\u0085c' }, at), '03:04:05  say  a[31mred bc');
    assert.equal(clean('keep ünï—✓'), 'keep ünï—✓');
  });

  it('strips bidirectional controls and keeps the characters next to them', () => {
    const at = new Date(2026, 0, 2, 3, 4, 5);
    assert.equal(clean('a\u202Eb\u2066c\u2069d'), 'abcd');
    for (const ch of ['\u061c', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069']) assert.equal(clean(`x${ch}y`), 'xy', ch.charCodeAt(0).toString(16));
    for (const ch of ['\u2029', '\u202f', '\u206a', '\u200b', '\u200d', '\u2060', '\u2065']) assert.equal(clean(`x${ch}y`), `x${ch}y`, ch.charCodeAt(0).toString(16));
    assert.equal(clean('keep ünï—✓'), 'keep ünï—✓');
    assert.ok(formatLine({ kind: 'say', text: 'x\u202Ey' }, at).endsWith('say  xy'));
  });
});

describe('stream: events', () => {
  it('parses a JSON object line only', () => {
    assert.deepEqual(parseEvent('{"type":"x"}'), { type: 'x' });
    for (const bad of ['', 'plain text', '[1]', '"s"', '42', '{broken', 'null']) assert.equal(parseEvent(bad), null, bad);
    assert.equal(eventSession({ session_id: 'abc' }), 'abc');
    assert.equal(eventSession({ session_id: '' }), undefined);
    assert.equal(eventSession({}), undefined);
  });

  it('takes the usage of a result event with source stream', () => {
    assert.deepEqual(resultUsage({ type: 'result', total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 5 } }), { tokens: 15, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.5, source: 'stream' });
    assert.equal(resultUsage({ type: 'result' }), undefined);
    assert.equal(resultUsage({ type: 'assistant', usage: { input_tokens: 1 } }), undefined);
  });

  it('lists the tool calls of an assistant event, keyed by name and input', () => {
    const e = assistant({ type: 'text', text: 'x' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }, { type: 'tool_use', name: 'Read', input: { file_path: '/f' } });
    assert.deepEqual(toolCalls(e), [
      { name: 'Bash', summary: 'ls', key: 'Bash {"command":"ls"}' },
      { name: 'Read', summary: '/f', key: 'Read {"file_path":"/f"}' },
    ]);
    assert.deepEqual(toolCalls({ type: 'user' }), []);
  });

  it('finds the last tool line of a piece of a log', () => {
    const text = 'say  cut off line\n10:00:01  tool  Read /a\n10:00:02  say  thinking\n10:00:03  tool  Bash npm test\n10:00:04  done  success in 1s, 1 turns, 1 tokens\n';
    assert.equal(lastTool(text), 'Bash npm test');
    assert.equal(lastTool('10:00:02  say  tool  Bash x\n'), undefined);
    assert.equal(lastTool(''), undefined);
  });
});

describe('stream: loop counter', () => {
  it('counts identical calls in a row; a different call resets to 1', () => {
    const c = new LoopCounter();
    assert.deepEqual(['a', 'a', 'a', 'b', 'a', 'a'].map((k) => c.call(k)), [1, 2, 3, 1, 1, 2]);
  });
});

describe('stream: line splitter', () => {
  it('joins chunks into lines and keeps an unfinished last line for the end', () => {
    const s = new LineSplitter();
    assert.deepEqual(s.push('ab'), []);
    assert.deepEqual(s.push('c\nde'), ['abc']);
    assert.deepEqual(s.push('f\n\ng'), ['def', '']);
    assert.equal(s.end(), 'g');
    assert.equal(s.end(), null);
  });

  it('cuts a line over the limit and skips the rest up to the next newline', () => {
    const s = new LineSplitter(8);
    assert.deepEqual(s.push('0123456789abc'), []);
    assert.deepEqual(s.push('more\nnext\nlonger than eight\nok'), ['01234567', 'next', 'longer t']);
    assert.equal(s.end(), 'ok');
  });
});

describe('stream: untrusted input', () => {
  it('takes only a session id shaped like one', () => {
    for (const ok of ['abc-123_X', '0b9c3f0e-6f9d-4a8e-9a43-1d1f2f6c9b11']) assert.equal(eventSession({ session_id: ok }), ok);
    for (const bad of ['../../x', 'a/b', 'a b', 'x'.repeat(129), "a'b", 'a\u001b']) assert.equal(eventSession({ session_id: bad }), undefined, bad);
  });

  it('lastTool strips control characters a planted log carries', () => {
    assert.equal(lastTool('10:00:00  tool  Bash \u001b[31mred\u001b]0;title\u0007\n'), 'Bash [31mred]0;title');
  });
});
