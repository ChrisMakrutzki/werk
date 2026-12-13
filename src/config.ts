import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';
import { STATUSES } from './types.js';

export class ConfigError extends Error {}

const DURATION = /^(\d+)(ms|s|m|h)$/;

/** "90s", "20m", "1h" in milliseconds; null for anything else. */
export function durationMs(s: string): number | null {
  const m = DURATION.exec(s);
  return m ? Number(m[1]) * { ms: 1, s: 1e3, m: 60e3, h: 3600e3 }[m[2] as 'ms' | 's' | 'm' | 'h'] : null;
}

const ISO_TIME = /^\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?)?$/;

/**
 * Cutoff (epoch ms) for `--since`: a duration back from `now`, a date (local midnight), or a date-time with `T` or a space
 * (the format `werk log` prints), local time unless it has `Z` or an offset; null for anything else.
 */
export function sinceMs(s: string, now = Date.now()): number | null {
  const d = durationMs(s);
  if (d !== null) return now - d;
  if (!ISO_TIME.test(s)) return null;
  const iso = s.replace(' ', 'T');
  const t = Date.parse(iso.includes('T') ? iso : `${iso}T00:00`);
  return Number.isNaN(t) ? null : t;
}

/** The usage error for a bad `--since` value, shared by `log` and `status`. */
export const SINCE_HELP = '--since needs a duration like "90s", "20m" or "1h", or a date or time like "2026-12-12", "2026-12-12 21:04" or "2026-12-12T09:30:00Z" (local time unless it has Z or an offset)';

const Duration = z
  .string()
  .regex(DURATION, 'duration like "90s", "20m" or "1h"')
  .transform((s) => durationMs(s)!);

const Profile = z
  .object({
    model: z.string().optional(),
    command: z.string().optional(),
    resume: z.string().optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if ((p.model === undefined) === (p.command === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'a profile has exactly one of "model" and "command"' });
    }
    if (p.resume !== undefined && p.command === undefined) {
      ctx.addIssue({ code: 'custom', path: ['resume'], message: '"resume" needs "command"' });
    }
  });
export type Profile = z.infer<typeof Profile>;

const Stage = z.object({ agent: z.string(), skills: z.array(z.string()).default([]) }).strict();

const FlagTable = z.object({ name: z.string().min(1), when: z.string().min(1) }).strict();

/** A plain string or a { name, when } table; a bad table reports the issue at its own key, not "Invalid input" on the entry. */
const Flag = z.unknown().transform((v, ctx): { name: string; when?: string } => {
  if (typeof v === 'string') return { name: v };
  const t = FlagTable.safeParse(v);
  if (t.success) return t.data;
  for (const i of t.error.issues) ctx.addIssue({ code: 'custom', path: i.path, message: i.message });
  return z.NEVER;
});

/** Globs (repo-relative) of the files that count as tests. */
export const DEFAULT_TEST_GLOBS = ['**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*.*', '**/__tests__/**', 'test/**', 'tests/**'];

const Reviewer = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'reviewer name must be lowercase letters, digits and dashes'),
    agent: z.string().optional(),
    agent_high_risk: z.string().optional(),
    /** A deterministic command instead of an agent: exit 0 approves, anything else asks for changes. */
    check: z.string().min(1).optional(),
    timeout: Duration.optional(),
    flags: z.array(Flag).default([]),
    paths: z.array(z.string()).default([]),
    always: z.boolean().default(false),
    risk: z.literal('high').optional(),
    labels: z.array(z.string()).default([]),
    min_diff_lines: z.number().int().positive().optional(),
    skills: z.array(z.string()).default([]),
    /** An advisory reviewer comments on the PR; it never sends the job back to build. */
    mode: z.enum(['blocking', 'advisory']).default('blocking'),
  })
  .strict()
  .superRefine((r, ctx) => {
    if ((r.agent === undefined) === (r.check === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'a reviewer has exactly one of "agent" and "check"' });
    }
    if (r.agent === undefined && r.check !== undefined) {
      if (r.agent_high_risk !== undefined) ctx.addIssue({ code: 'custom', path: ['agent_high_risk'], message: '"agent_high_risk" needs "agent"' });
      if (r.skills.length) ctx.addIssue({ code: 'custom', path: ['skills'], message: '"skills" needs "agent"' });
    }
    if (r.timeout !== undefined && r.check === undefined) ctx.addIssue({ code: 'custom', path: ['timeout'], message: '"timeout" needs "check"' });
  });
