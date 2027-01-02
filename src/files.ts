// The files issue source: one Markdown file per issue in <root>/.werk/issues/.
//
//   <n>-<slug>.md   what a person writes: frontmatter, `# Title`, body. werk rewrites only its `status:` and `closed_as:` lines.
//   <n>.log.md      what werk writes: the sticky section at the top, then one section per comment.
//
// Every write goes to a `.tmp-` file in the directory and is renamed over its target. The engine already holds the job's
// lock when it calls `setStatus`, `comment`, `upsertSticky` and `fileIssue`, so only number allocation takes a lock here.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { IssueState, Source } from './ports.js';
import { STICKY_MARKER } from './ports.js';
import { StateStore, withPidLock } from './state.js';
import { type Comment, type Issue, STATUSES, type Status } from './types.js';

/** The directory of the issue files, relative to the project root. */
export const ISSUES_DIR = join('.werk', 'issues');

/** Prefix of the temp file an interrupted write may leave behind. */
export const TEMP_PREFIX = '.tmp-';

const ISSUE_FILE = /^(\d+)-.+\.md$/;
const LOG_FILE = /^(\d+)\.log\.md$/;
const COMMENT_MARKER = /^<!-- werk:comment (\S+) (.+?) -->[ \t]*$/;
export const CLOSED_AS = ['completed', 'not_planned', 'duplicate'] as const;
const DEFAULT_CLOSED_AS = { done: 'completed', rejected: 'not_planned' } as const;

/** `done, PR #13` or `rejected`: a finished job as doctor and import name it. */
export function finishedJob(job: { stage: string; pr?: { number: number } }): string {
  return job.pr ? `${job.stage}, PR #${job.pr.number}` : job.stage;
}

/** The number of an issue file's name, or null for any other file (a log file, a temp file, a stray). */
export function issueFileNumber(name: string): number | null {
  if (name.endsWith('.log.md')) return null;
  const m = ISSUE_FILE.exec(name);
  return m ? Number(m[1]) : null;
}

/** The number of a log file's name (`<n>.log.md`), or null. */
export function logFileNumber(name: string): number | null {
  const m = LOG_FILE.exec(name);
  return m ? Number(m[1]) : null;
}

const optional = (s: z.ZodTypeAny) => z.preprocess((v) => (v === '' ? undefined : v), s.optional());

const Frontmatter = z
  .object({
    status: z.enum([...STATUSES, 'backlog']),
    labels: z.preprocess((v) => (v === '' ? undefined : v), z.array(z.string()).default([])),
    created: optional(z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'expected an ISO time')),
    author: z.preprocess((v) => (v === '' ? undefined : v), z.string().default('unknown')),
    closed_as: optional(z.enum(CLOSED_AS)),
  })
  .passthrough();
export type Frontmatter = {
  status: Status | 'backlog';
  labels: string[];
  created?: string;
  author: string;
  closed_as?: (typeof CLOSED_AS)[number];
} & Record<string, unknown>;

export interface ParsedIssue {
  fm: Frontmatter;
  title: string;
  body: string;
}

export interface Block {
  /** The lines of the file, each without its `\n` (a `\r` stays). */
  lines: string[];
  /** Index of the closing `---` line. */
  close: number;
  fields: Record<string, string | string[]>;
}

function unquote(s: string): string {
  return s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) ? s.slice(1, -1) : s;
}

/** The items of a flow list's inside: split at the commas outside quotes, trimmed, unquoted, empty ones dropped. */
function flowItems(inside: string): string[] {
  const items: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (const ch of inside) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      items.push(cur);
      cur = '';
    } else cur += ch;
  }
  items.push(cur);
  return items.map((x) => unquote(x.trim())).filter((x) => x !== '');
}

/** The frontmatter block: keys with scalar or flow-list values. Throws when the file has none or a line is not `key: value`. Routine files read theirs with it too. */
export function readBlock(text: string): Block {
  const lines = text.split('\n');
  if (lines[0]?.trimEnd() !== '---') throw new Error('no frontmatter: the file must start with a "---" line');
  const close = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (close < 0) throw new Error('frontmatter is not closed by a "---" line');
  const fields: Record<string, string | string[]> = {};
  for (let i = 1; i < close; i++) {
    const line = lines[i]!.trimEnd();
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const m = /^([A-Za-z_][\w-]*)[ \t]*:(.*)$/.exec(line);
    if (!m) throw new Error(`frontmatter line ${i + 1} is not "key: value": ${line}`);
    const v = m[2]!.trim();
    fields[m[1]!] = v.startsWith('[') && v.endsWith(']') ? flowItems(v.slice(1, -1)) : unquote(v);
  }
  return { lines, close, fields };
}

