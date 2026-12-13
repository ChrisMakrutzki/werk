// Prompt templates: prompts/<name>.md shipped with the package, replaced by
// .werk/prompts/<name>.md in the project. `{{key}}` is filled from vars.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHIPPED_PROMPTS = fileURLToPath(new URL('../../prompts/', import.meta.url));

/** Candidates in order; the first existing one wins, project before package. */
export function findTemplate(root: string, names: string[]): string {
  for (const dir of [join(root, '.werk', 'prompts'), SHIPPED_PROMPTS]) {
    for (const name of names) {
      const p = join(dir, `${name}.md`);
      if (existsSync(p)) return p;
    }
  }
  throw new Error(`no prompt template ${names.map((n) => `${n}.md`).join(' or ')}`);
}

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? '');
}

/** Wraps untrusted text in a tag. Closing tags inside, in any letter case and with whitespace around the slash, name or bracket, are defused so the data cannot end its own wrapper. */
export function data(tag: string, text: string): string {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const closing = new RegExp(`<\\s*/\\s*${escaped}\\s*>`, 'gi');
  const safe = text.replace(closing, () => `<\\/${tag}>`);
  return `<${tag}>\n${safe}\n</${tag}>`;
}

export function renderTemplate(root: string, names: string[], vars: Record<string, string>): string {
  return render(readFileSync(findTemplate(root, names), 'utf8'), vars);
}
