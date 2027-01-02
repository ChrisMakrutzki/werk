// Fakes backed by a fixture directory, for tests and dry walks:
//   issues/<n>.json   {title, body, author, labels, comments, status, open?, sticky?}
//                     open defaults to true; false is a closed issue, which `ready()` skips;
//                     closed_as (completed | not_planned | duplicate) is why it was closed, only read when open is false
//                     `created` (ISO time) is read by `exportIssue` and `mentions`; a comment may carry `created` too
//                     fileIssue writes issues with status null, `backlog: true`, author werk, the labels it got and `created` now: on the board, but never ready
//   prs/<n>.json      {number, branch, title, body, draft, state}; `merge` adds `merge_body`, the squash commit body it received, when it merges (not when it refuses)
//   changed/<issue>.txt  files the branch changed, one per line
//   changed/<issue>.status  the branch's changes with status, one `A|M|D <path>` per line (none when missing)
//   changed/<issue>.lines  number of lines the branch changed (added + deleted); 0 when missing
//   ranges/<issue>.txt  old-side line ranges the build changed since the reviewed head, one `path:start-end` per line (none when missing); `head` is always `fixture-head`
//   ranges-rebased/<issue>.txt  what `ranges/` reads as once the branch was rebased (its head holds `-rebased-`): the base's own changes show up in the diff; falls back to ranges/ when missing
//   added-ranges/<issue>.txt  new-side line ranges of the lines the branch added since the base, same `path:start-end` format as ranges/ (none when missing)
//   diff-ranges/<issue>.txt  new-side line ranges of the branch's diff against the base, one `path:start-end` per line; `diffRanges` throws when missing, so no split of findings happens
//   carried/<issue>.txt  branches whose commits the job's branch carries, one per line (the gate sends the job back)
//   behind/<issue>  marker: the branch is behind the base; a clean rebase removes it; a merge writes it for every other open branch
//   base  the base tip (default fixture-base); a merge advances it, a land sets it to fixture-land-<issue>
//   heads/<issue>  the branch's HEAD (default fixture-head-<issue>); a rebase changes it to fixture-head-<issue>-rebased-<tip>
//   rebase-conflict/<issue>  marker: the automatic rebase fails
//   ready-fails  marker: `ready()` throws, as a board that does not answer
//   range-diff-changed/<issue>  marker: the patch differs after the rebase
//   base-checkouts/<issue>/  the base checkout of the reproduction check, made with the overlaid files created in it (content is irrelevant) and deleted on removal
//   reverts.json  commits on the base whose subject starts with Revert: [{sha, message}]; none when missing
//   issues and prs may carry `created` (ISO time): `mentions(since)` returns those created at or after `since`; one without is never returned
//   pr-heads/<issue>  marker: the PR branch's head on the remote, as if someone else pushed; `merge` refuses when its trimmed content is not the expected head; a push of the branch removes it
//   merges.log  one `<pr> <expectedHead>` line per `merge` call, refused or not
//   lands/<issue>.msg  the full message of the last `land` call for the issue (`x` when none), refused or not
//   lands.log  one `<head> <base> <first line of the message>` line per `land` call, refused or not
//   land-wait  marker: `land` refuses with LandWaitError, its trimmed content the reason (a dirty main checkout); changes nothing
//   diverged  marker: `land` refuses with BaseDivergedError for main (the local base has commits not on origin); changes nothing
//   push-reject  marker: `land` refuses as a rejected lease would (the remote base moved), whatever the base is
//   landed/<issue>  written by a successful `land`: `<head> <base> <commit>`; `landed(gated)` returns the commit when the file of the issue in `gated.head` holds the same head and base
//   remove-fails  marker: `FixtureWorktrees.remove` throws (not on a dry run), as a worktree that cannot be removed after a land
//   worktrees/<branch>/  created worktrees
//   pushes.log
//   fetches.log  one line per fetchBase call: the default branch
//   checkout-skip  marker: updateCheckout skips with its trimmed content as the reason and changes nothing
//   checkout  written by updateCheckout with the base tip when it is not skipped; the update reports `moved` when the file was missing or held another tip

