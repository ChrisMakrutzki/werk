// `werk log --stats`: first run metrics from the journal. Time per stage, gate runs and review rounds per
// job, merges per day. Pure: entries in, numbers out.

import { type IssueEntry, isIssueEntry, type JournalEntry } from './journal.js';
import { issueRef, STAGE_KIND, type Stage } from './types.js';
import { formatTokens } from './usage.js';

export interface StageStat {
  stage: Stage;
  /** Finished stays: a transition into the stage, then one out of it. */
  stays: number;
  total_ms: number;
  mean_ms: number;
  max_ms: number;
}

export interface JobStat {
  issue: number;
  title: string;
  /** Where the job is at the journal's end. */
  stage: Stage | null;
  /** Finished time per stage, summed over its stays. */
  stage_ms: Partial<Record<Stage, number>>;
  builds: number;
  gate_runs: number;
  gate_failures: number;
  /** Review rounds finished: each `review` transition. */
  review_rounds: number;
  /** From the claim to done, for jobs that got there. */
  lead_ms: number | null;
  /** Tokens of the agent runs whose reports carried usage. */
  tokens: number;
}

/** Tokens of agent runs, grouped by stage or by model. */
export interface TokenStat {
  key: string;
  /** Reports with usage. */
  runs: number;
  tokens: number;
  output: number;
  /** Summed over the runs that reported a cost; null when none did. */
  cost_usd: number | null;
}

export interface Stats {
  stages: StageStat[];
  jobs: JobStat[];
  /** Jobs that reached done per local day, by how: merged by a person or by werk. */
  merges: { day: string; by_person: number; by_werk: number }[];
  /** Tokens per stage, in the stages' order, and per model (or command), most first. */
  tokens: { stages: TokenStat[]; models: TokenStat[] };
  /** Review findings per reviewer and severity, by what became of them. */
  findings: FindingStat[];
  /** Themes coming back: findings per file and per reviewer, in distinct jobs, and gates or checks that failed repeatedly. */
  recurring: Recurring;
  /** Merged jobs by rounds and gate runs, and which needed a later fix; absent when no lookup was made. */
  outcomes?: Outcomes | { error: string };
  /** The routines (`werk log --stats` without a subject): current state, not filtered by `--since`; absent when none is listed. */
  routines?: RoutineStat[];
}

/** One routine in the stats: its last attempt, how it went and its open issues. */
export interface RoutineStat {
  name: string;
  last_attempt: string | null;
  outcome: 'filed' | 'noop' | 'failed' | 'running' | null;
  /** Issues the last attempt filed. */
  filed: number;
  /** The error of an abandoned last attempt. */
  error?: string;
  /** Why the routine is off. */
  off?: string;
  /** Its open issues; null when the source lookup failed. */
  open: number[] | null;
}

export interface RecurringFile {
  file: string;
  /** Distinct jobs with a finding on the file. */
  jobs: number;
  issues: number[];
  findings: { issue: number; reviewer: string; severity: 'must' | 'should'; summary: string }[];
}

export interface RecurringLane {
  reviewer: string;
  jobs: number;
  issues: number[];
}

export interface Recurring {
  files: RecurringFile[];
  lanes: RecurringLane[];
  /** Jobs whose gate (`name` gate) or a check reviewer failed more than once. */
  failures: { issue: number; kind: 'gate' | 'check'; name: string; failures: number }[];
}

export interface OutcomeRow {
  count: number;
  merged: number;
  fixed_later: number;
}

export interface Outcomes {
  by_review_rounds: OutcomeRow[];
  by_gate_runs: OutcomeRow[];
  /** Merged jobs that needed a later fix, with why. */
  fixed: { issue: number; pr: number | null; by: { kind: 'revert'; sha: string } | { kind: 'follow-up'; number: number } }[];
}

/** What looking for later fixes found: commits on the base and issues or PRs created since the first merge. */
export type LaterFixes = { reverts: { sha: string; message: string }[]; mentions: { number: number; created: string; body: string }[] } | { error: string };

export interface FindingStat {
  reviewer: string;
  severity: 'must' | 'should';
  findings: number;
  addressed: number;
  not_addressed: number;
  /** Not judged: findings that went only to the PR, or whose lines could not be compared. */
  unknown: number;
  /** Findings of a blocking reviewer outside the branch's diff, posted on the PR without blocking; also counted in `findings` and `unknown`. */
  outside_diff: number;
}