export type Reviewer = z.infer<typeof Reviewer>;

const Source = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('github-project'),
      owner: z.string().min(1),
      number: z.number().int().positive(),
      status_field: z.string().default('Status'),
      /** The status option filed follow-up issues get (`review.should = "file"`); never the ready or approved option. */
      backlog: z.string().min(1).optional(),
      status: z.object(Object.fromEntries(STATUSES.map((s) => [s, z.string().min(1)])) as Record<(typeof STATUSES)[number], z.ZodString>).strict(),
    })
    .strict(),
  // Test source: issues, PRs and worktrees live in a fixture directory.
  z.object({ kind: z.literal('fixture'), dir: z.string() }).strict(),
]);

export const Config = z
  .object({
    concurrency: z.number().int().positive().default(3),
    runner: z.enum(['auto', 'pal', 'plain']).default('auto'),
    branch: z.string().default('{type}/{slug}-#{issue}'),
    conventions: z
      .array(
        z.string().min(1).refine((p) => !isAbsolute(p) && !/^[a-zA-Z]:/.test(p) && !p.split(/[\\/]/).includes('..'), {
          message: 'a path inside the repo, relative to its root',
        }),
      )
      .default([]),
    agents: z.record(z.string(), Profile),
    source: Source,
    gate: z.object({ command: z.string().min(1), timeout: Duration.default(20 * 60e3) }).strict(),
    verify: z
      .object({
        tests: z.array(z.string()).default(DEFAULT_TEST_GLOBS),
        /** Run on the base commit with the branch's test files in place; unset: no reproduction check. */
        repro: z.string().min(1).optional(),
        /** Run on a detached checkout of the gated head to mutation-test the changed lines of fix and feature jobs; unset: no mutation testing. */
        mutation: z.string().min(1).optional(),
        /** Defaults to gate.timeout. */
        timeout: Duration.optional(),
      })
      .strict()
      .prefault({}),
    limits: z
      .object({ gate_attempts: z.number().int().positive().default(3), review_rounds: z.number().int().positive().default(2), awaiting_review: z.number().int().positive().optional(), stop_on_repeated_must: z.boolean().default(false) })
      .strict()
      .prefault({}),
    review: z
      .object({
        /** What happens to the `should` findings of approving blocking reviewers: comment on the PR only, send the job back to build once to fix them, or file one follow-up issue each. */
        should: z.enum(['comment', 'fix', 'file']).default('comment'),
      })
      .strict()
      .prefault({}),
    spec: z.object({ approval: z.enum(['none', 'human']).default('none') }).strict().prefault({}),
    merge: z
      .object({
        auto: z
          .enum(['never', 'low-risk', 'always'])
          .default('never'),
        /** How long werk waits for a ready PR's pending CI checks before handing it to a person. */
        checks_timeout: Duration.default(2 * 3600e3),
      })
      .strict()
      .prefault({}),
    run: z
      .object({
        model_command: z.string().min(1).optional(),
        model_resume: z.string().min(1).optional(),
        /** The agent command `pal agent start` runs for a `werk run` builder; pal adds the model. */
        pal_agent: z.string().min(1).default('claude --permission-mode auto'),
      })
      .strict()
      .superRefine((r, ctx) => {
        if (r.model_resume !== undefined && r.model_command === undefined) {
          ctx.addIssue({ code: 'custom', path: ['model_resume'], message: '"model_resume" needs "model_command"' });
        }
      })
      .prefault({}),
    stages: z.object({ intake: Stage, spec: Stage, build: Stage }).strict(),
    reviewers: z.array(Reviewer).default([]),
  })
  .strict()
  .superRefine((c, ctx) => {
    const has = (name: string) => Object.hasOwn(c.agents, name);
    for (const [stage, s] of Object.entries(c.stages)) {
      if (!has(s.agent)) ctx.addIssue({ code: 'custom', path: ['stages', stage, 'agent'], message: `no agent profile named "${s.agent}"` });
    }
    const names = new Set<string>();
    c.reviewers.forEach((r, i) => {
      if (names.has(r.name)) ctx.addIssue({ code: 'custom', path: ['reviewers', i, 'name'], message: `duplicate reviewer "${r.name}"` });
      names.add(r.name);
      if (r.name === 'code' && r.mode === 'advisory') ctx.addIssue({ code: 'custom', path: ['reviewers', i, 'mode'], message: 'the "code" reviewer must be blocking' });
      if (r.name === 'code' && r.agent === undefined && r.check !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['reviewers', i], message: 'the "code" reviewer needs "agent"; it cannot be a check' });
      }
      for (const key of ['agent', 'agent_high_risk'] as const) {
        const p = r[key];
        if (p !== undefined && !has(p)) ctx.addIssue({ code: 'custom', path: ['reviewers', i, key], message: `no agent profile named "${p}"` });
      }
    });
    if (c.source.kind === 'github-project') {
      const { backlog, status } = c.source;
      if (backlog === undefined && c.review.should === 'file') {
        ctx.addIssue({ code: 'custom', path: ['source', 'backlog'], message: '"review.should = \"file\"" needs "source.backlog", the status option filed follow-up issues get' });
      }
      if (backlog !== undefined) {
        for (const key of ['ready', 'approved'] as const) {
          if (backlog === status[key]) ctx.addIssue({ code: 'custom', path: ['source', 'backlog'], message: `"backlog" must not be the "${key}" option ("${backlog}"): werk would ${key === 'ready' ? 'claim its own follow-ups' : 'treat them as approved specs'}` });
        }
      }
    }
    if (!names.has('code')) ctx.addIssue({ code: 'custom', path: ['reviewers'], message: 'a reviewer named "code" is required; it always runs' });
  });
