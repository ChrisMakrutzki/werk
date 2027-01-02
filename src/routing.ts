import { matchesGlob } from 'node:path';
import { type Config, DEFAULT_HOLD_PATHS, type Reviewer } from './config.js';
import type { IntakeResult } from './results.js';
import type { Job } from './types.js';

/** What routing knows besides intake and the changed files: the issue's labels and the diff's changed lines. */
export interface RoutingFacts {
  labels?: string[];
  lines?: number;
}

/** The code reviewer always runs; others when any trigger matches: `always`, `risk` (intake rated high), a flag, a path glob on the diff, a label (case-insensitive) or `min_diff_lines`. Config order. */
export function routeReviewers(config: Config, intake: IntakeResult | undefined, changed: string[], facts: RoutingFacts = {}): string[] {
  const flags = new Set(intake?.flags ?? []);
  const labels = new Set((facts.labels ?? []).map((l) => l.toLowerCase()));
  const lines = facts.lines ?? 0;
  return config.reviewers
    .filter(
      (r) =>
        r.name === 'code' ||
        r.always ||
        (r.risk === 'high' && intake?.risk === 'high') ||
        r.flags.some((f) => flags.has(f.name)) ||
        r.paths.some((glob) => changed.some((file) => matchesGlob(file, glob))) ||
        r.labels.some((l) => labels.has(l.toLowerCase())) ||
        (r.min_diff_lines !== undefined && lines >= r.min_diff_lines),
    )
    .map((r) => r.name);
}

/** The agent profile an agent reviewer runs on this job; a check reviewer has none. */
export function reviewerProfile(r: Reviewer, intake: IntakeResult | undefined): string {
  return intake?.risk === 'high' && r.agent_high_risk ? r.agent_high_risk : r.agent!;
}

/** What the flags intake always knew mean; a reviewer's `when` replaces them. */
export const BUILTIN_FLAGS: Record<string, string> = {
  ui: 'users will see the change',
  security: 'it touches auth, secrets or untrusted input',
};

export interface ReviewerFlag {
  name: string;
  when?: string;
  reviewers: string[];
}

/** Every distinct flag of the configured reviewers in order of first appearance, with its meaning and the reviewers using it. */
export function reviewerFlags(config: Config): ReviewerFlag[] {
  const flags = new Map<string, ReviewerFlag>();
  for (const r of config.reviewers) {
    for (const f of r.flags) {
      let entry = flags.get(f.name);
      if (!entry) flags.set(f.name, (entry = { name: f.name, reviewers: [] }));
      if (!entry.reviewers.includes(r.name)) entry.reviewers.push(r.name);
      entry.when ??= f.when;
    }
  }
  for (const f of flags.values()) f.when ??= BUILTIN_FLAGS[f.name];
  return [...flags.values()].map((f) => (f.when === undefined ? { name: f.name, reviewers: f.reviewers } : f));
}

/** The `flags` bullet of the intake prompt, filled from the reviewers' flags. */
export function intakeFlagsLine(config: Config): string {
  const flags = reviewerFlags(config);
  if (!flags.length) return '  - `flags`: always empty; no reviewer is routed by flags.';
  return ['  - `flags`: each of these that applies; empty when none.', ...flags.map((f) => `    - \`${f.name}\`${f.when === undefined ? '' : `: ${f.when.replace(/\.$/, '')}.`}`)].join('\n');
}

/** The globs of the files that keep werk from merging a PR: unset, the defaults and `conventions`; `[]`, none (the hold is off); a list, those plus its own. */
export function holdGlobs(config: Pick<Config, 'merge' | 'conventions'>): string[] {
  const own = config.merge.hold_paths;
  if (own !== undefined && own.length === 0) return [];
  return [...new Set([...DEFAULT_HOLD_PATHS, ...config.conventions, ...(own ?? [])])];
}

/** Whether the merge policy lets werk merge this job's PR: `merge.auto` is always, or low-risk and intake rated the job low. */
export function mergePolicy(job: Job, config: Pick<Config, 'merge'>): boolean {
  return config.merge.auto === 'always' || (config.merge.auto === 'low-risk' && job.intake?.risk === 'low');
}

/** Whether werk merges this job itself: the policy allows it and the gate recorded no held paths, or (local mode) a person approved the gated commit. */
export function werkMerges(job: Job, config: Pick<Config, 'merge'>): boolean {
  if (config.merge.via === 'local' && job.gated && job.approval?.head === job.gated.head) return true;
  return mergePolicy(job, config) && !job.mergeHolds?.length;
}
