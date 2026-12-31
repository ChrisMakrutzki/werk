// Routines: Markdown files that file proposals into the Backlog on a loose cadence (`every: 7d` = at most once per 7 days).
// This file holds what needs no engine: loading and validating the files, due and order, sanitizing and dedup of proposals, the
// prompt, the command runner and the filing. The hand-out (`werk next`), the report and the commands are in engine.ts.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { type Config, ConfigError, durationMs } from './config.js';
import { openAppendNoFollow, readFileNoFollow } from './exec.js';
import { readBlock } from './files.js';
import { actionKey, type Journal, type JournalEntry, type StartedEntry } from './journal.js';
import { type IssueState, ROUTINE_LABEL, type Source } from './ports.js';
import { data, renderTemplate } from './prompts.js';
import { parseRoutineResult, RoutineProposal, routineJsonSchema } from './results.js';
import { ROUTINE_NAME } from './subject.js';

/** The routines werk ships, next to `prompts/`; a missing folder means there are none. `WERK_SHIPPED_ROUTINES` replaces it, for tests that need built-ins. */
export const SHIPPED_ROUTINES = fileURLToPath(new URL('../../routines/', import.meta.url));

/** The shortest `every`. */
const MIN_EVERY_MS = 3600e3;

/** Why a routine is off, the first that applies in this order. */
export type OffReason = 'routines disabled' | 'not enabled' | 'enabled: false' | 'disabled in config';

export interface Routine {
  name: string;
  origin: 'project' | 'built-in' | 'built-in, overridden';
  /** The effective file, absolute. */
  file: string;
  /** Its path as messages show it. */
  shown: string;
  /** The effective file, verbatim. */
  text: string;
  every: string;
  everyMs: number;
  agent?: string;
  command?: string;
  labels: string[];
  max_issues: number;
  max_open: number;
  timeout: string;
  timeoutMs: number;
  context: string[];
  enabled: boolean;
  /** The prompt of an agent routine. */
  body: string;
  /** Set when the routine is off. */
  off?: OffReason;
}

// ── the files ──────────────────────────────────────────────────────────────

const unset = (v: unknown) => (v === '' ? undefined : v);
const whole = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v);
const flag = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);
const DURATION_TEXT = 'a duration like "90s", "20m", "1h", "2d" or "1w"';
const duration = z.string().refine((s) => durationMs(s) !== null, DURATION_TEXT);

const Frontmatter = z
  .object({
    every: z.string({ error: 'required: a duration like "7d", at least 1h' }).superRefine((s, ctx) => {
      const ms = durationMs(s);
      if (ms === null) ctx.addIssue({ code: 'custom', message: DURATION_TEXT });
      else if (ms < MIN_EVERY_MS) ctx.addIssue({ code: 'custom', message: `${s} is shorter than 1h` });
    }),
    agent: z.preprocess(unset, z.string().optional()),
    command: z.preprocess(unset, z.string().optional()),
    labels: z.preprocess(unset, z.array(z.string().min(1)).default([])),
    max_issues: z.preprocess((v) => whole(unset(v)), z.number().int().positive().default(1)),
    max_open: z.preprocess((v) => whole(unset(v)), z.number().int().positive().default(3)),
    timeout: z.preprocess(unset, duration.default('20m')),
    context: z.preprocess(unset, z.array(z.string().min(1)).default([])),
    enabled: z.preprocess((v) => flag(unset(v)), z.boolean().default(true)),
  })
  .strict()
  .superRefine((f, ctx) => {
    if ((f.agent === undefined) === (f.command === undefined)) ctx.addIssue({ code: 'custom', message: 'a routine has exactly one of "agent" and "command"' });
    if (f.command !== undefined && f.context.length) ctx.addIssue({ code: 'custom', path: ['context'], message: '"context" only applies to an agent routine' });
  });

const issuesOf = (e: z.ZodError): string[] => e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);

