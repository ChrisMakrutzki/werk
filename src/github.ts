// GitHub Project board as the source, through gh.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import { GH_RETRY_DELAYS_MS, runRetried } from './exec.js';
import { gitEnv } from './git.js';
import { type ExportedIssue, type Exporter, type IssueState, ROUTINE_LABEL, type Source, STICKY_MARKER } from './ports.js';
import { type Issue, type Status, STATUSES } from './types.js';

export type GitHubSourceConfig = Extract<Config['source'], { kind: 'github-project' }>;

export interface BoardIds {
  owner: string;
  number: number;
  projectId: string;
  fieldId: string;
  /** werk status → option id */
  options: Record<Status, string>;
  /** The option of `source.backlog`; resolved only when follow-up issues are filed (`review.should = "file"`). */
  backlog?: string;
}

interface FieldList {
  fields: { id: string; name: string; type: string; options?: { id: string; name: string }[] }[];
}

/** `repeatable: false` for a call that creates something: it is not retried on an error that leaves it unclear whether GitHub got it. */
const gh = (args: string[], opts: { cwd?: string; input?: string; repeatable?: boolean } = {}) => {
  const { repeatable = true, ...rest } = opts;
  return runRetried('gh', args, { ...rest, env: gitEnv(), retry: { delaysMs: GH_RETRY_DELAYS_MS, repeatable } });
};
const ghJson = async <T>(args: string[], opts: { cwd?: string } = {}) => JSON.parse(await gh(args, opts)) as T;