/** Parses and validates one issue file; `name` is its file name, for the title fallback and the error. Throws an Error naming the file. */
export function parseIssueFile(name: string, text: string): ParsedIssue {
  let block: Block;
  let fm: Frontmatter;
  try {
    block = readBlock(text);
    const r = Frontmatter.safeParse(block.fields);
    if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '));
    fm = r.data as Frontmatter;
  } catch (e) {
    throw new Error(`${name}: ${(e as Error).message}`);
  }
  const rest = block.lines.slice(block.close + 1);
  const t = rest.findIndex((l) => l.startsWith('# '));
  if (t < 0) {
    return { fm, title: name.replace(/^\d+-/, '').replace(/\.md$/, '').replace(/-/g, ' '), body: rest.join('\n').replace(/^(?:[ \t\r]*\n)+/, '') };
  }
  return { fm, title: rest[t]!.slice(2).trim(), body: rest.slice(t + 1).join('\n').replace(/^(?:[ \t\r]*\n)+/, '') };
}

/** The slug of a title as file names use it. */
export function slugOf(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'issue';
}

/** The title as the `# title` line and the file name use it: newlines and the space around them become one space. */
export function oneLineTitle(title: string): string {
  return title.replace(/\s*\n\s*/g, ' ').trim();
}

interface Entry {
  number: number;
  file: string;
}

