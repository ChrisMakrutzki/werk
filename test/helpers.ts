import { parseConfig, type Config } from '../src/config.js';

export const BASE_CONFIG = {
  concurrency: 3,
  agents: { fast: { model: 'm-fast' }, balanced: { model: 'm-balanced' }, strong: { model: 'm-strong' } },
  source: { kind: 'fixture', dir: 'fixture' },
  gate: { command: './checks.sh' },
  limits: { gate_attempts: 3, review_rounds: 2, stop_on_repeated_must: false },
  stages: { intake: { agent: 'strong' }, spec: { agent: 'strong' }, build: { agent: 'strong' } },
  reviewers: [
    { name: 'code', agent: 'fast', agent_high_risk: 'balanced' },
    { name: 'ux', agent: 'balanced', flags: ['ui'], paths: ['src/ui/**'] },
    { name: 'security', agent: 'strong', flags: ['security'] },
  ],
};

export function config(over: Record<string, unknown> = {}): Config {
  return parseConfig({ ...structuredClone(BASE_CONFIG), ...over });
}
