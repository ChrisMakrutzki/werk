import { matchesGlob } from 'node:path';
import type { Config, Reviewer } from './config.js';
import type { IntakeResult } from './results.js';

/** The code reviewer always runs; others when a flag or a path glob matches. */
export function routeReviewers(config: Config, intake: IntakeResult | undefined, changed: string[]): string[] {
  const flags = new Set(intake?.flags ?? []);
  return config.reviewers
    .filter(
      (r) =>
        r.name === 'code' ||
        r.flags.some((f) => flags.has(f.name)) ||
        r.paths.some((glob) => changed.some((file) => matchesGlob(file, glob))),
    )
    .map((r) => r.name);
}

export function reviewerProfile(r: Reviewer, intake: IntakeResult | undefined): string {
  return intake?.risk === 'high' && r.agent_high_risk ? r.agent_high_risk : r.agent;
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
