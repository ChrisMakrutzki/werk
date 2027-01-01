// `werk issue`: new, list, show, move, close and edit for the files source. They write only what a person could write by hand,
// work on FilesSource directly (no engine ctx, no GitHub, no job lock) and leave .werk/state/ alone.
// `import` is the exception: it reads a GitHub board (or the fixture) and works with any source.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, resolve } from 'node:path';
import type { Config } from './config.js';
import { UsageError } from './engine.js';
import { FixtureSource } from './fixture.js';
import { CLOSED_AS, FilesSource, parseIssueFile } from './files.js';
import { gitEnv } from './git.js';
import { boardConfigByName, GitHubSource } from './github.js';
import { describeImport, importIssues, importStatuses } from './import.js';
import type { Exporter, Source } from './ports.js';
import { StateStore } from './state.js';
import { issueRef, parseIssueRef, STATUSES, type Status } from './types.js';

type Closed = (typeof CLOSED_AS)[number];
type Any = Status | 'backlog';

const SUBCOMMANDS = ['new', 'list', 'show', 'move', 'close', 'edit', 'import'];

/** The statuses a person sets by hand; the others are werk's. */
const MOVABLE: readonly Any[] = ['backlog', 'ready', 'approved', 'done', 'rejected'];

/** `werk issue close --as <value>`: the status each value closes with. */
const CLOSE_STATUS: Record<Closed, 'done' | 'rejected'> = { completed: 'done', not_planned: 'rejected', duplicate: 'rejected' };

/** What `move done` and `move rejected` write as `closed_as`. */
const MOVE_CLOSED: Record<'done' | 'rejected', Closed> = { done: 'completed', rejected: 'not_planned' };

export interface IssueValues {
  ready?: boolean;
  label?: string[];
  status?: string[];
  as?: string;
  'no-edit'?: boolean;
  from?: string;
  owner?: string;
  project?: string;
  'status-field'?: string;
  'dry-run'?: boolean;
}

const ref = (n: number) => issueRef({ kind: 'files' }, n);
const out = (json: boolean, data: unknown, human: string): void => console.log(json ? JSON.stringify(data, null, 2) : human);

function idArg(raw: string | undefined, sub: string): number {
  const n = raw === undefined ? null : parseIssueRef(raw);
  if (n === null) throw new UsageError(`werk issue ${sub} needs an issue ID (12 or W-12)`);
  return n;
}

function statusArg(raw: string): Any {
  const s = raw.replace(/-/g, '_');
  if (s === 'backlog' || (STATUSES as readonly string[]).includes(s)) return s as Any;
  throw new UsageError(`unknown status "${raw}"; use one of backlog, ${STATUSES.join(', ')}`);
}

