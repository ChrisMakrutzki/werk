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
        r.flags.some((f) => flags.has(f)) ||
        r.paths.some((glob) => changed.some((file) => matchesGlob(file, glob))),
    )
    .map((r) => r.name);
}

export function reviewerProfile(r: Reviewer, intake: IntakeResult | undefined): string {
  return intake?.risk === 'high' && r.agent_high_risk ? r.agent_high_risk : r.agent;
}
