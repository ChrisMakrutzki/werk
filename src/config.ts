import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';
import { STATUSES } from './types.js';

export class ConfigError extends Error {}

const DURATION = /^(\d+)(ms|s|m|h|d|w)$/;

/** "90s", "20m", "1h", "2d", "1w" in milliseconds (a day is 24 hours, a week 7 days); null for anything else. */
export function durationMs(s: string): number | null {
  const m = DURATION.exec(s);
  return m ? Number(m[1]) * { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[m[2] as 'ms' | 's' | 'm' | 'h' | 'd' | 'w'] : null;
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
export const SINCE_HELP = '--since needs a duration like "90s", "20m", "1h", "2d" or "1w", or a date or time like "2026-12-12", "2026-12-12 21:04" or "2026-12-12T09:30:00Z" (local time unless it has Z or an offset), or "last-routine:<name>" (when that routine last ran)';

const Duration = z
  .string()
  .regex(DURATION, 'duration like "90s", "20m", "1h", "2d" or "1w"')
  .transform((s) => durationMs(s)!);

const Profile = z
  .object({
    model: z.string().optional(),
    command: z.string().optional(),
    resume: z.string().optional(),
    /** A `[sandboxes.<name>]` table; "" means none, so a local config can switch it off. */
    sandbox: z
      .string()
      .transform((s) => (s === '' ? undefined : s))
      .optional(),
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

/** A path inside the repo, relative to its root: not absolute, no drive letter, no `..` segment. */
const RepoPath = z.string().min(1).refine((p) => !isAbsolute(p) && !/^[a-zA-Z]:/.test(p) && !p.split(/[\\/]/).includes('..'), {
  message: 'a path inside the repo, relative to its root',
});

const Mount = z
  .object({
    path: z.string().min(1).refine((p) => isAbsolute(p), { message: 'an absolute path' }),
    readonly: z.boolean().default(true),
  })
  .strict();

/** Why an `allow` entry is not a host name or a `*.` wildcard over one with at least two labels; null when it is fine. */
export function allowEntryProblem(h: string): string | null {
  if (h !== h.toLowerCase()) return 'must be lowercase';
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(h) || h.includes('/')) return 'a host name only, without a scheme or path';
  if (h.includes(':') || h.includes('[')) return 'a host name only, without a port or an IPv6 address';
  if (/^\d+(\.\d+){3}$/.test(h)) return 'a host name, not an IP address';
  const name = h.startsWith('*.') ? h.slice(2) : h;
  if (h === '*' || name.includes('*')) return h === '*' ? 'a bare "*" would allow every host' : '"*" is only allowed as a leading "*."';
  const labels = name.split('.');
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l))) return 'not a valid DNS name';
  if (/^\d+$/.test(labels.at(-1)!)) return 'the last label must not be all digits (an IP address in shorthand)';
  if (h.startsWith('*.') && labels.length < 2) return 'would match a whole top-level domain; use at least two labels';
  return null;
}

const Sandbox = z
  .object({
    runtime: z.literal('apple').default('apple'),
    /** Unset: `werk-<repo>`, see `sandboxImage`. */
    image: z.string().min(1).regex(/^[^-]/, 'an image reference, not starting with "-"').optional(),
    containerfile: RepoPath.default('.werk/Containerfile'),
    /** Run once per job container. */
    setup: z.string().min(1).optional(),
    cpus: z.number().int().positive().optional(),
    memory: z.string().regex(/^[1-9]\d*[KMGTP]?$/i, 'memory like "4G" or "2048M"').optional(),
    /** Names only; the values come from the host's environment and never sit in config. */
    env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'an environment variable name')).default([]),
    mounts: z.array(Mount).default([]),
    /** Host names the sandbox may reach over HTTPS, on top of `DEFAULT_ALLOW`: `name.example` or `*.example`. */
    allow: z.array(z.string()).default([]),
  })
  .strict()
  .superRefine((s, ctx) => {
    const dup = (items: string[], key: 'env' | 'mounts' | 'allow', what: string) => {
      const seen = new Set<string>();
      items.forEach((v, i) => {
        if (seen.has(v)) ctx.addIssue({ code: 'custom', path: key === 'mounts' ? [key, i, 'path'] : [key, i], message: `duplicate ${what} "${v}"` });
        seen.add(v);
      });
    };
    s.allow.forEach((h, i) => {
      const why = allowEntryProblem(h);
      if (why !== null) ctx.addIssue({ code: 'custom', path: ['allow', i], message: `"${h}": ${why}` });
    });
    dup(s.env, 'env', 'env name');
    dup(s.allow, 'allow', 'allowed host');
    dup(s.mounts.map((m) => m.path), 'mounts', 'mount path');
  });
