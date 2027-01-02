// `werk issue import --from github`: moves the open issues of a board into the files source. It only reads the board
// (`Source.open()` and `Exporter.exportIssue()`); it never calls setStatus, comment, upsertSticky or fileIssue.

import { join, relative } from 'node:path';
import { FilesSource, finishedJob, ISSUES_DIR, oneLineTitle, slugOf } from './files.js';
import type { ExportedIssue, Exporter, Source } from './ports.js';
import { STICKY_MARKER } from './ports.js';
import type { StateStore } from './state.js';
import { STATUSES, type Status } from './types.js';

type Any = Status | 'backlog';

export interface ImportOptions {
  root: string;
  /** The board, read only. */
  source: Source & Exporter;
  store: StateStore;
  /** Keep only items whose mapped status is one of these; none: every open item. */
  statuses?: Any[];
  /** True when the board is the configured `[source]`: its jobs are keyed by the board's issue numbers, so a running job blocks its issue. */
  jobsKeyed: boolean;
  dryRun: boolean;
  /** The time used for a comment without one, when the issue has no creation time either. */
  now?: () => Date;
}

export interface Imported {
  from: number;
  url: string;
  number: number;
  file: string;
  status: Any;
  renumbered: boolean;
}

export interface ImportResult {
  dry_run: boolean;
  imported: Imported[];
  skipped: { from: number; reason: string }[];
  /** A `ready` issue whose final number has a finished job in state: werk would treat it as that job again. */
  warnings: { from: number; number: number; message: string }[];
}

/** The `--status` values: werk's statuses and `backlog`. Throws a message listing them for any other. */
export function importStatuses(raw: string[]): Any[] {
  const valid: Any[] = ['backlog', ...STATUSES];
  return raw.map((r) => {
    if (!valid.includes(r as Any)) throw new Error(`unknown status "${r}"; use one of ${valid.join(', ')}`);
    return r as Any;
  });
}