async function graphql<T>(query: string, vars: Record<string, string | number | null>): Promise<T> {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) {
    if (v === null) continue;
    args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`);
  }
  const r = JSON.parse(await gh(args)) as { data: T; errors?: { message: string }[] };
  if (r.errors?.length) throw new Error(`GitHub GraphQL: ${r.errors.map((e) => e.message).join('; ')}`);
  return r.data;
}

/** Resolves project, field and option ids; returns problems by name instead of throwing. With `needBacklog`, `source.backlog` must be an option too. With `readOnly`, options are not required: `options` holds the ones found. */
export async function resolveBoard(cfg: GitHubSourceConfig, needBacklog = false, readOnly = false): Promise<{ ids?: BoardIds; problems: string[] }> {
  const problems: string[] = [];
  let projectId: string;
  try {
    projectId = (await ghJson<{ id: string }>(['project', 'view', String(cfg.number), '--owner', cfg.owner, '--format', 'json'])).id;
  } catch (e) {
    return { problems: [`project ${cfg.owner}/${cfg.number} not found or not readable: ${(e as Error).message}`] };
  }
  const { fields } = await ghJson<FieldList>(['project', 'field-list', String(cfg.number), '--owner', cfg.owner, '--format', 'json', '-L', '100']);
  const field = fields.find((f) => f.name === cfg.status_field);
  if (!field) return { problems: [`no field named "${cfg.status_field}" (fields: ${fields.map((f) => f.name).join(', ')})`] };
  if (!field.options) return { problems: [`field "${cfg.status_field}" is not a single-select field`] };
  const options = {} as Record<Status, string>;
  for (const s of STATUSES) {
    const name = cfg.status[s];
    const opt = field.options.find((o) => o.name === name);
    if (opt) options[s] = opt.id;
    else if (!readOnly) problems.push(`status ${s} maps to "${name}", which is not an option of "${cfg.status_field}" (options: ${field.options.map((o) => o.name).join(', ')})`);
  }
  let backlog: string | undefined;
  if (needBacklog && !readOnly) {
    const opt = cfg.backlog === undefined ? undefined : field.options.find((o) => o.name === cfg.backlog);
    if (opt) backlog = opt.id;
    else problems.push(`backlog maps to "${cfg.backlog ?? ''}", which is not an option of "${cfg.status_field}" (options: ${field.options.map((o) => o.name).join(', ')})`);
  }
  for (const input of readOnly ? [] : (['ready', 'approved'] as const)) {
    const shared = STATUSES.filter((s) => s !== input && cfg.status[s] === cfg.status[input]);
    if (shared.length) problems.push(`status ${input} needs its own option; "${cfg.status[input]}" is also used by ${shared.join(', ')}`);
  }
  return problems.length ? { problems } : { ids: { owner: cfg.owner, number: cfg.number, projectId, fieldId: field.id, options, ...(backlog ? { backlog } : {}) }, problems };
}

/** A board option's name as werk's status names read: lowercase, each run of non-alphanumerics one `_` (`"Ready to merge"` → `ready_to_merge`). */
export function normaliseOption(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
}

/** The werk status whose name an option's name normalises to, or null. */
export function statusOfOption(name: string): Status | null {
  const n = normaliseOption(name);
  return STATUSES.find((s) => s === n) ?? null;
}

/** The source config of a project given by flags, for reading only: each werk status maps to the option named like it; a status without one maps to "", which no option is named. */
export async function boardConfigByName(owner: string, number: number, statusField: string): Promise<GitHubSourceConfig> {
  let fields: FieldList['fields'];
  try {
    ({ fields } = await ghJson<FieldList>(['project', 'field-list', String(number), '--owner', owner, '--format', 'json', '-L', '100']));
  } catch (e) {
    throw new Error(`project ${owner}/${number} not found or not readable: ${(e as Error).message}`);
  }
  const field = fields.find((f) => f.name === statusField);
  if (!field) throw new Error(`no field named "${statusField}" (fields: ${fields.map((f) => f.name).join(', ')})`);
  if (!field.options) throw new Error(`field "${statusField}" is not a single-select field`);
  const status = Object.fromEntries(STATUSES.map((s) => [s, field.options!.find((o) => statusOfOption(o.name) === s)?.name ?? ''])) as GitHubSourceConfig['status'];
  return { kind: 'github-project', owner, number, status_field: statusField, status };
}

export function boardCachePath(root: string): string {
  return join(root, '.werk', 'state', 'github.json');
}

export function writeBoardCache(root: string, ids: BoardIds): void {
  mkdirSync(join(root, '.werk', 'state'), { recursive: true });
  writeFileSync(boardCachePath(root), JSON.stringify(ids, null, 2) + '\n');
}

const ISSUE_QUERY = `query($owner:String!,$name:String!,$n:Int!,$field:String!){repository(owner:$owner,name:$name){issue(number:$n){
  title body url state stateReason author{login} labels(first:50){nodes{name}}
  comments(last:100){nodes{author{login} body}}
  projectItems(first:20){nodes{id project{id} fieldValueByName(name:$field){... on ProjectV2ItemFieldSingleSelectValue{name}}}}
}}}`;

const ITEMS_QUERY = `query($id:ID!,$field:String!,$after:String){node(id:$id){... on ProjectV2{items(first:100,after:$after){
  pageInfo{hasNextPage endCursor}
  nodes{id fieldValueByName(name:$field){... on ProjectV2ItemFieldSingleSelectValue{name}} content{... on Issue{number title state repository{nameWithOwner}}}}
}}}}`;

interface IssueNode {
  title: string;
  body: string;
  url: string;
  state: string;
  stateReason: string | null;
  author: { login: string } | null;
  labels: { nodes: { name: string }[] };
  comments: { nodes: { author: { login: string } | null; body: string }[] };
  projectItems: { nodes: { id: string; project: { id: string }; fieldValueByName: { name: string } | null }[] };
}

interface ItemsPage {
  node: {
    items: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: { id: string; fieldValueByName: { name: string } | null; content: { number?: number; title?: string; state?: string; repository?: { nameWithOwner: string } } | null }[];
    };
  };
}

const EXPORT_QUERY = `query($owner:String!,$name:String!,$n:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$n){
  title body url createdAt author{login} labels(first:100){nodes{name}}
  comments(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{author{login} body createdAt}}
}}}`;

interface ExportNode {
  title: string;
  body: string;
  url: string;
  createdAt: string;
  author: { login: string } | null;
  labels: { nodes: { name: string }[] };
  comments: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { author: { login: string } | null; body: string; createdAt: string }[] };
}

export class GitHubSource implements Source, Exporter {
  private repo?: { owner: string; name: string };
  private ids?: BoardIds;
  private itemIds = new Map<number, string>();

  /** With `readOnly`, the board's ids come from GitHub each time, options need not exist, and no cache is read or written: for commands that only read the board. */
  constructor(
    private root: string,
    private cfg: GitHubSourceConfig,
    private readOnly = false,
  ) {}

  private async repoName() {
    if (!this.repo) {
      const { nameWithOwner } = await ghJson<{ nameWithOwner: string }>(['repo', 'view', '--json', 'nameWithOwner'], { cwd: this.root });
      const [owner, name] = nameWithOwner.split('/') as [string, string];
      this.repo = { owner, name };
    }
    return this.repo;
  }

  /** The board's ids; with `needBacklog`, a cache without the backlog option is resolved again. */
  private async board(needBacklog = false): Promise<BoardIds> {
    if (this.ids && (!needBacklog || this.ids.backlog)) return this.ids;
    if (this.readOnly) {
      const { ids, problems } = await resolveBoard(this.cfg, false, true);
      if (!ids) throw new Error(problems.join('\n'));
      return (this.ids = ids);
    }
    const p = boardCachePath(this.root);
    if (existsSync(p)) {
      const cached = JSON.parse(readFileSync(p, 'utf8')) as BoardIds;
      if (cached.owner === this.cfg.owner && cached.number === this.cfg.number && (!needBacklog || cached.backlog)) return (this.ids = cached);
    }
    const { ids, problems } = await resolveBoard(this.cfg, needBacklog);
    if (!ids) throw new Error(problems.join('\n'));
    writeBoardCache(this.root, ids);
    return (this.ids = ids);
  }

  /** Board option name → werk status. ready and approved have their own options, so they win. */
  private toStatus(option: string | undefined): Status | null {
    if (option === undefined) return null;
    const matches = STATUSES.filter((s) => this.cfg.status[s] === option);
    return matches.find((s) => s === 'ready' || s === 'approved') ?? matches[0] ?? null;
  }

  /** Open issues of this repo on the board, in board order, with their werk status. */
  private async items(): Promise<{ number: number; title: string; status: Status | null }[]> {
    const { projectId } = await this.board();
    const { owner, name } = await this.repoName();
    const repo = `${owner}/${name}`;
    const found: { number: number; title: string; status: Status | null }[] = [];
    let after: string | null = null;
    for (;;) {
      const page: ItemsPage = await graphql<ItemsPage>(ITEMS_QUERY, { id: projectId, field: this.cfg.status_field, after });
      for (const item of page.node.items.nodes) {
        const c = item.content;
        if (c?.number === undefined || c.state !== 'OPEN' || c.repository?.nameWithOwner !== repo) continue;
        this.itemIds.set(c.number, item.id);
        found.push({ number: c.number, title: c.title ?? '', status: this.toStatus(item.fieldValueByName?.name) });
      }
      if (!page.node.items.pageInfo.hasNextPage) break;
      after = page.node.items.pageInfo.endCursor;
    }
    return found;
  }

  async ready(): Promise<Issue[]> {
    const ready = (await this.items()).filter((i) => i.status === 'ready');
    return Promise.all(ready.map((i) => this.get(i.number)));
  }

  async open(): Promise<{ number: number; title: string; status: Status | null }[]> {
    return (await this.items()).sort((a, b) => a.number - b.number);
  }

  async get(n: number): Promise<Issue> {
    const { projectId } = await this.board();
    const { owner, name } = await this.repoName();
    const data = await graphql<{ repository: { issue: IssueNode | null } }>(ISSUE_QUERY, { owner, name, n, field: this.cfg.status_field });
    const i = data.repository.issue;
    if (!i) throw new Error(`issue #${n} not found in ${owner}/${name}`);
    const item = i.projectItems.nodes.find((x) => x.project.id === projectId);
    if (item) this.itemIds.set(n, item.id);
    const closedAs = i.state === 'OPEN' ? undefined : ({ COMPLETED: 'completed', NOT_PLANNED: 'not_planned', DUPLICATE: 'duplicate' } as const)[i.stateReason as 'COMPLETED'];
    return {
      number: n,
      title: i.title,
      body: i.body,
      author: i.author?.login ?? 'ghost',
      labels: i.labels.nodes.map((l) => l.name),
      comments: i.comments.nodes.filter((c) => !c.body.startsWith(STICKY_MARKER)).map((c) => ({ author: c.author?.login ?? 'ghost', body: c.body })),
      status: this.toStatus(item?.fieldValueByName?.name),
      open: i.state === 'OPEN',
      ...(closedAs ? { closedAs } : {}),
    };
  }

  /** The issue in full for `werk issue import`: URL, creation times, every comment (paged) and the sticky apart. */
  async exportIssue(n: number): Promise<ExportedIssue> {
    const { owner, name } = await this.repoName();
    let head: ExportNode | undefined;
    const nodes: ExportNode['comments']['nodes'] = [];
    let after: string | null = null;
    for (;;) {
      const data: { repository: { issue: ExportNode | null } } = await graphql(EXPORT_QUERY, { owner, name, n, after });
      const i = data.repository.issue;
      if (!i) throw new Error(`issue #${n} not found in ${owner}/${name}`);
      head ??= i;
      nodes.push(...i.comments.nodes);
      if (!i.comments.pageInfo.hasNextPage) break;
      after = i.comments.pageInfo.endCursor;
    }
    const sticky = nodes.find((c) => c.body.startsWith(STICKY_MARKER));
    return {
      number: n,
      title: head.title,
      body: head.body,
      author: head.author?.login ?? 'ghost',
      labels: head.labels.nodes.map((l) => l.name),
      url: head.url,
      created: head.createdAt,
      comments: nodes.filter((c) => !c.body.startsWith(STICKY_MARKER)).map((c) => ({ author: c.author?.login ?? 'ghost', body: c.body, created: c.createdAt })),
      ...(sticky ? { sticky: sticky.body } : {}),
    };
  }

  private async itemId(n: number): Promise<string> {
    if (!this.itemIds.has(n)) await this.get(n);
    const id = this.itemIds.get(n);
    if (id) return id;
    const { owner, name } = await this.repoName();
    const added = await ghJson<{ id: string }>([
      'project', 'item-add', String(this.cfg.number), '--owner', this.cfg.owner,
      '--url', `https://github.com/${owner}/${name}/issues/${n}`, '--format', 'json',
    ]);
    this.itemIds.set(n, added.id);
    return added.id;
  }

  async setStatus(n: number, status: Status): Promise<void> {
    const ids = await this.board();
    await gh([
      'project', 'item-edit', '--id', await this.itemId(n), '--project-id', ids.projectId,
      '--field-id', ids.fieldId, '--single-select-option-id', ids.options[status],
    ]);
  }

  /** Whether `gh label create routine` ran in this process: the label is made before the first filing that carries it. */
  private routineLabel = false;

  async fileIssue(title: string, body: string, labels: string[] = []): Promise<number> {
    const ids = await this.board(true);
    const { owner, name } = await this.repoName();
    if (labels.includes(ROUTINE_LABEL) && !this.routineLabel) {
      try {
        await gh(['label', 'create', ROUTINE_LABEL, '--repo', `${owner}/${name}`, '--description', 'Proposed by a werk routine', '--color', 'ededed']);
      } catch (e) {
        if (!/already exists/i.test((e as Error).message)) throw e;
      }
      this.routineLabel = true;
    }
    const url = (await gh(['issue', 'create', '--repo', `${owner}/${name}`, '--title', title, '--body-file', '-', ...labels.flatMap((l) => ['--label', l])], { input: body, repeatable: false })).trim();
    const n = Number(/\/issues\/(\d+)\s*$/.exec(url)?.[1]);
    if (!n) throw new Error(`gh issue create printed no issue URL: ${url}`);
    const added = await ghJson<{ id: string }>(['project', 'item-add', String(this.cfg.number), '--owner', this.cfg.owner, '--url', url, '--format', 'json']);
    this.itemIds.set(n, added.id);
    await gh(['project', 'item-edit', '--id', added.id, '--project-id', ids.projectId, '--field-id', ids.fieldId, '--single-select-option-id', ids.backlog!]);
    return n;
  }

  /** One query per 100 issues, an aliased `issue(number:)` each; an issue GitHub cannot resolve is absent. */
  async states(numbers: number[]): Promise<Map<number, IssueState>> {
    const out = new Map<number, IssueState>();
    const { owner, name } = await this.repoName();
    const ask = async (chunk: number[]): Promise<void> => {
      const fields = chunk.map((n) => `n${n}: issue(number: ${n}) { state stateReason }`).join(' ');
      const data = await graphql<{ repository: Record<string, { state: string; stateReason: string | null } | null> }>(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){ ${fields} }}`, { owner, name });
      for (const n of chunk) {
        const i = data.repository[`n${n}`];
        if (!i) continue;
        const closedAs = i.state === 'OPEN' ? undefined : ({ COMPLETED: 'completed', NOT_PLANNED: 'not_planned', DUPLICATE: 'duplicate' } as const)[i.stateReason as 'COMPLETED'];
        out.set(n, { open: i.state === 'OPEN', ...(closedAs ? { closedAs } : {}) });
      }
    };
    // Numbers go into the query text: only positive integers do.
    const unique = [...new Set(numbers.filter((n) => Number.isSafeInteger(n) && n > 0))];
    for (let i = 0; i < unique.length; i += 100) {
      const chunk = unique.slice(i, i + 100);
      try {
        await ask(chunk);
      } catch (e) {
        // One number that no longer exists fails the whole query: ask again one by one.
        if (!/could not resolve to an issue/i.test((e as Error).message)) throw e;
        for (const n of chunk) {
          try {
            await ask([n]);
          } catch (e2) {
            if (!/could not resolve to an issue/i.test((e2 as Error).message)) throw e2;
          }
        }
      }
    }
    return out;
  }

  async comment(n: number, body: string): Promise<void> {
    const { owner, name } = await this.repoName();
    await gh(['issue', 'comment', String(n), '--repo', `${owner}/${name}`, '--body-file', '-'], { input: body, repeatable: false });
  }

  async mentions(since: string): Promise<{ number: number; created: string; body: string }[]> {
    const { owner, name } = await this.repoName();
    const date = since.slice(0, 10);
    const found = new Map<number, { number: number; created: string; body: string }>();
    for (const kind of ['issue', 'pr']) {
      const items = JSON.parse(
        await gh([kind, 'list', '--repo', `${owner}/${name}`, '--state', 'all', '--search', `created:>=${date}`, '--json', 'number,body,createdAt', '--limit', '1000']),
      ) as { number: number; body: string; createdAt: string }[];
      for (const i of items) if (Date.parse(i.createdAt) >= Date.parse(since)) found.set(i.number, { number: i.number, created: i.createdAt, body: i.body ?? '' });
    }
    return [...found.values()].sort((a, b) => a.number - b.number);
  }

  async upsertSticky(n: number, body: string): Promise<void> {
    const { owner, name } = await this.repoName();
    const ids = (await gh(['api', '--paginate', `repos/${owner}/${name}/issues/${n}/comments`, '--jq', `.[] | select(.body | startswith(${JSON.stringify(STICKY_MARKER)})) | .id`]))
      .split('\n')
      .filter(Boolean);
    const text = body.startsWith(STICKY_MARKER) ? body : `${STICKY_MARKER}\n${body}`;
    const input = JSON.stringify({ body: text });
    if (ids[0]) await gh(['api', '-X', 'PATCH', `repos/${owner}/${name}/issues/comments/${ids[0]}`, '--input', '-'], { input });
    else await gh(['api', '-X', 'POST', `repos/${owner}/${name}/issues/${n}/comments`, '--input', '-'], { input, repeatable: false });
  }
}