export type Config = z.infer<typeof Config>;

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Local overrides win key by key; arrays and scalars replace. */
export function deepMerge(base: Table, over: Table): Table {
  const out: Table = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isTable(b) && isTable(v) ? deepMerge(b, v) : v;
  }
  return out;
}

function readToml(path: string): Table {
  try {
    return parseToml(readFileSync(path, 'utf8')) as Table;
  } catch (e) {
    throw new ConfigError(`${path}: ${(e as Error).message}`);
  }
}

export function parseConfig(raw: unknown, origin = 'config'): Config {
  const r = Config.safeParse(raw);
  if (r.success) return r.data;
  const lines = r.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`);
  throw new ConfigError(`${origin} is invalid:\n${lines.join('\n')}`);
}

export function loadConfig(root: string): Config {
  const main = join(root, '.werk', 'config.toml');
  if (!existsSync(main)) throw new ConfigError(`no ${main}; run the werk-setup skill`);
  const local = join(root, '.werk', 'config.local.toml');
  const hasLocal = existsSync(local);
  const raw = hasLocal ? deepMerge(readToml(main), readToml(local)) : readToml(main);
  return parseConfig(raw, hasLocal ? '.werk/config.toml with config.local.toml' : '.werk/config.toml');
}

export function profileFor(config: Config, name: string): Profile {
  const p = config.agents[name];
  if (!p) throw new ConfigError(`no agent profile named "${name}"`);
  return p;
}