/** Parses one routine file; throws an Error naming the file and the key. `state` is not set: the config decides it. */
export function parseRoutineFile(name: string, shown: string, file: string, text: string, origin: 'project' | 'built-in' = 'project'): Routine {
  const fail = (what: string): never => {
    throw new Error(`${shown}: ${what}`);
  };
  let block: ReturnType<typeof readBlock>;
  try {
    block = readBlock(text);
  } catch (e) {
    return fail((e as Error).message);
  }
  const fields: Record<string, unknown> = { ...block.fields };
  const r = Frontmatter.safeParse(fields);
  if (!r.success) {
    return fail(issuesOf(r.error).join('; '));
  }
  const f = r.data;
  const body = block.lines.slice(block.close + 1).join('\n').trim();
  if (f.agent !== undefined && body === '') fail('the body is empty: an agent routine needs its prompt after the closing "---"');
  return {
    name,
    origin,
    file,
    shown,
    text,
    every: f.every,
    everyMs: durationMs(f.every)!,
    ...(f.agent !== undefined ? { agent: f.agent } : {}),
    ...(f.command !== undefined ? { command: f.command } : {}),
    labels: f.labels,
    max_issues: f.max_issues,
    max_open: f.max_open,
    timeout: f.timeout,
    timeoutMs: durationMs(f.timeout)!,
    context: f.context,
    enabled: f.enabled,
    body: f.agent !== undefined ? body : '',
  };
}

interface RawFile {
  name: string;
  file: string;
  shown: string;
  text: string;
}

/** The `.md` files of a folder as raw files; a missing folder has none. A bad name or an unreadable file is a problem. */
function readFolder(dir: string, shown: (name: string) => string, problems: string[]): RawFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') return [];
    throw e;
  }
  const out: RawFile[] = [];
  for (const file of names.sort()) {
    if (!file.endsWith('.md')) continue;
    const name = file.slice(0, -'.md'.length);
    if (!ROUTINE_NAME.test(name)) {
      problems.push(`${shown(name)}: a routine's file name must be lowercase letters, digits and dashes, starting with a letter or digit, at most 64 characters, then ".md"`);
      continue;
    }
    try {
      out.push({ name, file: join(dir, file), shown: shown(name), text: readFileNoFollow(join(dir, file)) });
    } catch (e) {
      problems.push(`${shown(name)}: ${(e as Error).message}`);
    }
  }
  return out;
}

