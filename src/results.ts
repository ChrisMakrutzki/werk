import { z } from 'zod';

const needsMessage = (verdicts: string[]) => (r: { verdict: string; message?: string | undefined }, ctx: z.RefinementCtx) => {
  if (verdicts.includes(r.verdict) && !r.message?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['message'], message: `message is required when verdict is "${r.verdict}"` });
  }
};

const session = z.string().trim().min(1).optional();

export const IntakeResult = z
  .object({
    session,
    verdict: z.enum(['accept', 'needs-info', 'reject']),
    message: z.string().optional(),
    type: z.enum(['feature', 'fix', 'tech']).optional(),
    slug: z
      .string()
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'slug must be kebab-case')
      .max(50)
      .optional(),
    risk: z.enum(['low', 'high']).optional(),
    flags: z.array(z.string()).optional(),
  })
  .superRefine(needsMessage(['needs-info', 'reject']))
  .superRefine((r, ctx) => {
    if (r.verdict !== 'accept') return;
    for (const key of ['type', 'slug', 'risk'] as const) {
      if (r[key] === undefined) ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required when verdict is "accept"` });
    }
  });
export type IntakeResult = z.infer<typeof IntakeResult>;

export const SpecResult = z.object({ session, spec_markdown: z.string().trim().min(1), files: z.array(z.string().trim().min(1)).optional() });
export type SpecResult = z.infer<typeof SpecResult>;

export const BuildResult = z
  .object({
    session,
    verdict: z.enum(['done', 'blocked']),
    message: z.string().optional(),
    pr_title: z.string().optional(),
    pr_body: z.string().optional(),
  })
  .superRefine(needsMessage(['blocked']))
  .superRefine((r, ctx) => {
    if (r.verdict !== 'done') return;
    for (const key of ['pr_title', 'pr_body'] as const) {
      if (!r[key]?.trim()) ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required when verdict is "done"` });
    }
  });
export type BuildResult = z.infer<typeof BuildResult>;

export const ReviewFinding = z.object({
  file: z.string(),
  line: z.number().int().nonnegative(),
  severity: z.enum(['must', 'should']),
  summary: z.string().min(1),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

export const ReviewResult = z
  .object({
    session,
    verdict: z.enum(['approve', 'changes']),
    findings: z.array(ReviewFinding),
  })
  .superRefine((r, ctx) => {
    const must = r.findings.some((f) => f.severity === 'must');
    if (r.verdict === 'changes' && !must) {
      ctx.addIssue({ code: 'custom', path: ['verdict'], message: '"changes" needs at least one finding with severity "must"; only must findings force changes' });
    }
    if (r.verdict === 'approve' && must) {
      ctx.addIssue({ code: 'custom', path: ['verdict'], message: 'a finding with severity "must" requires verdict "changes"' });
    }
  });
export type ReviewResult = z.infer<typeof ReviewResult>;

/** What a project's mutation command writes to `{out}`; extra properties are allowed. */
export const MutationResult = z.object({
  mutants: z.number().int().nonnegative(),
  survived: z.array(z.object({ file: z.string(), line: z.number().int().positive(), description: z.string().min(1) })),
});
export type MutationResult = z.infer<typeof MutationResult>;

export const RESULT_SCHEMAS = {
  intake: IntakeResult,
  spec: SpecResult,
  build: BuildResult,
  review: ReviewResult,
} as const;
export type ResultStage = keyof typeof RESULT_SCHEMAS;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseResult<S extends ResultStage>(stage: S, text: string): Parsed<z.infer<(typeof RESULT_SCHEMAS)[S]>> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `not valid JSON: ${(e as Error).message}` };
  }
  const r = RESULT_SCHEMAS[stage].safeParse(json);
  if (r.success) return { ok: true, value: r.data as z.infer<(typeof RESULT_SCHEMAS)[S]> };
  return { ok: false, error: r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') };
}

/** JSON Schema of a stage's result, for prompts. */
export function resultJsonSchema(stage: ResultStage): unknown {
  // `session` is for the command, not the model: leave it out of what prompts show.
  const schema = z.toJSONSchema(RESULT_SCHEMAS[stage]) as { properties?: Record<string, unknown>; required?: string[] };
  delete schema.properties?.session;
  return schema;
}

/** One issue a routine proposes: a title, a body and optionally a fingerprint that dedups it across runs. */
export const RoutineProposal = z.object({ title: z.string().min(1), body: z.string(), fingerprint: z.string().optional() });
export type RoutineProposal = z.infer<typeof RoutineProposal>;

/** What a routine's agent writes: nothing worth filing, or its proposals. Not in `RESULT_SCHEMAS`: a routine has no stage of a job. */
export const RoutineResult = z.union([z.object({ noop: z.literal(true) }).strict(), z.object({ proposals: z.array(RoutineProposal).min(1) }).strict()]);
export type RoutineResult = z.infer<typeof RoutineResult>;

export function parseRoutineResult(text: string): Parsed<RoutineResult> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `not valid JSON: ${(e as Error).message}` };
  }
  const r = RoutineResult.safeParse(json);
  if (r.success) return { ok: true, value: r.data };
  return { ok: false, error: r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') };
}

/** JSON Schema of a routine's result, for its prompt. */
export function routineJsonSchema(): unknown {
  return z.toJSONSchema(RoutineResult);
}