import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BaseDivergedError, BaseMovedError, LandWaitError, MergeRefusedError, type ExportedIssue, type Exporter, type Git, type IssueState, type PrState, type Proposals, type RemoveOptions, type Source, type Worktrees } from './ports.js';
import { summarizeChecks } from './git.js';
import type { Issue, Status } from './types.js';

interface IssueFile extends Omit<Issue, 'number' | 'open' | 'closedAs' | 'comments'> {
  comments: { author: string; body: string; created?: string }[];
  open?: boolean;
  closed_as?: Issue['closedAs'];
  sticky?: string;
  created?: string;
  backlog?: true;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}
function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

export class FixtureSource implements Source, Exporter {
  constructor(private dir: string) {}

  watchDir(): string {
    return join(this.dir, 'issues');
  }

  private path(n: number) {
    return join(this.dir, 'issues', `${n}.json`);
  }
  private read(n: number): IssueFile {
    if (!existsSync(this.path(n))) throw new Error(`fixture has no issue #${n}`);
    return readJson<IssueFile>(this.path(n));
  }
  private update(n: number, fn: (i: IssueFile) => void): void {
    const i = this.read(n);
    fn(i);
    writeJson(this.path(n), i);
  }

  async ready(): Promise<Issue[]> {
    if (existsSync(join(this.dir, 'ready-fails'))) throw new Error('fixture: the board does not answer');
    const dir = join(this.dir, 'issues');
    if (!existsSync(dir)) return [];
    const ns = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => Number(f.slice(0, -5)))
      .sort((a, b) => a - b);
    const all = await Promise.all(ns.map((n) => this.get(n)));
    return all.filter((i) => i.open && i.status === 'ready');
  }
  async open(): Promise<{ number: number; title: string; status: Status | null }[]> {
    const dir = join(this.dir, 'issues');
    if (!existsSync(dir)) return [];
    const ns = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => Number(f.slice(0, -5)))
      .sort((a, b) => a - b);
    const all = await Promise.all(ns.map((n) => this.get(n)));
    return all.filter((i) => i.open).map((i) => ({ number: i.number, title: i.title, status: i.status }));
  }
  async get(n: number): Promise<Issue> {
    const { sticky: _, backlog: _b, open, closed_as, ...i } = this.read(n);
    return { ...i, open: open ?? true, number: n, ...(open === false && closed_as ? { closedAs: closed_as } : {}) };
  }
  /** The issue as `werk issue import` reads it: URL `fixture://issue/<n>`, `created` and `sticky` from the file. */
  async exportIssue(n: number): Promise<ExportedIssue> {
    const i = this.read(n);
    return {
      number: n,
      title: i.title,
      body: i.body,
      author: i.author,
      labels: i.labels,
      url: `fixture://issue/${n}`,
      ...(i.created === undefined ? {} : { created: i.created }),
      comments: i.comments.map((c) => ({ ...c })),
      ...(i.sticky === undefined ? {} : { sticky: i.sticky }),
    };
  }
  async setStatus(n: number, status: Status): Promise<void> {
    this.update(n, (i) => (i.status = status));
  }
  async comment(n: number, body: string): Promise<void> {
    this.update(n, (i) => i.comments.push({ author: 'werk', body }));
  }
  async states(numbers: number[]): Promise<Map<number, IssueState>> {
    const out = new Map<number, IssueState>();
    for (const n of numbers) {
      if (!existsSync(this.path(n))) continue;
      const { open, closed_as } = this.read(n);
      out.set(n, { open: open ?? true, ...(open === false && closed_as ? { closedAs: closed_as } : {}) });
    }
    return out;
  }
  async fileIssue(title: string, body: string, labels: string[] = []): Promise<number> {
    let highest = 0;
    for (const sub of ['issues', 'prs']) {
      const dir = join(this.dir, sub);
      if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith('.json')) highest = Math.max(highest, Number(f.slice(0, -5)) || 0);
    }
    const n = highest + 1;
    mkdirSync(join(this.dir, 'issues'), { recursive: true });
    writeJson(this.path(n), { title, body, author: 'werk', labels, comments: [], status: null, backlog: true, created: new Date().toISOString() });
    return n;
  }
  async upsertSticky(n: number, body: string): Promise<void> {
    this.update(n, (i) => (i.sticky = body));
  }
  async mentions(since: string): Promise<{ number: number; created: string; body: string }[]> {
    const found: { number: number; created: string; body: string }[] = [];
    for (const sub of ['issues', 'prs']) {
      const dir = join(this.dir, sub);
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
        const x = readJson<{ created?: string; body?: string }>(join(dir, f));
        if (x.created !== undefined && Date.parse(x.created) >= Date.parse(since)) found.push({ number: Number(f.slice(0, -5)), created: x.created, body: x.body ?? '' });
      }
    }
    return found.sort((a, b) => a.number - b.number);
  }
}

