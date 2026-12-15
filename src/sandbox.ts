import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Config, sandboxImage } from './config.js';
import { runStreamed, which } from './exec.js';

/** werk's base image: the `sandbox/` folder at the package root (see SHIPPED_PROMPTS in prompts.ts). */
export const SHIPPED_SANDBOX = fileURLToPath(new URL('../../sandbox/', import.meta.url));

export const BASE_IMAGE = 'werk-base';

export interface BuildStep {
  image: string;
  /** The sandbox this builds; absent for the base. */
  sandbox?: string;
  /** Arguments to `container`. */
  argv: string[];
}

/** `usage`: a wrong request (exit 2); `failed`: a project that cannot be built yet (exit 1). */
export type SandboxPlan = { steps: BuildStep[]; stop: string[] } | { error: string; kind: 'usage' | 'failed' };

/** The hint for a sandbox whose Containerfile is missing; shared with `werk doctor`. */
export const containerfileMissing = (path: string) => `Containerfile ${path} is missing; /werk-setup writes a starter (skills/werk-setup/Containerfile.example)`;

/**
 * The `container` calls `werk sandbox build [name]` makes, in order: the base once, each selected sandbox, then the builder stop.
 * The build context of a sandbox is its Containerfile's own folder, not the repo root.
 */
export function planSandboxBuild(config: Config, root: string, shippedDir: string, uid: number, gid: number, name?: string): SandboxPlan {
  const names = Object.keys(config.sandboxes);
  if (!names.length) return { error: 'no [sandboxes] in the config', kind: 'usage' };
  if (name !== undefined && !names.includes(name)) return { error: `no sandbox named "${name}"; configured: ${names.join(', ')}`, kind: 'usage' };
  const selected = name === undefined ? names : [name];
  const ids = ['--build-arg', `UID=${uid}`, '--build-arg', `GID=${gid}`];
  const steps: BuildStep[] = [{ image: BASE_IMAGE, argv: ['build', ...ids, '-t', BASE_IMAGE, '-f', join(shippedDir, 'Containerfile'), shippedDir] }];
  for (const n of selected) {
    const sandbox = config.sandboxes[n]!;
    const file = resolve(root, sandbox.containerfile);
    if (!existsSync(file)) return { error: `sandbox ${n}: ${containerfileMissing(file)}`, kind: 'failed' };
    const image = sandboxImage(n, sandbox, root);
    steps.push({ image, sandbox: n, argv: ['build', ...ids, '-t', image, '-f', file, dirname(file)] });
  }
  return { steps, stop: ['builder', 'stop'] };
}

export interface BuildResult {
  built: { sandbox: string; image: string }[];
}

/**
 * Runs the plan with build output passed through; stops at the first failing build and always stops the builder after
 * (a failing stop only warns). Throws when `container` is missing or a build fails.
 */
export async function runSandboxBuild(plan: { steps: BuildStep[]; stop: string[] }, env: NodeJS.ProcessEnv = process.env): Promise<BuildResult> {
  const container = which('container', env.PATH);
  if (!container) throw new Error('container is not on PATH; werk sandbox build needs Apple container 1.7.1 or newer');
  const built: BuildResult['built'] = [];
  let failed: string | undefined;
  try {
    for (const step of plan.steps) {
      const code = await runStreamed(container, step.argv, { env });
      if (code !== 0) {
        failed = `${step.image} (${code === null ? 'could not run container' : `container exited ${code}`})`;
        break;
      }
      if (step.sandbox !== undefined) built.push({ sandbox: step.sandbox, image: step.image });
    }
  } finally {
    const code = await runStreamed(container, plan.stop, { env });
    if (code !== 0) console.error('werk: warning: container builder stop failed; the BuildKit VM may still be running (stop it with: container builder stop)');
  }
  if (failed !== undefined) throw new Error(`building image ${failed} failed`);
  return { built };
}