function parseAll(files: RawFile[], origin: 'project' | 'built-in', problems: string[]): Map<string, Routine> {
  const out = new Map<string, Routine>();
  for (const f of files) {
    try {
      out.set(f.name, parseRoutineFile(f.name, f.shown, f.file, f.text, origin));
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  return out;
}

/** Where the built-ins are read from: the test override, else the package's folder. */
export const shippedRoutinesDir = (): string => process.env.WERK_SHIPPED_ROUTINES ?? SHIPPED_ROUTINES;

/**
 * Every routine, project and built-in, sorted by name, each on or off with its reason, and every problem found: invalid files and
 * names, names in `enable` and `disabled` that are no routine, unknown profiles and a missing `source.backlog` of an on routine.
 * A project file replaces the built-in of its name whole.
 */
export function collectRoutines(root: string, config: Config, shippedDir = shippedRoutinesDir()): { routines: Routine[]; problems: string[] } {
  const problems: string[] = [];
  const project = parseAll(readFolder(join(root, '.werk', 'routines'), (n) => `.werk/routines/${n}.md`, problems), 'project', problems);
  const builtIn = parseAll(readFolder(shippedDir, (n) => `routines/${n}.md (built-in)`, problems), 'built-in', problems);
  const { enable, disabled } = config.routines;
  for (const n of enable) if (!builtIn.has(n)) problems.push(`config: [routines] enable: "${n}" is no built-in routine${builtIn.size ? ` (built-ins: ${[...builtIn.keys()].join(', ')})` : ' (werk ships none)'}`);
  for (const n of disabled) if (!project.has(n) && !builtIn.has(n)) problems.push(`config: [routines] disabled: "${n}" is no routine`);

  const routines: Routine[] = [];
  for (const [name, r] of project) routines.push({ ...r, origin: builtIn.has(name) ? 'built-in, overridden' : 'project' });
  for (const [name, r] of builtIn) if (!project.has(name)) routines.push(r);
  routines.sort((a, b) => a.name.localeCompare(b.name));
  for (const r of routines) {
    const off: OffReason | undefined = !config.routines.enabled ? 'routines disabled' : r.origin === 'built-in' && !enable.includes(r.name) ? 'not enabled' : !r.enabled ? 'enabled: false' : disabled.includes(r.name) ? 'disabled in config' : undefined;
    if (off) r.off = off;
    else {
      if (r.agent !== undefined && !Object.hasOwn(config.agents, r.agent)) problems.push(`${r.shown}: agent: no agent profile named "${r.agent}"`);
      if (config.source.kind === 'github-project' && config.source.backlog === undefined) problems.push(`${r.shown}: routines file their proposals into the Backlog: set source.backlog to a status option of the board`);
    }
  }
  return { routines, problems };
}

/** `collectRoutines`, or a ConfigError naming every problem. */
export function loadRoutines(root: string, config: Config, shippedDir?: string): Routine[] {
  const { routines, problems } = collectRoutines(root, config, shippedDir);
  if (problems.length) throw new ConfigError(`routines are invalid:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return routines;
}

// ── attempts and due ───────────────────────────────────────────────────────

/** `.werk/state/routines/<name>/attempt.json`: the running attempt, and the checkout its agent works in. */
export interface AttemptRecord {
  id: string;
  started: string;
  kind: 'agent' | 'command';
  checkout?: string;
}

export function readAttempt(file: string): AttemptRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as Partial<AttemptRecord>;
    return typeof r.id === 'string' && typeof r.started === 'string' && (r.kind === 'agent' || r.kind === 'command') ? (r as AttemptRecord) : undefined;
  } catch {
    return undefined;
  }
}

export function writeAttempt(file: string, record: AttemptRecord): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n');
  renameSync(tmp, file);
}

/** When the routine was last attempted (epoch ms of its newest `started` line), if ever. */
export function lastAttempt(entries: JournalEntry[], name: string): number | undefined {
  const e = entries.findLast((x) => x.routine === name && x.kind === 'started' && x.stage === 'routine');
  return e ? Date.parse(e.at) : undefined;
}

/** The attempt of a routine the journal says has not ended: its newest `started` line without a valid report or `abandoned` after it. */
export function runningAttempt(running: Map<string, StartedEntry>, name: string): StartedEntry | undefined {
  return running.get(actionKey({ routine: name }, 'routine'));
}

/** Whether an attempt that began at `startedAt` and has no report still counts as running: until `timeoutMs` after its start, or while its caller (`held`) still runs it. */
export function attemptRunning(startedAt: number, timeoutMs: number, now: number, held = false): boolean {
  return held || now < startedAt + timeoutMs;
}

/** Whether a routine is due: on, no running attempt, and never attempted or `last + every <= now`. Pure arithmetic. */
export function isDue(r: Pick<Routine, 'off' | 'everyMs' | 'timeoutMs'>, a: { last?: number; running?: number }, now: number, held = false): boolean {
  if (r.off) return false;
  if (a.running !== undefined && attemptRunning(a.running, r.timeoutMs, now, held)) return false;
  return a.last === undefined || a.last + r.everyMs <= now;
}

/** Due routines in hand-out order: never attempted first, by name; then the oldest `last + every` first. */
export function dueOrder<T extends { name: string; everyMs: number; last?: number }>(due: T[]): T[] {
  const when = (t: T): number => (t.last === undefined ? -Infinity : t.last + t.everyMs);
  return [...due].sort((a, b) => (when(a) === when(b) ? a.name.localeCompare(b.name) : when(a) < when(b) ? -1 : 1));
}

// ── sanitizing and dedup ───────────────────────────────────────────────────

export const TITLE_MAX = 256;
export const BODY_MAX = 60_000;
const FP_MAX = 64;

/** One line, no control characters, whitespace collapsed, at most 256 characters; empty when nothing is left. */
export function cleanTitle(title: string): string {
  return title
    .replace(/[\r\n\t]/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TITLE_MAX);
}

const MARKER_START = /<!--\s*werk:/gi;

const MENTION = /(?<!\w)@([A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9_.-]*[A-Za-z0-9_])?)/g;

/**
 * Plain Markdown text made safe: every `<!--` shows up in the rendered issue, and every `@mention` is in backticks. A wrapped
 * mention never touches a backtick run of the text around it (`prev` and `next` are the characters outside the segment): it
 * would join it into a longer run and change what the run closes, so a space goes between.
 */
function plainText(text: string, prev: string, next: string): string {
  return text.replaceAll('<!--', '&lt;!--').replace(MENTION, (m, _name: string, at: number, whole: string) => {
    const before = at > 0 ? whole[at - 1] : prev;
    const after = at + m.length < whole.length ? whole[at + m.length] : next;
    return `${before === '`' ? ' ' : ''}\`${m}\`${after === '`' ? ' ' : ''}`;
  });
}

/**
 * One chunk of lines that Markdown reads as one run of inline text, with `@mention`s outside code spans in backticks. A backtick run
 * that closes no code span within the chunk (a stray one, an unclosed fence) is written as `&#96;` so it cannot pair with one the
 * wrapping adds, and a backtick after an odd number of backslashes is literal, not the start of a code span.
 */
function inlineText(text: string): string {
  const spans: { plain: boolean; text: string }[] = [];
  let plain = '';
  const flush = (): void => {
    if (plain) spans.push({ plain: true, text: plain });
    plain = '';
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '\\') {
      let j = i;
      while (text[j] === '\\') j++;
      // An odd run of backslashes escapes the backtick after it.
      const keep = text[j] === '`' && (j - i) % 2 === 1 ? j + 1 : j;
      plain += text.slice(i, keep);
      i = keep;
    } else if (c === '`') {
      let j = i;
      while (text[j] === '`') j++;
      const n = j - i;
      let close = -1;
      for (const m of text.slice(j).matchAll(/`+/g)) {
        if (m[0].length === n) {
          close = j + m.index!;
          break;
        }
      }
      if (close === -1) {
        plain += '&#96;'.repeat(n);
        i = j;
      } else {
        flush();
        spans.push({ plain: false, text: text.slice(i, close + n) });
        i = close + n;
      }
    } else {
      plain += c;
      i++;
    }
  }
  flush();
  return spans.map((s, k) => (s.plain ? plainText(s.text, spans[k - 1]?.text.at(-1) ?? '', spans[k + 1]?.text[0] ?? '') : s.text)).join('');
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_END = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
/** A line that starts a block of its own: a list item, a quote, a thematic break or a setext underline. */
const BLOCK_START = /^ {0,3}(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>|(?:[-*_][ \t]*){3,}$|=+[ \t]*$|-+[ \t]*$)/;

/**
 * The body with every `@mention` outside a code span in backticks, whatever backticks surround it. Markdown is read in blocks first,
 * as GitHub does: an inline code span never crosses a blank line, a heading, a list item, a quote or a fence, and only a fence that
 * closes is code. The lines of a closed fence stay as they are; everything else goes through `inlineText` chunk by chunk.
 */
function neutralize(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let chunk: string[] = [];
  const flush = (): void => {
    if (chunk.length) out.push(inlineText(chunk.join('\n')));
    chunk = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence && !(fence[1]![0] === '`' && fence[2]!.includes('`'))) {
      flush();
      const end = lines.findIndex((l, k) => {
        if (k <= i) return false;
        const e = FENCE_END.exec(l);
        return e !== null && e[1]![0] === fence[1]![0] && e[1]!.length >= fence[1]!.length;
      });
      if (end !== -1) {
        out.push(...lines.slice(i, end + 1));
        i = end;
      } else {
        // Unclosed: not trusted as code. The line is a block of its own, its backticks are escaped.
        out.push(inlineText(line));
      }
    } else if (/^[ \t]*$/.test(line)) {
      flush();
      out.push(line);
    } else if (HEADING.test(line)) {
      flush();
      out.push(inlineText(line));
    } else {
      if (BLOCK_START.test(line)) flush();
      chunk.push(line);
    }
  }
  flush();
  return out.join('\n');
}

/**
 * Cut to 60,000 characters first (the escaping may add a few, so the cut moves in until the result fits), `<!-- werk:` removed (also
 * what the removal itself joins), every other `<!--` escaped, and `@mention`s outside code put in backticks.
 */
export function cleanBody(body: string): string {
  let cut = BODY_MAX;
  const lf = body.replace(/\r\n?/g, '\n');
  for (;;) {
    let text = lf.slice(0, cut);
    while (new RegExp(MARKER_START.source, 'i').test(text)) text = text.replace(MARKER_START, '');
    const done = neutralize(text);
    if (done.length <= BODY_MAX) return done;
    cut -= done.length - BODY_MAX;
  }
}

/** Lowercase `[a-z0-9-]`, at most 64 characters; without a usable one, the first 16 hex characters of the sha256 of the cleaned title. */
export function cleanFingerprint(fingerprint: string | undefined, cleanedTitle: string): string {
  const fp = (fingerprint ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, FP_MAX);
  return fp || createHash('sha256').update(cleanedTitle).digest('hex').slice(0, 16);
}

export interface CleanProposal {
  title: string;
  body: string;
  fp: string;
}

/** A proposal as it is filed; null when its title is empty after cleaning. */
export function sanitizeProposal(p: RoutineProposal): CleanProposal | null {
  const title = cleanTitle(p.title);
  if (!title) return null;
  return { title, body: cleanBody(p.body), fp: cleanFingerprint(p.fingerprint, title) };
}

/** The issue body: the provenance line, the proposal's body, the marker. */
export function issueBody(routine: string, body: string, fp: string): string {
  return `Filed by routine \`${routine}\` from automated input; review before moving to Ready.\n\n${body}\n\n<!-- werk:routine name=${routine} fp=${fp} -->`;
}

export interface Skipped {
  title: string;
  why: string;
}

/**
 * What to file of the proposals, in order. Skipped: a fingerprint an earlier `filed` line of this routine names with an issue that is
 * open or was closed as `not_planned` or `duplicate` (closed as `completed`, or gone, may be filed again), and a fingerprint twice in one result
 * (the first wins). At most `min(max_issues, max_open - open)` are filed, `open` being the distinct issues of the routine's `filed` lines that are open.
 */
export function decideFiling(
  limits: { max_issues: number; max_open: number },
  filed: { fp: string; number: number }[],
  states: Map<number, IssueState>,
  proposals: CleanProposal[],
  ref: (n: number) => string = (n) => `#${n}`,
): { file: CleanProposal[]; skipped: Skipped[] } {
  const open = new Set(filed.filter((f) => states.get(f.number)?.open).map((f) => f.number)).size;
  const room = Math.max(0, Math.min(limits.max_issues, limits.max_open - open));
  const file: CleanProposal[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<string>();
  for (const p of proposals) {
    if (seen.has(p.fp)) {
      skipped.push({ title: p.title, why: `fingerprint ${p.fp} is in this result already` });
      continue;
    }
    seen.add(p.fp);
    const blocking = filed
      .filter((f) => f.fp === p.fp)
      .map((f) => ({ n: f.number, s: states.get(f.number) }))
      .find((x) => x.s !== undefined && (x.s.open || x.s.closedAs === 'not_planned' || x.s.closedAs === 'duplicate'));
    if (blocking) {
      skipped.push({ title: p.title, why: `${ref(blocking.n)} was filed for it and is ${blocking.s!.open ? 'open' : `closed as ${blocking.s!.closedAs}`}` });
      continue;
    }
    if (file.length >= room) {
      skipped.push({ title: p.title, why: limits.max_issues <= limits.max_open - open ? `over max_issues (${limits.max_issues})` : `max_open (${limits.max_open}) reached: ${open} of this routine's issues are open` });
      continue;
    }
    file.push(p);
  }
  return { file, skipped };
}

/** The `filed` lines of a routine, oldest first. */
export function filedBy(entries: JournalEntry[], name: string): { fp: string; number: number; title: string; at: string }[] {
  const out: { fp: string; number: number; title: string; at: string }[] = [];
  for (const e of entries) if (e.routine === name && e.kind === 'filed' && Number.isSafeInteger(e.number) && e.number > 0) out.push({ fp: e.fp, number: e.number, title: e.title, at: e.at });
  return out;
}

export interface FilingDeps {
  source: Pick<Source, 'states' | 'fileIssue'>;
  journal: Pick<Journal, 'read' | 'append'>;
  ref: (n: number) => string;
}

/** What `fileProposals` would file and skip, with nothing changed. A proposal with an empty title is skipped. */
export async function planFiling(deps: FilingDeps, r: Routine, proposals: RoutineProposal[]): Promise<{ file: CleanProposal[]; skipped: Skipped[] }> {
  const empty: Skipped[] = [];
  const clean: CleanProposal[] = [];
  for (const p of proposals) {
    const c = sanitizeProposal(p);
    if (c) clean.push(c);
    else empty.push({ title: p.title, why: 'the title is empty after cleaning' });
  }
  const filed = filedBy(deps.journal.read(), r.name);
  const states = await deps.source.states([...new Set(filed.map((f) => f.number))]);
  const d = decideFiling(r, filed, states, clean, deps.ref);
  return { file: d.file, skipped: [...empty, ...d.skipped] };
}

/** Files the proposals as Backlog issues, journaling a `filed` line after each; a failure of the source throws, the lines already written stay. Each skip is said on stderr. */
export async function fileProposals(deps: FilingDeps, r: Routine, proposals: RoutineProposal[]): Promise<{ filed: number[]; skipped: Skipped[] }> {
  const plan = await planFiling(deps, r, proposals);
  for (const s of plan.skipped) console.error(`werk: routine ${r.name}: skipped "${s.title}": ${s.why}`);
  const labels = [ROUTINE_LABEL, ...r.labels.filter((l) => l !== ROUTINE_LABEL)];
  const filed: number[] = [];
  for (const p of plan.file) {
    const n = await deps.source.fileIssue(p.title, issueBody(r.name, p.body, p.fp), labels);
    deps.journal.append({ routine: r.name }, { kind: 'filed', fp: p.fp, number: n, title: p.title });
    filed.push(n);
  }
  return { filed, skipped: plan.skipped };
}

/** The line `werk report routine:<name>` prints. */
export function describeRoutineReport(r: { routine: string; filed: number[]; skipped: Skipped[] }, ref: (n: number) => string): string {
  const parts = [...(r.filed.length ? [`filed ${r.filed.map(ref).join(', ')}`] : []), ...(r.skipped.length ? [`skipped ${r.skipped.length}`] : [])];
  return `routine ${r.routine}: ${parts.length ? parts.join('; ') : 'noop'}`;
}

// ── the prompt ─────────────────────────────────────────────────────────────

/** The days an earlier closed issue stays in the prompt. */
const EARLIER_DAYS = 90;

/** The prompt's list of this routine's earlier issues: open ones, and closed ones filed in the last 90 days, as `#n state (closed as): title (fp …)`. */
export function earlierIssues(filed: { fp: string; number: number; title: string; at: string }[], states: Map<number, IssueState>, now: number, ref: (n: number) => string = (n) => `#${n}`): string {
  const lines: string[] = [];
  const seen = new Set<number>();
  for (const f of filed) {
    const s = states.get(f.number);
    if (!s || seen.has(f.number)) continue;
    if (!s.open && now - Date.parse(f.at) > EARLIER_DAYS * 86400e3) continue;
    seen.add(f.number);
    lines.push(`${ref(f.number)} ${s.open ? 'open' : 'closed'}${s.closedAs ? ` (${s.closedAs})` : ''}: ${f.title} (fp ${f.fp})`);
  }
  return data('earlier-issues', lines.length ? lines.join('\n') : '(none)');
}

/** The routine prompt: the body, the result schema and path, the rules, the context outputs and the earlier issues. */
export function routinePrompt(root: string, r: Routine, parts: { cwd: string; base: string; resultFile: string; context: string[]; earlier: string }): string {
  return renderTemplate(root, ['routine'], {
    routine: r.name,
    cwd: parts.cwd,
    base: parts.base,
    body: r.body,
    max_issues: String(r.max_issues),
    schema: JSON.stringify(routineJsonSchema(), null, 2),
    result_file: parts.resultFile,
    context: parts.context.length ? `## Context\n\nWhat these commands printed when werk ran them, for this routine:\n\n${parts.context.join('\n\n')}\n\n` : '',
    earlier: parts.earlier,
  });
}

// ── running commands ───────────────────────────────────────────────────────

const CONTEXT_MAX = 100 * 1024;
const COMMAND_MAX = 1024 * 1024;
/** How long a command that was sent SIGTERM may take before it gets SIGKILL. */
const KILL_AFTER_MS = 5000;

export interface Limited {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** More stdout than the cap. */
  overflow: boolean;
  stdout: string;
  /** The command could not be started. */
  error?: string;
}

/**
 * Runs a shell command line (`sh -c`) in its own process group: stdout read up to `cap` bytes, stderr to `stderr`. At `timeoutMs` it gets
 * SIGTERM and 5 s later SIGKILL. Past the cap the rest is dropped (`truncate`), or the command is killed the same way (`kill`).
 */
export function runLimited(command: string, cwd: string, o: { timeoutMs: number; cap: number; overflow: 'truncate' | 'kill'; stderr: 'ignore' | 'inherit' | number; env?: Record<string, string> }): Promise<Limited> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let overflow = false;
    let done = false;
    const timers: NodeJS.Timeout[] = [];
    const child = spawn('sh', ['-c', command], { cwd, env: { ...process.env, ...o.env }, detached: true, stdio: ['ignore', 'pipe', o.stderr] });
    const signal = (sig: NodeJS.Signals): void => {
      try {
        process.kill(-child.pid!, sig);
      } catch {
        child.kill(sig);
      }
    };
    const stop = (): void => {
      signal('SIGTERM');
      timers.push(setTimeout(() => signal('SIGKILL'), KILL_AFTER_MS));
    };
    const finish = (r: Omit<Limited, 'timedOut' | 'overflow' | 'stdout'>): void => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      resolve({ ...r, timedOut, overflow, stdout: Buffer.concat(chunks).subarray(0, o.cap).toString('utf8') });
    };
    timers.push(
      setTimeout(() => {
        timedOut = true;
        stop();
      }, o.timeoutMs),
    );
    child.stdout!.on('data', (chunk: Buffer) => {
      if (size >= o.cap) {
        if (!overflow) {
          overflow = true;
          if (o.overflow === 'kill') stop();
        }
        return;
      }
      const room = o.cap - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        size = o.cap;
        overflow = true;
        if (o.overflow === 'kill') stop();
      } else {
        chunks.push(chunk);
        size += chunk.length;
      }
    });
    child.on('error', (e) => finish({ code: null, signal: null, error: e.message }));
    child.on('close', (code, sig) => finish({ code, signal: sig }));
  });
}