function day(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function outcomes(entries: IssueEntry[], jobs: JobStat[], fixes: LaterFixes): Outcomes | { error: string } {
  if ('error' in fixes) return fixes;
  const done = new Map<number, string>();
  const prs = new Map<number, number>();
  for (const e of entries) {
    if (e.kind === 'dropped') done.delete(e.issue);
    else if (e.kind === 'transition' && e.to === 'done') done.set(e.issue, e.at);
    else if (e.kind === 'effect' && e.pr) prs.set(e.issue, e.pr.number);
  }
  const byRounds = new Map<number, OutcomeRow>();
  const byGates = new Map<number, OutcomeRow>();
  const fixed: Outcomes['fixed'] = [];
  const count = (m: Map<number, OutcomeRow>, n: number, later: boolean) => {
    const r = m.get(n) ?? { count: n, merged: 0, fixed_later: 0 };
    r.merged++;
    if (later) r.fixed_later++;
    m.set(n, r);
  };
  for (const j of jobs) {
    const at = done.get(j.issue);
    if (at === undefined) continue;
    const pr = prs.get(j.issue) ?? null;
    let by: Outcomes['fixed'][number]['by'] | undefined;
    if (pr !== null) {
      const re = new RegExp(`#${pr}(?!\\d)`);
      const c = fixes.reverts.find((r) => r.message.startsWith('Revert') && re.test(r.message));
      if (c) by = { kind: 'revert', sha: c.sha };
    }
    if (!by) {
      const refs = [`(?:#|W-)${j.issue}(?!\\d)`, ...(pr === null ? [] : [`#${pr}(?!\\d)`])].join('|');
      const re = new RegExp(`\\b(?:follow[- ]up to|fixes) (?:${refs})`, 'i');
      const m = fixes.mentions.find((x) => x.number !== pr && Date.parse(x.created) > Date.parse(at) && re.test(x.body));
      if (m) by = { kind: 'follow-up', number: m.number };
    }
    if (by) fixed.push({ issue: j.issue, pr, by });
    count(byRounds, j.review_rounds, !!by);
    count(byGates, j.gate_runs, !!by);
  }
  const rows = (m: Map<number, OutcomeRow>) => [...m.values()].sort((a, b) => a.count - b.count);
  return { by_review_rounds: rows(byRounds), by_gate_runs: rows(byGates), fixed };
}

function recurring(entries: IssueEntry[]): Recurring {
  const files = new Map<string, RecurringFile>();
  const lanes = new Map<string, Set<number>>();
  const failed = new Map<string, { issue: number; kind: 'gate' | 'check'; name: string; failures: number }>();
  const fail = (issue: number, kind: 'gate' | 'check', name: string) => {
    const key = `${issue}|${kind}|${name}`;
    const r = failed.get(key) ?? { issue, kind, name, failures: 0 };
    r.failures++;
    failed.set(key, r);
  };
  for (const e of entries) {
    if (e.kind === 'finding') {
      if (e.file) {
        const f = files.get(e.file) ?? { file: e.file, jobs: 0, issues: [], findings: [] };
        f.findings.push({ issue: e.issue, reviewer: e.reviewer, severity: e.severity, summary: e.summary });
        files.set(e.file, f);
      }
      const l = lanes.get(e.reviewer) ?? new Set<number>();
      l.add(e.issue);
      lanes.set(e.reviewer, l);
    } else if (e.kind === 'gate' && !e.pass) fail(e.issue, 'gate', 'gate');
    else if (e.kind === 'check' && !e.pass) fail(e.issue, 'check', e.reviewer);
  }
  const asc = (a: number, b: number) => a - b;
  return {
    files: [...files.values()]
      .map((f) => {
        const issues = [...new Set(f.findings.map((x) => x.issue))].sort(asc);
        return { ...f, jobs: issues.length, issues };
      })
      .sort((a, b) => b.jobs - a.jobs || a.file.localeCompare(b.file)),
    lanes: [...lanes]
      .map(([reviewer, set]) => ({ reviewer, jobs: set.size, issues: [...set].sort(asc) }))
      .sort((a, b) => b.jobs - a.jobs || a.reviewer.localeCompare(b.reviewer)),
    failures: [...failed.values()].filter((r) => r.failures >= 2).sort((a, b) => b.failures - a.failures || a.issue - b.issue || a.name.localeCompare(b.name)),
  };
}

export function stats(all: JournalEntry[], fixes?: LaterFixes): Stats {
  const entries = all.filter(isIssueEntry);
  const jobs = new Map<number, JobStat & { entered: string | null; claimed: string | null }>();
  const job = (issue: number) => {
    let j = jobs.get(issue);
    if (!j) {
      j = { issue, title: '', stage: null, stage_ms: {}, builds: 0, gate_runs: 0, gate_failures: 0, review_rounds: 0, lead_ms: null, tokens: 0, entered: null, claimed: null };
      jobs.set(issue, j);
    }
    return j;
  };
  const stays = new Map<Stage, number[]>();
  const merges = new Map<string, { by_person: number; by_werk: number }>();
  const byStage = new Map<string, TokenStat>();
  const byModel = new Map<string, TokenStat>();
  const byFinding = new Map<string, FindingStat>();
  /** What each running agent was started with, for reports whose usage names no model. */
  const startedWith = new Map<string, string>();
  const add = (into: Map<string, TokenStat>, key: string, u: { tokens: number; output?: number; cost_usd?: number }) => {
    const t = into.get(key) ?? { key, runs: 0, tokens: 0, output: 0, cost_usd: null };
    t.runs++;
    t.tokens += u.tokens;
    t.output += u.output ?? 0;
    if (u.cost_usd !== undefined) t.cost_usd = (t.cost_usd ?? 0) + u.cost_usd;
    into.set(key, t);
  };

  for (const e of entries) {
    if (e.kind === 'waiting') continue;
    const j = job(e.issue);
    switch (e.kind) {
      case 'claimed':
        j.title = e.title;
        j.claimed = e.at;
        break;
      case 'started':
        startedWith.set(`${e.issue}|${e.stage}|${e.reviewer ?? ''}`, e.model ?? e.command ?? 'unknown');
        break;
      case 'report':
        if (e.usage) {
          j.tokens += e.usage.tokens;
          add(byStage, e.stage, e.usage);
          add(byModel, e.usage.model ?? startedWith.get(`${e.issue}|${e.stage}|${e.reviewer ?? ''}`) ?? 'unknown', e.usage);
        }
        break;
      case 'gate':
        j.gate_runs++;
        if (!e.pass) j.gate_failures++;
        break;
      case 'finding': {
        const key = `${e.reviewer}|${e.severity}`;
        const f = byFinding.get(key) ?? { reviewer: e.reviewer, severity: e.severity, findings: 0, addressed: 0, not_addressed: 0, unknown: 0, outside_diff: 0 };
        f.findings++;
        if (e.outside_diff) f.outside_diff++;
        if (e.addressed === true) f.addressed++;
        else if (e.addressed === false) f.not_addressed++;
        else f.unknown++;
        byFinding.set(key, f);
        break;
      }
      case 'dropped':
        j.stage = null;
        j.entered = null;
        break;
      case 'transition': {
        // A stay ends here when the journal saw it start; the first transition of a job (or of one older than
        // the journal) starts a stay without ending one.
        if (j.entered && j.stage === e.from) {
          const ms = Date.parse(e.at) - Date.parse(j.entered);
          j.stage_ms[e.from] = (j.stage_ms[e.from] ?? 0) + ms;
          if (!stays.has(e.from)) stays.set(e.from, []);
          stays.get(e.from)!.push(ms);
        }
        if (e.to === 'build') j.builds++;
        if (e.event === 'review') j.review_rounds++;
        if (e.to === 'done') {
          const m = merges.get(day(e.at)) ?? { by_person: 0, by_werk: 0 };
          if (e.event === 'auto-merge') m.by_werk++;
          else m.by_person++;
          merges.set(day(e.at), m);
          if (j.claimed) j.lead_ms = Date.parse(e.at) - Date.parse(j.claimed);
        }
        j.stage = e.to;
        j.entered = STAGE_KIND[e.to] === 'end' ? null : e.at;
        break;
      }
    }
  }

  const order = Object.keys(STAGE_KIND) as Stage[];
  const jobStats = [...jobs.values()].sort((a, b) => a.issue - b.issue).map(({ entered: _e, claimed: _c, ...j }) => j);
  return {
    stages: order
      .filter((s) => stays.has(s))
      .map((stage) => {
        const ms = stays.get(stage)!;
        const total = ms.reduce((a, b) => a + b, 0);
        return { stage, stays: ms.length, total_ms: total, mean_ms: Math.round(total / ms.length), max_ms: Math.max(...ms) };
      }),
    jobs: jobStats,
    merges: [...merges].sort(([a], [b]) => a.localeCompare(b)).map(([d, m]) => ({ day: d, ...m })),
    tokens: {
      stages: order.filter((st) => byStage.has(st)).map((st) => byStage.get(st)!),
      models: [...byModel.values()].sort((a, b) => b.tokens - a.tokens),
    },
    findings: [...byFinding.values()].sort((a, b) => a.reviewer.localeCompare(b.reviewer) || (a.severity === b.severity ? 0 : a.severity === 'must' ? -1 : 1)),
    recurring: recurring(entries),
    ...(fixes ? { outcomes: outcomes(entries, jobStats, fixes) } : {}),
  };
}

export function duration(ms: number | null): string {
  if (ms === null) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${String(m % 60).padStart(2, '0')}m` : `${Math.floor(h / 24)}d${String(h % 24).padStart(2, '0')}h`;
}

function table(head: string[], rows: string[][], right: number[]): string[] {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => [...(r[i] ?? '')].length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (right.includes(i) ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)))
      .join('  ')
      .trimEnd();
  return [line(head), ...rows.map(line)];
}

/** Time since `at`: `45m`, `5h`, `3d`. */
function age(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60e3));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** The routines as one line: `deps 3d ago, filed 1 (2 open); flaky-tests 9d ago, noop; lint never`. Pure; the dashboard shows the same text. */
export function routinesLine(rows: RoutineStat[], now: number): string {
  return rows
    .map((r) => {
      const open = r.open === null ? ' (open unknown)' : r.open.length ? ` (${r.open.length} open)` : '';
      if (r.last_attempt === null || r.outcome === null) return `${r.name} never${open}${r.off ? ', off' : ''}`;
      const outcome = r.outcome === 'filed' ? `filed ${r.filed}` : r.outcome;
      return `${r.name} ${age(now - Date.parse(r.last_attempt))} ago, ${outcome}${open}${r.off ? ', off' : ''}`;
    })
    .join('; ');
}

export function describeStats(s: Stats, source: { kind: string } = { kind: 'github-project' }, now = Date.now()): string {
  const out: string[] = [];
  out.push('Time per stage (finished stays)');
  out.push(...(s.stages.length ? table(['stage', 'stays', 'mean', 'max', 'total'], s.stages.map((x) => [x.stage, String(x.stays), duration(x.mean_ms), duration(x.max_ms), duration(x.total_ms)]), [1, 2, 3, 4]).map((l) => `  ${l}`) : ['  none yet']));
  out.push('', 'Jobs');
  out.push(
    ...(s.jobs.length
      ? table(
          ['issue', 'now', 'builds', 'gate runs', 'gate failed', 'review rounds', 'claim to done', 'tokens', 'title'],
          s.jobs.map((j) => [issueRef(source, j.issue), j.stage ?? '', String(j.builds), String(j.gate_runs), String(j.gate_failures), String(j.review_rounds), duration(j.lead_ms), j.tokens ? formatTokens(j.tokens) : '', j.title]),
          [2, 3, 4, 5, 6, 7],
        ).map((l) => `  ${l}`)
      : ['  none yet']),
  );
  const tokenTable = (keyHead: string, ts: TokenStat[]) => {
    const cost = ts.some((t) => t.cost_usd !== null);
    const head = [keyHead, 'runs', 'tokens', 'per run', 'output', ...(cost ? ['cost'] : [])];
    const rows = ts.map((t) => [
      t.key,
      String(t.runs),
      formatTokens(t.tokens),
      formatTokens(Math.round(t.tokens / t.runs)),
      formatTokens(t.output),
      ...(cost ? [t.cost_usd === null ? '' : `$${t.cost_usd.toFixed(2)}`] : []),
    ]);
    return table(head, rows, cost ? [1, 2, 3, 4, 5] : [1, 2, 3, 4]).map((l) => `  ${l}`);
  };
  out.push('', 'Tokens per stage (agent runs that reported usage)');
  out.push(...(s.tokens.stages.length ? tokenTable('stage', s.tokens.stages) : ['  none yet']));
  if (s.tokens.models.length) {
    out.push('', 'Tokens per model');
    out.push(...tokenTable('model', s.tokens.models));
  }
  out.push('', "Review findings (addressed: the next build changed the finding's lines)");
  out.push(
    ...(s.findings.length
      ? table(
          ['reviewer', 'severity', 'findings', 'addressed', 'not addressed', 'unknown', 'outside diff', 'share'],
          s.findings.map((f) => {
            const judged = f.addressed + f.not_addressed;
            return [f.reviewer, f.severity, String(f.findings), String(f.addressed), String(f.not_addressed), String(f.unknown), String(f.outside_diff), judged ? `${Math.round((100 * f.addressed) / judged)}%` : ''];
          }),
          [2, 3, 4, 5, 6, 7],
        ).map((l) => `  ${l}`)
      : ['  none yet']),
  );
  const refs = (issues: number[]) => issues.map((i) => issueRef(source, i)).join(', ');
  out.push('', 'Recurring findings per file (jobs with a must or should finding, 2 or more)');
  const files = s.recurring.files.filter((f) => f.jobs >= 2);
  if (!files.length) out.push('  none yet');
  else {
    const lines = table(['file', 'jobs', 'issues'], files.map((f) => [f.file, String(f.jobs), refs(f.issues)]), [1]);
    out.push(`  ${lines[0]}`);
    files.forEach((f, i) => {
      out.push(`  ${lines[i + 1]}`);
      for (const x of f.findings) out.push(`    ${issueRef(source, x.issue)} ${x.reviewer} [${x.severity}]: ${x.summary}`);
    });
  }
  out.push('', 'Recurring findings per reviewer (2 jobs or more)');
  const lanes = s.recurring.lanes.filter((l) => l.jobs >= 2);
  out.push(...(lanes.length ? table(['reviewer', 'jobs', 'issues'], lanes.map((l) => [l.reviewer, String(l.jobs), refs(l.issues)]), [1]).map((l) => `  ${l}`) : ['  none yet']));
  out.push('', 'Repeated failures (gate or check failed more than once for a job)');
  out.push(...(s.recurring.failures.length ? table(['issue', 'name', 'failures'], s.recurring.failures.map((r) => [issueRef(source, r.issue), r.name, String(r.failures)]), [0, 2]).map((l) => `  ${l}`) : ['  none yet']));
  if (s.outcomes) {
    const o = s.outcomes;
    const rule = 'fixed later: reverted, or a later issue or PR says Fixes/Follow-up to';
    const section = (title: string, countHead: string, rows: OutcomeRow[] | undefined) => {
      out.push('', `Merged jobs by ${title} (${rule})`);
      if (!rows) out.push(`  could not look for later fixes: ${(o as { error: string }).error}`);
      else if (!rows.length) out.push('  none yet');
      else
        out.push(
          ...table(
            [countHead, 'merged', 'fixed later', 'clean', 'clean share'],
            rows.map((r) => [String(r.count), String(r.merged), String(r.fixed_later), String(r.merged - r.fixed_later), `${Math.round((100 * (r.merged - r.fixed_later)) / r.merged)}%`]),
            [0, 1, 2, 3, 4],
          ).map((l) => `  ${l}`),
        );
    };
    const ok = 'error' in o ? undefined : o;
    section('review rounds', 'review rounds', ok?.by_review_rounds);
    section('gate runs', 'gate runs', ok?.by_gate_runs);
  }
  out.push('', 'Merges per day');
  out.push(...(s.merges.length ? table(['day', 'by werk', 'by a person'], s.merges.map((m) => [m.day, String(m.by_werk), String(m.by_person)]), [1, 2]).map((l) => `  ${l}`) : ['  none yet']));
  if (s.routines?.length) out.push('', 'Routines', `  ${routinesLine(s.routines, now)}`);
  return out.join('\n');
}
