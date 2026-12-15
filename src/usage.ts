// Token usage of one agent run, journaled with its report. Four sources, first found wins: the driver
// (`werk report --tokens`), the `result` event of the agent's stream under `werk run`, a usage file the agent's command wrote (`{usage_file}`), or Claude Code's own
// session transcripts, found by the session handle or, for a build, by the worktree the builder ran in.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface Usage {
  /** Every token the run used: input, output and cache reads and writes. */
  tokens: number;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  cost_usd?: number;
  /** The model that used most of it, as the transcript names it. */
  model?: string;
  source: 'driver' | 'stream' | 'file' | 'transcript';
}

interface ApiUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export function fromApi(u: ApiUsage): Omit<Usage, 'source'> {
  const input = u.input_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const cache_read = u.cache_read_input_tokens ?? 0;
  const cache_write = u.cache_creation_input_tokens ?? 0;
  return { tokens: input + output + cache_read + cache_write, input, output, cache_read, cache_write };
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * A usage file: werk's own shape (`{"tokens": 1234, "output": 56, "cost_usd": 0.12}`), or what
 * `claude -p --output-format json` prints (`usage` and `total_cost_usd`). Null when it is neither.
 */
export function parseUsageFile(text: string): Usage | null {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!d || typeof d !== 'object') return null;
  if (d.usage && typeof d.usage === 'object') {
    const cost = num(d.total_cost_usd);
    return { ...fromApi(d.usage as ApiUsage), ...(cost !== undefined ? { cost_usd: cost } : {}), source: 'file' };
  }
  const tokens = num(d.tokens);
  if (tokens === undefined) return null;
  const u: Usage = { tokens, source: 'file' };
  for (const k of ['input', 'output', 'cache_read', 'cache_write', 'cost_usd'] as const) {
    const v = num(d[k]);
    if (v !== undefined) u[k] = v;
  }
  return u;
}

/** Claude Code's folder for a working directory's sessions: the path with everything but letters and digits as dashes. */
export function claudeProjectDir(path: string, configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')): string {
  return join(configDir, 'projects', path.replace(/[^a-zA-Z0-9]/g, '-'));
}

function files(dir: string, test: (name: string) => boolean): string[] {
  try {
    return readdirSync(dir)
      .filter(test)
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/**
 * The transcripts a run may have written. A session handle names one: a subagent of a driver working in
 * `root` (`<session>/subagents/agent-<handle>.jsonl`), or a session of its own in `cwd`. A subagent not
 * found there is looked for in every project folder, for a driver that started elsewhere. Without one that
 * exists, a build's are every session in its worktree, the builder's subagents' included.
 */
export function findTranscripts(opts: { root: string; cwd: string; session?: string | null; worktreeScan: boolean; /** Replaces `CLAUDE_CONFIG_DIR` and `~/.claude` for every lookup: a sandboxed job's own. */ configDir?: string }): string[] {
  if (opts.session) {
    const own = join(claudeProjectDir(opts.cwd, opts.configDir), `${opts.session}.jsonl`);
    if (existsSync(own)) return [own];
    const driver = claudeProjectDir(opts.root, opts.configDir);
    for (const dir of files(driver, (f) => !f.endsWith('.jsonl'))) {
      const sub = join(dir, 'subagents', `agent-${opts.session}.jsonl`);
      if (existsSync(sub)) return [sub];
    }
    // The driver may have started elsewhere (a parent folder): look in every project folder.
    const projects = dirname(driver);
    for (const project of files(projects, () => true)) {
      for (const dir of files(project, (f) => !f.endsWith('.jsonl'))) {
        const sub = join(dir, 'subagents', `agent-${opts.session}.jsonl`);
        if (existsSync(sub)) return [sub];
      }
    }
  }
  if (!opts.worktreeScan) return [];
  const dir = claudeProjectDir(opts.cwd, opts.configDir);
  return [...files(dir, (f) => f.endsWith('.jsonl')), ...files(dir, (f) => !f.endsWith('.jsonl')).flatMap((d) => files(join(d, 'subagents'), (f) => f.endsWith('.jsonl')))];
}

/**
 * What the transcripts' assistant messages used between `from` and `to` (ms). A message appears once per
 * streamed part, with the same usage each time, so each message id counts once. Null when none.
 */
export function transcriptUsage(paths: string[], from: number, to: number): Usage | null {
  const messages = new Map<string, { usage: ApiUsage; model?: string }>();
  for (const p of paths) {
    try {
      if (statSync(p).mtimeMs < from) continue;
    } catch {
      continue;
    }
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      let d: { type?: string; timestamp?: string; message?: { id?: string; model?: string; usage?: ApiUsage } };
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      const at = d.timestamp ? Date.parse(d.timestamp) : NaN;
      if (d.type !== 'assistant' || !d.message?.usage || !(at >= from && at <= to)) continue;
      messages.set(d.message.id ?? `${p}:${messages.size}`, { usage: d.message.usage, model: d.message.model });
    }
  }
  if (!messages.size) return null;
  const sum: Usage = { tokens: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, source: 'transcript' };
  const byModel = new Map<string, number>();
  for (const { usage, model } of messages.values()) {
    const u = fromApi(usage);
    sum.tokens += u.tokens;
    sum.input! += u.input!;
    sum.output! += u.output!;
    sum.cache_read! += u.cache_read!;
    sum.cache_write! += u.cache_write!;
    if (model) byModel.set(model, (byModel.get(model) ?? 0) + u.tokens);
  }
  const top = [...byModel].sort((a, b) => b[1] - a[1])[0];
  if (top) sum.model = top[0];
  return sum;
}

/** 950, 6k, 12.3k, 340k, 1.2M, 23M: a decimal only below a hundred, and only when it isn't 0. */
export function formatTokens(n: number): string {
  const short = (v: number) => String(v < 100 ? +v.toFixed(1) : Math.round(v));
  if (n < 1000) return String(n);
  if (n < 999_500) return `${short(n / 1e3)}k`;
  return `${short(n / 1e6)}M`;
}