export type Sandbox = z.infer<typeof Sandbox>;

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

/** Files that steer later agents: a PR that changes one waits for a person, whatever `merge.auto` says. */
export const DEFAULT_HOLD_PATHS = ['CLAUDE.md', '**/CLAUDE.md', 'AGENTS.md', '**/AGENTS.md', '.werk/**', '.claude/**', '.mcp.json', 'CODEOWNERS', '.github/CODEOWNERS'];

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
  // Issues are Markdown files in <root>/.werk/issues/; PRs, CI and merging stay on GitHub.
  z.object({ kind: z.literal('files') }).strict(),
]);

export const Config = z
  .object({
    concurrency: z.number().int().positive().default(3),
    /** "auto" and "plain" mean the same: worktrees through `wt` when it is on PATH, else `git worktree`. */
    runner: z
      .unknown()
      .transform((v, ctx): 'auto' | 'plain' => {
        if (v === 'auto' || v === 'plain') return v;
        ctx.addIssue({ code: 'custom', message: v === 'pal' ? 'runner "pal" is no longer supported: werk runs without pal; use "auto" or "plain", or drop the key' : 'expected "auto" or "plain"' });
        return z.NEVER;
      })
      .default('auto'),
    /** Unset: `{type}/{slug}-W-{issue}` for the files source, `{type}/{slug}-#{issue}` otherwise (resolved after parsing). */
    branch: z.string().optional(),
    conventions: z.array(RepoPath).default([]),
    agents: z.record(z.string(), Profile),
    sandboxes: z.record(z.string(), Sandbox).default({}),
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
      .object({ gate_attempts: z.number().int().positive().default(3), review_rounds: z.number().int().positive().default(2), awaiting_review: z.number().int().positive().optional(), stop_on_repeated_must: z.boolean().default(false), serialize_overlapping: z.boolean().default(true) })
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
        /** `ignore`: a CI check GitHub cancelled (it never ran) does not stop werk merging, and the log names it; `fail`: it counts as failed. `via = "pr"` only. */
        cancelled_checks: z.enum(['ignore', 'fail']).default('ignore'),
        /** Globs of files that keep werk from merging a PR that changes them (added to the defaults and `conventions`); `[]` turns the hold off. Unset is not `[]`. */
        hold_paths: z.array(z.string().min(1)).optional(),
        /**
         * A command werk runs on the host in the main checkout after it fast-forwarded it (HEAD moved), e.g. `npm run build`; git hooks do not
         * run there. A failure only warns. Output goes to `.werk/state/<n>/after-update.log`.
         */
        after_update: z.string().min(1).optional(),
        /** `pr`: a pull request on GitHub, squash-merged there. `local`: no PR; werk lands the gated tree as one commit on the local base branch. */
        via: z.enum(['pr', 'local']).default('pr'),
        /** Local mode only: `main` also pushes the landed commit to `origin/<base>`; `none` never contacts a remote. */
        push: z.enum(['none', 'main']).default('none'),
      })
      .strict()
      .superRefine((m, ctx) => {
        if (m.push === 'main' && m.via !== 'local') ctx.addIssue({ code: 'custom', path: ['push'], message: '"push" needs via = "local"' });
      })
      .prefault({}),
    run: z
      .object({
        model_command: z.string().min(1).optional(),
        model_resume: z.string().min(1).optional(),
        /** Minutes without an event from a model agent before `werk run` stops it and hands the job to a person. */
        stall_minutes: z.number().positive().default(15),
        /** How many identical tool calls in a row make `werk run` stop a model agent. */
        loop_repeats: z.number().int().min(2).default(5),
        /** `werk run --watch`: how long an idle watcher waits before it asks `next` again. */
        poll: Duration.default(2 * 60e3),
        /** `werk run --watch`: the longest wait before a failed action (or a failed `next`) is tried again; the waits double from a minute. */
        max_backoff: Duration.default(30 * 60e3),
        /** `werk run`: a shell command run with the events that need a person (`werk events --needs-you`), one per line on stdin and joined in $WERK_EVENTS. */
        notify: z.string().min(1).optional(),
        /**
         * `werk driver start`: a shell command, run with `/bin/sh -c` in the main checkout, that starts the watcher instead of werk's own
         * detached start. `{command}` is replaced by the shell-quoted watcher command line, which `$WERK_COMMAND` holds too. It must exit
         * once it has started the watcher. Meant for `.werk/config.local.toml`; `werk run` ignores it.
         */
        launch: z.string().min(1).optional(),
        /** How long `werk run` collects events that need a person before it runs `notify` once with all of them. */
        notify_batch: Duration.default(60e3),
        /** Removed key: only here to say so. */
        pal_agent: z.unknown().optional(),
      })
      .strict()
      .superRefine((r, ctx) => {
        if (r.pal_agent !== undefined) ctx.addIssue({ code: 'custom', path: ['pal_agent'], message: 'run.pal_agent is no longer supported: werk runs without pal; remove it' });
        if (r.model_resume !== undefined && r.model_command === undefined) {
          ctx.addIssue({ code: 'custom', path: ['model_resume'], message: '"model_resume" needs "model_command"' });
        }
      })
      .prefault({}),
    /** Routines: Markdown files in `.werk/routines/` (and werk's built-ins) that file proposals into the Backlog. Usually set in `.werk/config.local.toml`. */
    routines: z
      .object({
        /** false switches every routine off. */
        enabled: z.boolean().default(true),
        /** How many routines one run may start; 0 starts none. */
        per_run: z.number().int().nonnegative().default(1),
        /** Names of built-in routines to switch on; a built-in is off until named here. */
        enable: z.array(z.string()).default([]),
        /** Names of any routine to switch off. */
        disabled: z.array(z.string()).default([]),
      })
      .strict()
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
    for (const name of Object.keys(c.sandboxes)) {
      // checked here, not as a record key schema, which would report only "Invalid key in record"
      if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) ctx.addIssue({ code: 'custom', path: ['sandboxes', name], message: 'sandbox name must be lowercase letters, digits and dashes' });
    }
    for (const [name, p] of Object.entries(c.agents)) {
      if (p.sandbox !== undefined && !Object.hasOwn(c.sandboxes, p.sandbox)) {
        ctx.addIssue({ code: 'custom', path: ['agents', name, 'sandbox'], message: `no sandbox named "${p.sandbox}"` });
      }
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
  })
  .transform((c) => ({ ...c, branch: c.branch ?? (c.source.kind === 'files' ? '{type}/{slug}-W-{issue}' : '{type}/{slug}-#{issue}') }));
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