/** Why a label cannot be stored in a flow list (the reader splits on `,` and unquotes), or null. */
export function labelProblem(label: string): string | null {
  return label.trim() === '' || /[,[\]"'\r\n]/.test(label) ? `label "${label}" cannot be stored (it must be non-blank and free of , [ ] quotes and newlines)` : null;
}

/** The issue file: frontmatter, `# title`, the body verbatim. */
export function issueText(i: ExportedIssue, status: Any): string {
  const title = oneLineTitle(i.title);
  const closed = status === 'done' ? 'completed' : status === 'rejected' ? 'not_planned' : '';
  return `---\nstatus: ${status}\nlabels: [${i.labels.join(', ')}]\ncreated: ${i.created ?? ''}\nauthor: ${i.author}\nclosed_as:${closed ? ` ${closed}` : ''}\nimported_from: ${i.url}\n---\n# ${title}\n\n${i.body}`;
}

/** The log file as `FilesSource.upsertSticky` and `comment` write it, or undefined when there is neither a sticky nor a comment. */
export function logText(i: ExportedIssue, importedAt: string): string | undefined {
  if (i.sticky === undefined && !i.comments.length) return undefined;
  let text = '';
  if (i.sticky !== undefined) {
    const clean = i.sticky.startsWith(STICKY_MARKER) ? i.sticky.slice(STICKY_MARKER.length) : i.sticky;
    text += `${STICKY_MARKER}\n${clean.trim()}\n${STICKY_MARKER}\n`;
  }
  for (const c of i.comments) {
    const t = c.created ?? i.created ?? importedAt;
    text += `\n<!-- werk:comment ${t} ${c.author} -->\n## ${t} · ${c.author}\n\n${c.body}\n`;
  }
  return text;
}

/** The next free number: one above the highest of every number given. */
export function nextFree(taken: Iterable<number>): number {
  let top = 0;
  for (const n of taken) top = Math.max(top, n);
  return top + 1;
}

/**
 * Imports the board's open issues. Reads everything first (a read failing throws with nothing written), then under the
 * allocation lock numbers and writes each issue; with `dryRun` it does the same without the lock and without writing.
 * A failure while writing leaves the files written so far: a rerun skips them by `imported_from`.
 */
export async function importIssues(opts: ImportOptions): Promise<ImportResult> {
  const { root, source, store, dryRun } = opts;
  const now = opts.now ?? (() => new Date());
  const files = new FilesSource(root);
  const open = (await source.open()).map((i) => ({ number: i.number, status: (i.status ?? 'backlog') as Any }));
  const kept = open.filter((i) => !opts.statuses || opts.statuses.includes(i.status)).sort((a, b) => a.number - b.number);

  const jobs = store.all();
  const skipped: ImportResult['skipped'] = [];
  const skip = (from: number, reason: string) => skipped.push({ from, reason });
  const read: { status: Any; issue: ExportedIssue }[] = [];
  for (const item of kept) {
    const job = opts.jobsKeyed ? jobs.find((j) => j.issue === item.number) : undefined;
    if (job && job.stage !== 'done' && job.stage !== 'rejected') {
      skip(item.number, `job in ${job.stage}; finish it or run werk drop ${item.number} first`);
      continue;
    }
    const issue = await source.exportIssue(item.number);
    const bad = issue.labels.map(labelProblem).find((p) => p !== null);
    if (bad) skip(item.number, bad);
    else read.push({ status: item.status, issue });
  }

  const importedAt = now().toISOString();
  const imported: Imported[] = [];
  const warnings: ImportResult['warnings'] = [];
  const allocate = (): void => {
    const already = files.importedFrom();
    const local = files.numbers();
    const fresh = read.filter((r) => {
      const n = already.get(r.issue.url);
      if (n !== undefined) skip(r.issue.number, `already imported as W-${n}`);
      return n === undefined;
    });
    const given = new Map<number, number>();
    const taken = new Set(local);
    for (const r of fresh) {
      if (!taken.has(r.issue.number)) {
        given.set(r.issue.number, r.issue.number);
        taken.add(r.issue.number);
      }
    }
    const others = [...kept.map((i) => i.number), ...jobs.map((j) => j.issue)];
    for (const r of fresh) {
      if (given.has(r.issue.number)) continue;
      const n = nextFree([...taken, ...local, ...others]);
      given.set(r.issue.number, n);
      taken.add(n);
    }
    for (const r of fresh) {
      const number = given.get(r.issue.number)!;
      const text = issueText(r.issue, r.status);
      const title = oneLineTitle(r.issue.title);
      const path = dryRun ? join(root, ISSUES_DIR, `${number}-${slugOf(title)}.md`) : files.writeImported(number, title, text, logText(r.issue, importedAt));
      const finished = jobs.find((j) => j.issue === number && (j.stage === 'done' || j.stage === 'rejected'));
      if (r.status === 'ready' && finished) {
        warnings.push({ from: r.issue.number, number, message: `ready, but .werk/state/ has finished job W-${number} (${finishedJob(finished)}); werk treats it as that job again — if it is a new issue, rename it (and its log) to an unused number` });
      }
      imported.push({ from: r.issue.number, url: r.issue.url, number, file: relative(root, path), status: r.status, renumbered: number !== r.issue.number });
    }
  };
  if (dryRun) allocate();
  else await files.locked(allocate);

  skipped.sort((a, b) => a.from - b.from);
  imported.sort((a, b) => a.from - b.from);
  warnings.sort((a, b) => a.from - b.from);
  return { dry_run: dryRun, imported, skipped, warnings };
}

/** The lines `werk issue import` prints, ascending by the board's number, then the summary. A warning follows its issue's line. */
export function describeImport(r: ImportResult): string {
  const rows: { from: number; line: string }[] = [
    ...r.imported.map((i) => ({
      from: i.from,
      line: `#${i.from} → W-${i.number} ${r.dry_run ? 'would write ' : ''}${i.file} (${i.status})${i.renumbered ? ` (W-${i.from} is taken)` : ''}`,
    })),
    ...r.skipped.map((s) => ({ from: s.from, line: `#${s.from} skipped: ${s.reason}` })),
    ...r.warnings.map((w) => ({ from: w.from, line: `#${w.from} → W-${w.number}: warning: ${w.message}` })),
  ].sort((a, b) => a.from - b.from);
  return [...rows.map((x) => x.line), `${r.dry_run ? 'would import' : 'imported'} ${r.imported.length}, skipped ${r.skipped.length}`].join('\n');
}