function author(root: string): string {
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
  try {
    const name = clean(execFileSync('git', ['-C', root, 'config', 'user.name'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv() }));
    if (name) return name;
  } catch {}
  try {
    return clean(userInfo().username) || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Opens `$VISUAL`, else `$EDITOR`, else `vi` on the file and waits; throws when the editor cannot start, exits non-zero or is killed. */
export function openEditor(path: string): void {
  const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
  const r = spawnSync('sh', ['-c', `${editor} "$1"`, 'sh', path], { stdio: 'inherit' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`editor exited with ${r.status ?? `signal ${r.signal}`}`);
}

/** Opens the editor on the issue file, then checks that the file still parses. */
function edit(source: FilesSource, n: number): void {
  const path = source.path(n);
  openEditor(path);
  try {
    parseIssueFile(basename(path), readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${(e as Error).message}; fix it with werk issue edit ${ref(n)}`);
  }
}

/** `werk issue import --from github`: the board to read and whether its jobs are keyed by the board's numbers. */
async function importBoard(root: string, config: Config, values: IssueValues): Promise<{ source: Source & Exporter; jobsKeyed: boolean }> {
  const { owner, project } = values;
  if ((owner === undefined) !== (project === undefined)) throw new UsageError('--owner and --project go together');
  if (owner === undefined || project === undefined) {
    if (values['status-field'] !== undefined) throw new UsageError('--status-field only goes with --owner and --project');
    const s = config.source;
    if (s.kind === 'files') throw new UsageError("the config's source is files; give the GitHub project as --owner <login> --project <n>");
    if (s.kind === 'fixture') return { source: new FixtureSource(resolve(root, s.dir)), jobsKeyed: true };
    return { source: new GitHubSource(root, s, true), jobsKeyed: true };
  }
  if (!/^[1-9]\d*$/.test(project)) throw new UsageError(`--project needs a positive whole number, got "${project}"`);
  const cfg = await boardConfigByName(owner, Number(project), values['status-field'] ?? 'Status');
  return { source: new GitHubSource(root, cfg, true), jobsKeyed: false };
}

/** Runs `werk issue <sub> …`; `positionals` starts with `issue`. Returns the exit code; errors throw. */
export async function runIssue(root: string, config: Config, positionals: string[], values: IssueValues, json: boolean): Promise<number> {
  const sub = positionals[1];
  if (config.source.kind !== 'files' && sub !== 'import') throw new UsageError(`werk issue needs [source] kind = "files" (this project uses "${config.source.kind}"); only werk issue import works with another source`);
  if (sub === undefined || !SUBCOMMANDS.includes(sub)) throw new UsageError(`usage: werk issue <${SUBCOMMANDS.join('|')}> …`);
  const args = positionals.slice(2);
  if (args.length > (sub === 'move' ? 2 : 1)) throw new UsageError(`werk issue ${sub}: too many arguments`);
  if (sub === 'import') {
    if (args.length) throw new UsageError('werk issue import takes no arguments');
    if (values.from !== 'github') throw new UsageError(values.from === undefined ? 'werk issue import needs --from github' : `--from needs "github", got "${values.from}"`);
    let statuses: ReturnType<typeof importStatuses> | undefined;
    try {
      statuses = values.status === undefined ? undefined : importStatuses(values.status);
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
    const board = await importBoard(root, config, values);
    const result = await importIssues({ root, ...board, store: new StateStore(root, (n) => issueRef(config.source, n)), ...(statuses ? { statuses } : {}), dryRun: values['dry-run'] ?? false });
    out(json, result, describeImport(result));
    return 0;
  }

  const source = new FilesSource(root);

  if (sub === 'new') {
    const title = (args[0] ?? '').replace(/\s+/g, ' ').trim();
    if (!title) throw new UsageError('werk issue new needs a title');
    const labels: string[] = [];
    for (const l of values.label ?? []) {
      if (!l.trim() || /[,[\]"'\n\r]/.test(l)) throw new UsageError(`bad label "${l}": it must be non-blank and must not contain , [ ] " ' or a newline`);
      if (!labels.includes(l.trim())) labels.push(l.trim());
    }
    const { number, path } = await source.create(title, { status: values.ready ? 'ready' : 'backlog', labels, author: author(root) });
    out(json, { number, id: ref(number), path }, `${ref(number)} ${path}`);
    if (!values['no-edit']) edit(source, number);
    return 0;
  }

  if (sub === 'list') {
    if ((values.status?.length ?? 0) > 1) throw new UsageError('werk issue list takes --status once');
    const status = values.status === undefined ? undefined : statusArg(values.status[0]!);
    const want = values.label ?? [];
    const rows = source
      .list()
      .filter((i) => (status === undefined ? i.status !== 'done' && i.status !== 'rejected' : i.status === status))
      .filter((i) => want.every((l) => i.labels.includes(l)));
    if (json) console.log(JSON.stringify(rows.map((i) => ({ number: i.number, id: ref(i.number), title: i.title, status: i.status === 'backlog' ? null : i.status, labels: i.labels })), null, 2));
    else if (!rows.length) console.log('no issues');
    else for (const i of rows) console.log(`${ref(i.number)}  ${i.status}  ${i.labels.length ? `[${i.labels.join(', ')}]  ` : ''}${i.title}`);
    return 0;
  }

  const n = idArg(args[0], sub);

  if (sub === 'show') {
    const path = source.path(n);
    const text = readFileSync(path, 'utf8');
    const logPath = source.logPath(n);
    const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : null;
    if (json) console.log(JSON.stringify({ number: n, id: ref(n), path, text, log_path: log === null ? null : logPath, log }, null, 2));
    else process.stdout.write(log === null ? text : `${text}\n── ${n}.log.md ──\n\n${log}`);
    return 0;
  }

  if (sub === 'edit') {
    edit(source, n);
    return 0;
  }

  if (sub === 'move') {
    const to = statusArg(args[1] ?? '');
    if (!MOVABLE.includes(to)) throw new UsageError(`${ref(n)}: ${to} is set by werk, not by hand; use one of ${MOVABLE.join(', ')}`);
    const from = source.frontmatterStatus(n);
    if (from === to) {
      out(json, { number: n, id: ref(n), from, to }, `${ref(n)}: already ${to}`);
      return 0;
    }
    source.setFrontmatterStatus(n, to, to === 'done' || to === 'rejected' ? MOVE_CLOSED[to] : undefined);
    out(json, { number: n, id: ref(n), from, to }, `${ref(n)}: ${from} → ${to}`);
    return 0;
  }

  const as = values.as ?? 'completed';
  if (!Object.hasOwn(CLOSE_STATUS, as)) throw new UsageError(`--as needs one of ${CLOSED_AS.join(', ')}, got "${as}"`);
  const closed = as as Closed;
  const to = CLOSE_STATUS[closed];
  const from = source.setFrontmatterStatus(n, to, closed);
  out(json, { number: n, id: ref(n), from, to, closed_as: closed }, `${ref(n)}: ${from} → ${to} (${closed})`);
  return 0;
}