/** The project root's name as sandbox names use it: lowercased, each run of characters outside `a-z0-9._-` a dash. */
export function repoSlug(root: string): string {
  return basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
}

/** The image a sandbox runs: its `image`, else `werk-<repo>` from the project root's name. */
export function sandboxImage(_name: string, sandbox: Sandbox, root: string): string {
  return sandbox.image ?? `werk-${repoSlug(root)}`;
}

/** Whether some agent profile runs in a sandbox. */
export function usesSandbox(config: Pick<Config, 'agents'>): boolean {
  return Object.values(config.agents).some((p) => p.sandbox !== undefined);
}

/**
 * The sandbox the build stage's profile names. A job is sandboxed exactly when this is set: its gate, reproduction and
 * mutation commands and check reviewers then run in werk's job container from this sandbox's table, never on the host, also
 * when the builder itself runs elsewhere (see `builderInContainer`).
 */
export function buildSandbox(config: Pick<Config, 'agents' | 'stages'>): string | undefined {
  return profileFor(config, config.stages.build.agent).sandbox;
}

/** Whether the builder runs in werk's job container: its profile has a sandbox. */
export function builderInContainer(config: Pick<Config, 'agents' | 'stages'>): boolean {
  return profileFor(config, config.stages.build.agent).sandbox !== undefined;
}

/**
 * Whether an agent runs in werk's job container and so needs the Claude token there: the builder, or a reviewer's profile
 * with a sandbox.
 */
export function agentInJobContainer(config: Pick<Config, 'agents' | 'stages' | 'reviewers'>): boolean {
  if (builderInContainer(config)) return true;
  return config.reviewers.some((r) => [r.agent, r.agent_high_risk].some((a) => a !== undefined && config.agents[a]?.sandbox !== undefined));
}

/** The sandboxes some profile names, each with its profiles, in config order. */
export function sandboxesInUse(config: Config): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [name, p] of Object.entries(config.agents)) {
    if (p.sandbox !== undefined) out.set(p.sandbox, [...(out.get(p.sandbox) ?? []), name]);
  }
  return out;
}

export function profileFor(config: Pick<Config, 'agents'>, name: string): Profile {
  const p = config.agents[name];
  if (!p) throw new ConfigError(`no agent profile named "${name}"`);
  return p;
}