export class FixtureWorktrees implements Worktrees {
  constructor(private dir: string) {}

  private path(branch: string) {
    return join(this.dir, 'worktrees', branch.replaceAll('/', '-'));
  }
  async create(branch: string) {
    const p = this.path(branch);
    mkdirSync(p, { recursive: true });
    return { path: p };
  }
  async remove(path: string, _branch: string | undefined, opts: RemoveOptions): Promise<string> {
    if (!opts.dryRun && existsSync(join(this.dir, 'remove-fails'))) throw new Error(`cannot remove ${path}`);
    if (!opts.dryRun) rmSync(path, { recursive: true, force: true });
    return `remove ${path}`;
  }
}

interface PrFile {
  number: number;
  branch: string;
  title: string;
  body: string;
  draft: boolean;
  state: PrState['state'];
  conflicting?: boolean;
  checks?: 'passing' | 'pending' | 'failing' | { name: string; bucket: string }[];
  comments?: string[];
  created?: string;
  merge_body?: string;
}

export class FixtureGit implements Git {
  constructor(private dir: string) {}

  async defaultBranch(): Promise<string> {
    return 'main';
  }
  async fetchBase(): Promise<void> {
    appendFileSync(join(this.dir, 'fetches.log'), `${await this.defaultBranch()}\n`);
  }
  async updateCheckout(): Promise<{ reason?: string; branch: string; moved: boolean }> {
    const branch = await this.defaultBranch();
    const skip = join(this.dir, 'checkout-skip');
    if (existsSync(skip)) return { branch, reason: readFileSync(skip, 'utf8').trim(), moved: false };
    const file = join(this.dir, 'checkout');
    const tip = `${this.tip()}\n`;
    const moved = !existsSync(file) || readFileSync(file, 'utf8') !== tip;
    writeFileSync(file, tip);
    return { branch, moved };
  }
  async land(gated: { head: string; base: string }, message: string): Promise<{ commit: string }> {
    appendFileSync(join(this.dir, 'lands.log'), `${gated.head} ${gated.base} ${message.split('\n', 1)[0]}\n`);
    const issue = /^fixture-head-(\d+)/.exec(gated.head)?.[1] ?? 'x';
    mkdirSync(join(this.dir, 'lands'), { recursive: true });
    writeFileSync(join(this.dir, 'lands', `${issue}.msg`), message);
    const wait = join(this.dir, 'land-wait');
    if (existsSync(wait)) throw new LandWaitError(readFileSync(wait, 'utf8').trim());
    if (existsSync(join(this.dir, 'diverged'))) throw new BaseDivergedError(await this.defaultBranch());
    if (existsSync(join(this.dir, 'push-reject'))) throw new BaseMovedError('the remote base moved on');
    if (this.tip() !== gated.base) throw new BaseMovedError(`the base is ${this.tip()}, the gate passed on ${gated.base}`);
    const landed = /^fixture-head-(\d+)/.exec(gated.head)?.[1];
    const commit = `fixture-land-${landed ?? 'x'}`;
    writeFileSync(join(this.dir, 'base'), `${commit}\n`);
    mkdirSync(join(this.dir, 'landed'), { recursive: true });
    writeFileSync(join(this.dir, 'landed', `${landed ?? 'x'}`), `${gated.head} ${gated.base} ${commit}\n`);
    // The base moves: every other open branch is now behind it.
    const wt = join(this.dir, 'worktrees');
    if (existsSync(wt)) {
      mkdirSync(join(this.dir, 'behind'), { recursive: true });
      for (const d of readdirSync(wt)) {
        const m = /#(\d+)$/.exec(d);
        if (m && m[1] !== landed) writeFileSync(join(this.dir, 'behind', m[1]!), '');
      }
    }
    return { commit };
  }
  async landed(gated: { head: string; base: string }): Promise<string | undefined> {
    const issue = /^fixture-head-(\d+)/.exec(gated.head)?.[1];
    const p = issue ? join(this.dir, 'landed', issue) : '';
    if (!p || !existsSync(p)) return undefined;
    const [head, base, commit] = readFileSync(p, 'utf8').trim().split(' ');
    return head === gated.head && base === gated.base ? commit : undefined;
  }
  async changedFiles(worktree: string): Promise<string[]> {
    // The worktree dir name ends in "-#<issue>" with the default template; the fixture keys by issue.
    const m = /#(\d+)$/.exec(worktree);
    const p = m ? join(this.dir, 'changed', `${m[1]}.txt`) : '';
    return p && existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : [];
  }
  async changedStatus(worktree: string): Promise<{ status: 'A' | 'M' | 'D'; file: string }[]> {
    const m = /#(\d+)$/.exec(worktree);
    const p = m ? join(this.dir, 'changed', `${m[1]}.status`) : '';
    if (!p || !existsSync(p)) return [];
    return readFileSync(p, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => {
        const r = /^([AMD])\s+(.+)$/.exec(l.trim())!;
        return { status: r[1] as 'A' | 'M' | 'D', file: r[2]! };
      });
  }
  async baseCheckout(worktree: string, _base: string, overlay: { write: string[]; remove: string[] }, parent?: string): Promise<string> {
    const m = /#(\d+)$/.exec(worktree);
    if (parent !== undefined && !existsSync(parent)) throw new Error(`ENOENT: no such directory ${parent}`);
    // A routine's checkout is made from the project root, not a job's worktree: each one gets a folder of its own.
    const path = join(parent ?? join(this.dir, 'base-checkouts'), m?.[1] ?? `routine-${randomUUID()}`);
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { recursive: true });
    // The fixture's base has every test file the branch changed or deleted; the overlay writes or removes them.
    for (const f of [...overlay.write, ...overlay.remove]) {
      mkdirSync(dirname(join(path, f)), { recursive: true });
      writeFileSync(join(path, f), '');
    }
    for (const f of overlay.remove) rmSync(join(path, f), { force: true });
    return path;
  }
  async removeBaseCheckout(_worktree: string, path: string): Promise<void> {
    rmSync(path, { recursive: true, force: true });
  }
  async head(_worktree: string): Promise<string> {
    return 'fixture-head';
  }
  async changedRanges(worktree: string, _from: string): Promise<{ file: string; start: number; end: number }[]> {
    const m = /#(\d+)$/.exec(worktree);
    const rebased = m && this.headOf(m[1]!).includes('-rebased-') && existsSync(join(this.dir, 'ranges-rebased', `${m[1]}.txt`));
    return this.readRanges(worktree, rebased ? 'ranges-rebased' : 'ranges');
  }
  async addedRanges(worktree: string, _from: string): Promise<{ file: string; start: number; end: number }[]> {
    return this.readRanges(worktree, 'added-ranges');
  }
  private readRanges(worktree: string, dir: string): { file: string; start: number; end: number }[] {
    const m = /#(\d+)$/.exec(worktree);
    const p = m ? join(this.dir, dir, `${m[1]}.txt`) : '';
    if (!p || !existsSync(p)) return [];
    return readFileSync(p, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const r = /^(.*):(\d+)-(\d+)$/.exec(l.trim())!;
        return { file: r[1]!, start: Number(r[2]), end: Number(r[3]) };
      });
  }
  async diffRanges(worktree: string): Promise<{ file: string; start: number; end: number }[]> {
    const m = /#(\d+)$/.exec(worktree);
    const p = m ? join(this.dir, 'diff-ranges', `${m[1]}.txt`) : '';
    if (!p || !existsSync(p)) throw new Error(`fixture has no diff-ranges for ${worktree}`);
    return readFileSync(p, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const r = /^(.*):(\d+)-(\d+)$/.exec(l.trim())!;
        return { file: r[1]!, start: Number(r[2]), end: Number(r[3]) };
      });
  }
  async changedLines(worktree: string): Promise<number> {
    const m = /#(\d+)$/.exec(worktree);
    const p = m ? join(this.dir, 'changed', `${m[1]}.lines`) : '';
    return p && existsSync(p) ? Number(readFileSync(p, 'utf8').trim()) || 0 : 0;
  }
  async carriedBranches(worktree: string, branches: string[]): Promise<string[]> {
    const m = /#(\d+)$/.exec(worktree);
    const p = m ? join(this.dir, 'carried', `${m[1]}.txt`) : '';
    const listed = p && existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : [];
    return branches.filter((b) => listed.includes(b));
  }
  async userName(): Promise<string | undefined> {
    const p = join(this.dir, 'user-name');
    return existsSync(p) ? readFileSync(p, 'utf8').trim() || undefined : undefined;
  }
  async containsBase(worktree: string): Promise<boolean> {
    const m = /#(\d+)$/.exec(worktree);
    return !(m && existsSync(join(this.dir, 'behind', m[1]!)));
  }
  private tip(): string {
    const p = join(this.dir, 'base');
    return existsSync(p) ? readFileSync(p, 'utf8').trim() : 'fixture-base';
  }
  private headOf(issue: string): string {
    const p = join(this.dir, 'heads', issue);
    return existsSync(p) ? readFileSync(p, 'utf8').trim() : `fixture-head-${issue}`;
  }
  async revs(worktree: string): Promise<{ head: string; base: string }> {
    const m = /#(\d+)$/.exec(worktree);
    const issue = m?.[1] ?? '0';
    // A branch that is behind contains an older base commit than the tip.
    return { head: this.headOf(issue), base: existsSync(join(this.dir, 'behind', issue)) ? 'fixture-base-old' : this.tip() };
  }
  async baseTip(): Promise<string> {
    await this.fetchBase();
    return this.tip();
  }
  async rebaseOntoBase(worktree: string): Promise<{ from: string } | null> {
    const m = /#(\d+)$/.exec(worktree);
    if (m && existsSync(join(this.dir, 'rebase-conflict', m[1]!))) return null;
    const from = m ? this.headOf(m[1]!) : 'fixture-pre-rebase';
    if (m) {
      rmSync(join(this.dir, 'behind', m[1]!), { force: true });
      mkdirSync(join(this.dir, 'heads'), { recursive: true });
      writeFileSync(join(this.dir, 'heads', m[1]!), `fixture-head-${m[1]}-rebased-${this.tip()}\n`);
    }
    return { from };
  }
  async patchUnchanged(worktree: string): Promise<boolean> {
    const m = /#(\d+)$/.exec(worktree);
    return !(m && existsSync(join(this.dir, 'range-diff-changed', m[1]!)));
  }
  async log(): Promise<string> {
    return '';
  }
  async reverts(): Promise<{ sha: string; message: string }[]> {
    await this.fetchBase();
    const p = join(this.dir, 'reverts.json');
    return existsSync(p) ? readJson<{ sha: string; message: string }[]>(p) : [];
  }
  async diffBase(): Promise<string> {
    return 'main';
  }
}