/** Text from a command as a prompt shows it: control characters other than newline and tab removed, `<!-- werk:` removed. */
export function cleanOutput(text: string): string {
  let t = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  while (/<!--\s*werk:/i.test(t)) t = t.replace(MARKER_START, '');
  return t;
}

/** Thrown when a `context` command fails: the attempt fails with this message. */
export class ContextFailure extends Error {}

/** Runs the `context` commands on the host in `cwd`, each with the routine's timeout; each output as a `context` data block headed by its command line. A non-zero exit or a timeout throws a `ContextFailure`. */
export async function runContext(commands: string[], cwd: string, timeoutMs: number): Promise<string[]> {
  const out: string[] = [];
  for (const command of commands) {
    const r = await runLimited(command, cwd, { timeoutMs, cap: CONTEXT_MAX, overflow: 'truncate', stderr: 'ignore' });
    if (r.error !== undefined) throw new ContextFailure(`context command \`${command}\` could not start: ${r.error}`);
    if (r.timedOut) throw new ContextFailure(`context command \`${command}\` timed out after ${timeoutMs / 1000}s`);
    if (r.code !== 0) throw new ContextFailure(`context command \`${command}\` exited ${r.code ?? `by ${r.signal ?? 'a signal'}`}`);
    out.push(data('context', `$ ${cleanOutput(command)}\n${cleanOutput(r.stdout)}${r.overflow ? '\n… (truncated)' : ''}`));
  }
  return out;
}

