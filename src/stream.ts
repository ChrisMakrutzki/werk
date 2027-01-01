// What an agent's stdout means under `werk run`: Claude Code's `--output-format stream-json --verbose` events turned
// into readable lines, the loop counter and the usage of the last `result`. Pure: no process, no file.

import { seconds } from './journal.js';
import { fromApi, type Usage } from './usage.js';

/** The longest line werk buffers; a longer one is cut and its rest skipped up to the next newline. */
export const MAX_LINE = 1024 * 1024;

export type Kind = 'init' | 'say' | 'tool' | 'error' | 'done' | 'werk';

export interface Line {
  kind: Kind;
  text: string;
}

const CUT = 200;

/** Control characters out: U+0000 to U+001F (a tab becomes a space), DEL and U+0080 to U+009F. ESC is one of them. So are the bidirectional controls (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069), which would make a line read in a different order than its bytes. */
export function clean(text: string): string {
  return text.replace(/\t/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

const cut = (text: string): string => (text.length > CUT ? `${text.slice(0, CUT)}…` : text);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** One stdout line as a stream event: a JSON object, else null. */
export function parseEvent(line: string): Obj | null {
  if (!line.startsWith('{')) return null;
  try {
    const v: unknown = JSON.parse(line);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/** The `session_id` an event carries. */
export const eventSession = (e: Obj): string | undefined => {
  const id = str(e.session_id);
  return id !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : undefined;
};

function blocks(e: Obj): Obj[] {
  const content = isObj(e.message) ? e.message.content : undefined;
  return Array.isArray(content) ? content.filter(isObj) : [];
}

const SUMMARY_KEY: Record<string, string> = { Bash: 'command', Read: 'file_path', Edit: 'file_path', Write: 'file_path', NotebookEdit: 'file_path', Grep: 'pattern', Glob: 'pattern', WebFetch: 'url' };

/** What a tool call is about: the command, the file, the pattern, the URL, else its whole input. */
export function toolSummary(name: string, input: unknown): string {
  const key = SUMMARY_KEY[name];
  const v = key !== undefined && isObj(input) ? input[key] : undefined;
  return typeof v === 'string' ? v : (JSON.stringify(input) ?? '');
}

/** The tool calls an `assistant` event holds, in order: name and summary. */
export function toolCalls(e: Obj): { name: string; summary: string; key: string }[] {
  if (e.type !== 'assistant') return [];
  return blocks(e)
    .filter((b) => b.type === 'tool_use')
    .map((b) => {
      const name = str(b.name) ?? '';
      return { name, summary: toolSummary(name, b.input), key: `${name} ${JSON.stringify(b.input)}` };
    });
}

function firstLine(content: unknown): string {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(isObj).map((c) => str(c.text) ?? '').join('\n') : '';
  return text.split(/\r\n|\r|\n/)[0] ?? '';
}

/** The readable lines of one event: at most one per content block. Other event types give none. */
export function readable(e: Obj): Line[] {
  if (e.type === 'system' && e.subtype === 'init') return [{ kind: 'init', text: `session ${str(e.session_id) ?? ''} model ${str(e.model) ?? ''}` }];
  if (e.type === 'assistant') {
    const out: Line[] = [];
    for (const b of blocks(e)) {
      if (b.type === 'text') out.push({ kind: 'say', text: cut((str(b.text) ?? '').replace(/\r?\n/g, ' ')) });
      else if (b.type === 'tool_use') {
        const name = str(b.name) ?? '';
        out.push({ kind: 'tool', text: cut(`${name} ${toolSummary(name, b.input)}`.replace(/\r\n|\r|\n/g, ' ⏎ ')) });
      }
    }
    return out;
  }
  if (e.type === 'user') return blocks(e).filter((b) => b.type === 'tool_result' && b.is_error === true).map((b) => ({ kind: 'error' as const, text: firstLine(b.content) }));
  if (e.type === 'result') {
    const usage = isObj(e.usage) ? fromApi(e.usage).tokens : 0;
    const duration = typeof e.duration_ms === 'number' ? seconds(e.duration_ms) : '?';
    return [{ kind: 'done', text: `${str(e.subtype) ?? 'result'} in ${duration}, ${typeof e.num_turns === 'number' ? e.num_turns : '?'} turns, ${usage} tokens` }];
  }
  return [];
}

/** `HH:MM:SS  <kind>  <text>` in local time, control characters stripped. */
export function formatLine(line: Line, at: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}  ${line.kind}  ${clean(line.text)}`;
}

/** The usage of a `result` event, with `source: 'stream'`; undefined for any other event or one without usage. */
export function resultUsage(e: Obj): Usage | undefined {
  if (e.type !== 'result' || !isObj(e.usage)) return undefined;
  const cost = typeof e.total_cost_usd === 'number' && Number.isFinite(e.total_cost_usd) && e.total_cost_usd >= 0 ? e.total_cost_usd : undefined;
  return { ...fromApi(e.usage), ...(cost !== undefined ? { cost_usd: cost } : {}), source: 'stream' };
}

/** Counts identical tool calls in a row: a different call resets the count to 1; text and results do not touch it. */
export class LoopCounter {
  private last: string | null = null;
  count = 0;

  /** Counts a tool call (name plus its input as JSON); returns the run length of identical calls. */
  call(key: string): number {
    this.count = key === this.last ? this.count + 1 : 1;
    this.last = key;
    return this.count;
  }
}

/** Splits a byte stream into lines, holding at most `max` bytes of one: a longer line is cut and the rest skipped up to its newline. */
export class LineSplitter {
  private buf = '';
  private skipping = false;

  constructor(private max = MAX_LINE) {}

  /** Feeds a chunk; returns the lines it completed. */
  push(chunk: string): string[] {
    const out: string[] = [];
    let rest = chunk;
    for (;;) {
      const nl = rest.indexOf('\n');
      const part = nl === -1 ? rest : rest.slice(0, nl);
      if (!this.skipping) {
        this.buf += part;
        if (this.buf.length > this.max) {
          this.buf = this.buf.slice(0, this.max);
          this.skipping = true;
        }
      }
      if (nl === -1) return out;
      out.push(this.buf);
      this.buf = '';
      this.skipping = false;
      rest = rest.slice(nl + 1);
    }
  }

  /** The unfinished last line at the end of the stream, if any. */
  end(): string | null {
    const last = this.buf;
    this.buf = '';
    this.skipping = false;
    return last === '' ? null : last;
  }
}

/** The text of the last `tool` line in a piece of a readable log, else undefined. */
export function lastTool(text: string): string | undefined {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\d\d:\d\d:\d\d {2}tool {2}(.*)$/.exec(lines[i]!);
    if (m) return clean(m[1]!);
  }
  return undefined;
}