export class FilesSource implements Source {
  readonly dir: string;
  private readonly lock: string;
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    this.dir = join(root, ISSUES_DIR);
    this.lock = join(root, '.werk', 'state', 'issues.lock');
  }

  watchDir(): string {
    return this.dir;
  }

  /** The issue files by number; throws when two share a number. */
  private entries(): Entry[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const seen = new Map<number, string>();
    for (const file of names.sort()) {
      const n = issueFileNumber(file);
      if (n === null) continue;
      const other = seen.get(n);
      if (other !== undefined) throw new Error(`issue W-${n} has two files in .werk/issues/: ${other} and ${file}; remove one`);
      seen.set(n, file);
    }
    return [...seen].map(([number, file]) => ({ number, file })).sort((a, b) => a.number - b.number);
  }

  private entry(n: number): Entry {
    const e = this.entries().find((x) => x.number === n);
    if (!e) throw new Error(`issue W-${n} not found in .werk/issues/`);
    return e;
  }

  /** The taken numbers, ascending: those of the issue files (throws when two share one) and of the logs, even one left without its issue file. */
  numbers(): number[] {
    const out = new Set(this.entries().map((e) => e.number));
    let names: string[] = [];
    try {
      names = readdirSync(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    for (const file of names) {
      const n = logFileNumber(file);
      if (n !== null) out.add(n);
    }
    return [...out].sort((a, b) => a - b);
  }

  /** The `imported_from` of each issue file that has one (URL → number); throws on a file that does not parse. */
  importedFrom(): Map<string, number> {
    const out = new Map<string, number>();
    for (const e of this.entries()) {
      const from = parseIssueFile(e.file, readFileSync(join(this.dir, e.file), 'utf8')).fm.imported_from;
      if (typeof from === 'string' && from !== '') out.set(from, e.number);
    }
    return out;
  }

  /** Runs `fn` under the number allocation lock `create` takes. */
  async locked<T>(fn: () => Promise<T> | T): Promise<T> {
    mkdirSync(join(this.lock, '..'), { recursive: true });
    return withPidLock(this.lock, 30_000, `issue numbers are being allocated by another werk process (${this.lock}); remove it if no werk process is running`, async () => fn());
  }

  /** Writes an imported issue's log (when there is one) and then its file, each atomically; the file comes last so a rerun redoes an interrupted import. Returns the issue file's path. Call it inside `locked`. */
  writeImported(n: number, title: string, text: string, log?: string): string {
    if (log !== undefined) this.write(this.logPath(n), log);
    const path = join(this.dir, `${n}-${slugOf(title)}.md`);
    this.write(path, text);
    return path;
  }

  /** The path of an issue's log file (`<n>.log.md`); the file may not exist. */
  logPath(n: number): string {
    return join(this.dir, `${n}.log.md`);
  }

  /** The path of an issue's file; throws when there is none. */
  path(n: number): string {
    return join(this.dir, this.entry(n).file);
  }

  /** The status an issue file says; throws when the file does not parse. */
  frontmatterStatus(n: number): Status | 'backlog' {
    const e = this.entry(n);
    return parseIssueFile(e.file, readFileSync(join(this.dir, e.file), 'utf8')).fm.status;
  }

  /** Every issue with its frontmatter status, closed ones and `backlog` included, ascending by number. Throws on a file that does not parse. */
  list(): { number: number; title: string; status: Status | 'backlog'; labels: string[] }[] {
    return this.entries().map((e) => {
      const p = parseIssueFile(e.file, readFileSync(join(this.dir, e.file), 'utf8'));
      return { number: e.number, title: p.title, status: p.fm.status, labels: p.fm.labels };
    });
  }

  private write(path: string, text: string): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = join(this.dir, `${TEMP_PREFIX}${process.pid}-${Math.random().toString(36).slice(2)}`);
    try {
      writeFileSync(tmp, text);
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  private readLog(n: number): string {
    const p = this.logPath(n);
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  }

  private comments(n: number): Comment[] {
    const text = this.readLog(n).replace(new RegExp(`^${STICKY_MARKER}\\n[\\s\\S]*?\\n${STICKY_MARKER}[ \\t]*(?:\\n|$)`), '');
    const out: { time: string; author: string; lines: string[] }[] = [];
    for (const line of text.split('\n')) {
      const m = COMMENT_MARKER.exec(line);
      if (m) out.push({ time: m[1]!, author: m[2]!, lines: [] });
      else out.at(-1)?.lines.push(line);
    }
    return out.map((c) => {
      const heading = `## ${c.time} · ${c.author}`;
      const lines = c.lines[0]?.trimEnd() === heading ? c.lines.slice(1) : c.lines;
      return { author: c.author, body: lines.join('\n').replace(/^\n+/, '').trimEnd() };
    });
  }

  private build(e: Entry, text = readFileSync(join(this.dir, e.file), 'utf8')): { issue: Issue; created?: string } {
    const p = parseIssueFile(e.file, text);
    const status = p.fm.status;
    const open = status !== 'done' && status !== 'rejected';
    const closedAs = p.fm.closed_as ?? (status === 'done' ? 'completed' : status === 'rejected' ? 'not_planned' : undefined);
    const issue: Issue = {
      number: e.number,
      title: p.title,
      body: p.body,
      author: p.fm.author,
      labels: p.fm.labels,
      comments: this.comments(e.number),
      status: status === 'backlog' ? null : status,
      open,
      ...(!open && closedAs ? { closedAs } : {}),
    };
    return { issue, created: p.fm.created };
  }

  async ready(): Promise<Issue[]> {
    return this.entries()
      .map((e) => this.build(e).issue)
      .filter((i) => i.status === 'ready');
  }

  async open(): Promise<{ number: number; title: string; status: Status | null }[]> {
    return this.entries()
      .map((e) => this.build(e).issue)
      .filter((i) => i.open)
      .map((i) => ({ number: i.number, title: i.title, status: i.status }));
  }

  async get(n: number): Promise<Issue> {
    return this.build(this.entry(n)).issue;
  }

  async setStatus(n: number, status: Status): Promise<void> {
    this.rewrite(n, status, (fm) => fm.closed_as ?? DEFAULT_CLOSED_AS[status as 'done' | 'rejected']);
  }

  /**
   * Sets the `status:` and `closed_as:` lines of an issue file, as `setStatus` does, and returns the status it had. `closedAs` is
   * written for `done` and `rejected` (it overwrites an existing one); without it an existing `closed_as` is kept. Other statuses empty it.
   */
  setFrontmatterStatus(n: number, status: Status | 'backlog', closedAs?: (typeof CLOSED_AS)[number]): Status | 'backlog' {
    return this.rewrite(n, status, (fm) => closedAs ?? fm.closed_as ?? DEFAULT_CLOSED_AS[status as 'done' | 'rejected']);
  }

  /** `closedFor` gives the `closed_as` a `done` or `rejected` file ends with. Returns the status the file had. */
  private rewrite(n: number, status: Status | 'backlog', closedFor: (fm: Frontmatter) => (typeof CLOSED_AS)[number] | undefined): Status | 'backlog' {
    const e = this.entry(n);
    const path = join(this.dir, e.file);
    const text = readFileSync(path, 'utf8');
    // A file without a `status:` line is fine here: werk adds it. Anything else wrong with the frontmatter refuses the write.
    let block: Block;
    let fm: Frontmatter;
    try {
      block = readBlock(text);
      const r = Frontmatter.safeParse({ status: 'backlog', ...block.fields });
      if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '));
      fm = r.data as Frontmatter;
    } catch (err) {
      throw new Error(`${e.file}: ${(err as Error).message}`);
    }
    const { lines, close: end } = block;
    let close = end;
    const eol = lines[close]!.endsWith('\r') ? '\r' : '';
    const find = (key: string) => lines.findIndex((l, i) => i > 0 && i < close && new RegExp(`^${key}[ \\t]*:`).test(l));
    const set = (key: string, value: string) => {
      const line = `${key}:${value ? ` ${value}` : ''}${eol}`;
      const i = find(key);
      if (i >= 0) lines[i] = line;
      else lines.splice(close++, 0, line);
    };
    if (fm.status !== status || find('status') < 0) set('status', status);
    const want = status === 'done' || status === 'rejected' ? closedFor(fm)! : '';
    if ((fm.closed_as ?? '') !== want) set('closed_as', want);
    const next = lines.join('\n');
    if (next !== text) this.write(path, next);
    return fm.status;
  }

  async comment(n: number, body: string): Promise<void> {
    this.entry(n);
    const t = new Date().toISOString();
    const text = this.readLog(n);
    this.write(this.logPath(n), `${text}${text && !text.endsWith('\n') ? '\n' : ''}\n<!-- werk:comment ${t} werk -->\n## ${t} · werk\n\n${body}\n`);
  }

  async upsertSticky(n: number, body: string): Promise<void> {
    this.entry(n);
    const clean = body.startsWith(STICKY_MARKER) ? body.slice(STICKY_MARKER.length) : body;
    const section = `${STICKY_MARKER}\n${clean.trim()}\n${STICKY_MARKER}\n`;
    const text = this.readLog(n);
    const existing = new RegExp(`^${STICKY_MARKER}\\n[\\s\\S]*?\\n${STICKY_MARKER}[ \\t]*(?:\\n|$)`).exec(text);
    const rest = existing ? text.slice(existing[0].length) : text;
    this.write(this.logPath(n), section + (rest && !rest.startsWith('\n') ? '\n' : '') + rest);
  }

  async fileIssue(title: string, body: string, labels: string[] = []): Promise<number> {
    // A label must fit a flow list.
    const fit = labels.map((l) => l.replace(/[,[\]"'\r\n]+/g, ' ').trim()).filter(Boolean);
    return (await this.create(title, { status: 'backlog', labels: fit, author: 'werk', body })).number;
  }

  async states(numbers: number[]): Promise<Map<number, IssueState>> {
    const out = new Map<number, IssueState>();
    if (!numbers.length) return out;
    const entries = new Map(this.entries().map((e) => [e.number, e]));
    for (const n of numbers) {
      const e = entries.get(n);
      if (!e) continue;
      const { issue } = this.build(e);
      out.set(n, { open: issue.open, ...(issue.closedAs ? { closedAs: issue.closedAs } : {}) });
    }
    return out;
  }

  /**
   * Writes a new issue file under the number allocation lock: one above the highest number of an issue file, a log, a job in `.werk/state/` and the PR of such a job (a finished job's number is never reused). A `.werk/state/<n>.json` that cannot be read (not JSON, or no numeric `issue`) stops the allocation with an error naming the file, so its number is never handed out again. Without `body` the file ends
   * with the title line and a blank line. Labels must already fit a flow list (no `,`, `[`, `]`, quotes or newlines).
   */
  async create(title: string, opts: { status: Status | 'backlog'; labels: string[]; author: string; body?: string }): Promise<{ number: number; path: string }> {
    mkdirSync(join(this.lock, '..'), { recursive: true });
    return withPidLock(this.lock, 30_000, `issue numbers are being allocated by another werk process (${this.lock}); remove it if no werk process is running`, async () => {
      const store = new StateStore(this.root);
      const jobs = readdirSync(join(this.root, '.werk', 'state'))
        .filter((f) => /^\d+\.json$/.test(f))
        .map((f) => {
          const job = store.get(Number(f.slice(0, -5)));
          if (typeof job?.issue !== 'number') throw new Error(`${join(this.root, '.werk', 'state', f)}: no numeric "issue"`);
          return job;
        });
      const n = Math.max(0, ...this.numbers(), ...jobs.map((j) => j.issue), ...jobs.flatMap((j) => (j.pr ? [j.pr.number] : []))) + 1;
      const one = oneLineTitle(title);
      const { body } = opts;
      const tail = body === undefined ? '' : `${body}${body.endsWith('\n') ? '' : '\n'}`;
      const text = `---\nstatus: ${opts.status}\nlabels: [${opts.labels.join(', ')}]\ncreated: ${new Date().toISOString()}\nauthor: ${opts.author}\nclosed_as:\n---\n# ${one}\n\n${tail}`;
      const path = join(this.dir, `${n}-${slugOf(one)}.md`);
      this.write(path, text);
      return { number: n, path };
    });
  }

  async mentions(since: string): Promise<{ number: number; created: string; body: string }[]> {
    const out: { number: number; created: string; body: string }[] = [];
    for (const e of this.entries()) {
      const { issue, created } = this.build(e);
      if (created !== undefined && Date.parse(created) >= Date.parse(since)) out.push({ number: e.number, created, body: issue.body });
    }
    return out;
  }
}