/** What a command routine printed: one proposal per non-blank line. Throws an Error naming the line that is no valid proposal; nothing at all is a noop. */
export function parseProposalLines(stdout: string): RoutineProposal[] {
  const out: RoutineProposal[] = [];
  const lines = stdout.split('\n');
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch (e) {
      throw new Error(`stdout line ${i + 1} is not valid JSON: ${(e as Error).message}`);
    }
    const p = RoutineProposal.safeParse(json);
    if (!p.success) throw new Error(`stdout line ${i + 1} is no proposal: ${issuesOf(p.error).join('; ')}`);
    out.push(p.data);
  }
  return out;
}

/** The outcome of a command routine's command: its proposals, or why the attempt failed. */
export type CommandOutcome = { ok: true; proposals: RoutineProposal[] } | { ok: false; error: string };

/** Runs a command routine's command in `cwd`; stderr appended to `log` (or inherited without one). */
export async function runRoutineCommand(r: Pick<Routine, 'name' | 'command' | 'timeout' | 'timeoutMs'>, cwd: string, log: string | undefined): Promise<CommandOutcome> {
  const fd = log === undefined ? undefined : openAppendNoFollow(log);
  let res: Limited;
  try {
    res = await runLimited(r.command!, cwd, { timeoutMs: r.timeoutMs, cap: COMMAND_MAX, overflow: 'kill', stderr: fd ?? 'inherit', env: { WERK_ROUTINE: r.name } });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (res.error !== undefined) return { ok: false, error: `could not start: ${res.error}` };
  if (res.timedOut) return { ok: false, error: `timed out after ${r.timeout}` };
  if (res.overflow) return { ok: false, error: 'stdout is longer than 1 MiB' };
  if (res.code !== 0) return { ok: false, error: `exit ${res.code ?? `by ${res.signal ?? 'a signal'}`}` };
  try {
    return { ok: true, proposals: parseProposalLines(res.stdout) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** A result file's text: blank (or whitespace only) is a failed attempt, anything else is parsed. */
export function readRoutineResult(text: string): { blank: true } | { blank: false; parsed: ReturnType<typeof parseRoutineResult> } {
  return text.trim() === '' ? { blank: true } : { blank: false, parsed: parseRoutineResult(text) };
}