export class FixtureProposals implements Proposals {
  constructor(
    private dir: string,
    private opts: { cancelledChecks?: 'ignore' | 'fail' } = {},
  ) {}

  private prPath(n: number) {
    return join(this.dir, 'prs', `${n}.json`);
  }
  async push(_worktree: string, branch: string): Promise<void> {
    appendFileSync(join(this.dir, 'pushes.log'), `${branch}\n`);
    // Werk's push replaces whatever head the remote's branch had.
    const issue = /#(\d+)$/.exec(branch)?.[1];
    if (issue) rmSync(join(this.dir, 'pr-heads', issue), { force: true });
  }
  async createDraftPr(_worktree: string, branch: string, title: string, body: string) {
    const dir = join(this.dir, 'prs');
    mkdirSync(dir, { recursive: true });
    const number = 1000 + readdirSync(dir).length;
    writeJson(this.prPath(number), { number, branch, title, body, draft: true, state: 'open' } satisfies PrFile);
    return { number, url: `fixture://pr/${number}` };
  }
  async updatePr(pr: number, title: string, body: string): Promise<void> {
    writeJson(this.prPath(pr), { ...readJson<PrFile>(this.prPath(pr)), title, body });
  }
  async markReady(pr: number): Promise<void> {
    const p = readJson<PrFile>(this.prPath(pr));
    p.draft = false;
    writeJson(this.prPath(pr), p);
  }
  async commentPr(pr: number, body: string): Promise<void> {
    const p = readJson<PrFile>(this.prPath(pr));
    p.comments = [...(p.comments ?? []), body];
    writeJson(this.prPath(pr), p);
  }
  async checks(pr: number) {
    const checks = readJson<PrFile>(this.prPath(pr)).checks ?? 'passing';
    if (typeof checks !== 'string') return summarizeChecks(checks, this.opts.cancelledChecks);
    const state = checks;
    return { state, detail: state === 'failing' ? 'checks failed: ci' : state === 'pending' ? 'checks still pending: ci' : state };
  }
  async merge(pr: number, expectedHead: string, body: string): Promise<void> {
    appendFileSync(join(this.dir, 'merges.log'), `${pr} ${expectedHead}\n`);
    const merged = /#(\d+)$/.exec(readJson<PrFile>(this.prPath(pr)).branch)?.[1];
    const marker = merged ? join(this.dir, 'pr-heads', merged) : '';
    if (marker && existsSync(marker)) {
      const head = readFileSync(marker, 'utf8').trim();
      if (head !== expectedHead) throw new MergeRefusedError(head, expectedHead);
    }
    writeJson(this.prPath(pr), { ...readJson<PrFile>(this.prPath(pr)), state: 'merged', merge_body: body });
    // The base moves: every other open branch is now behind it.
    writeFileSync(join(this.dir, 'base'), `fixture-base-after-${pr}\n`);
    const wt = join(this.dir, 'worktrees');
    if (existsSync(wt)) {
      mkdirSync(join(this.dir, 'behind'), { recursive: true });
      for (const d of readdirSync(wt)) {
        const m = /#(\d+)$/.exec(d);
        if (m && m[1] !== merged) writeFileSync(join(this.dir, 'behind', m[1]!), '');
      }
    }
  }
  async prState(pr: number): Promise<PrState> {
    const p = readJson<PrFile>(this.prPath(pr));
    return { state: p.state, conflicting: p.conflicting ?? false };
  }
}
