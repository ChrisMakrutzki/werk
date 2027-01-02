// The lines `werk run` prints to stderr: `HH:MM:SS  <subject>  <stage>  <text>`, coloured by role with the terminal's own
// 16 palette colours (the roles of views/theme.ts), through `util.styleText`: no escape codes when stderr is not a terminal or
// `NO_COLOR` is set (also when `FORCE_COLOR` is), forced with `FORCE_COLOR`. Pure: no process state beyond the stream asked about.

import { styleText } from 'node:util';
import type { JournalEntry } from './journal.js';
import { clean } from './stream.js';

/** How the text after the columns is coloured: ok green, warn yellow, bad red, person bold magenta, plain unstyled. */
export type Tone = 'plain' | 'ok' | 'warn' | 'bad' | 'person';

/** Who the stage column belongs to: an agent's stage, a werk step, the end of a job, or nobody. */
export type StageRole = 'agent' | 'werk' | 'done' | 'rejected' | 'none';

export interface RunLine {
  subject: string;
  stage?: string;
  role?: StageRole;
  text: string;
  tone?: Tone;
  at?: Date;
}

type Format = Parameters<typeof styleText>[0];

const STAGE_FORMAT: Record<StageRole, Format | undefined> = { agent: 'blueBright', werk: 'cyan', done: 'green', rejected: 'red', none: undefined };
const TONE_FORMAT: Record<Tone, Format | undefined> = { plain: undefined, ok: 'green', warn: 'yellow', bad: 'red', person: ['bold', 'magenta'] };

const SUBJECT_WIDTH = 6;
const STAGE_WIDTH = 14;

const two = (n: number): string => String(n).padStart(2, '0');

/** One line of the run log, without its newline. A value longer than its column is kept whole and pushes the rest of that line right. */
export function runLine(l: RunLine, stream: NodeJS.WriteStream = process.stderr): string {
  // Node lets FORCE_COLOR override NO_COLOR; NO_COLOR wins here.
  const plain = !!process.env.NO_COLOR;
  const paint = (format: Format | undefined, text: string): string => (plain || format === undefined || text === '' ? text : styleText(format, text, { stream }));
  const at = l.at ?? new Date();
  const subject = clean(l.subject);
  const stage = clean(l.stage ?? '');
  const text = clean(l.text);
  const time = `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  const line = [
    paint('gray', time),
    '  ',
    paint('bold', subject),
    ' '.repeat(Math.max(0, SUBJECT_WIDTH - subject.length)),
    '  ',
    paint(STAGE_FORMAT[l.role ?? 'none'], stage),
    ' '.repeat(Math.max(0, STAGE_WIDTH - stage.length)),
    '  ',
    paint(TONE_FORMAT[l.tone ?? 'plain'], text),
  ].join('');
  return text === '' ? line.trimEnd() : line;
}

/** A length of time as people read it: `19s`, `2m09s`, `1h04m`. */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${two(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${two(Math.floor((s % 3600) / 60))}m`;
}

/** A cost in dollars: `$0.21`. */
export const cost = (usd: number): string => `$${usd.toFixed(2)}`;

/** The line a journal entry of an issue gives in the run log (what `werk next` and `werk report` did), or undefined when it gives none. */
export function journalLine(e: JournalEntry, ref: (n: number) => string): (RunLine & { at: Date }) | undefined {
  if (e.issue === undefined) return undefined;
  const at = new Date(e.at);
  const line = (stage: string, role: StageRole, text: string, tone: Tone = 'plain'): RunLine & { at: Date } => ({ subject: ref(e.issue!), stage, role, text, tone, at });
  switch (e.kind) {
    case 'effect': {
      const pr = e.pr ? ` #${e.pr.number}` : '';
      switch (e.effect) {
        case 'create-pr':
          return line('pr', 'werk', `opened PR${pr}${e.pr ? ` ${e.pr.url}` : ''}`);
        case 'pr-ready':
          return line('pr', 'werk', `marked PR${pr} ready`);
        case 'merge':
          return line('merge', 'werk', `merged PR${pr}`, 'ok');
        case 'land':
          return line('merge', 'werk', `landed${e.commit ? ` ${e.commit}` : ''}${e.branch ? ` on ${e.branch}` : ''}`, 'ok');
        default:
          return undefined;
      }
    }
    case 'merge-hold':
      return e.paths.length ? line('merge', 'werk', `held: the PR changes ${e.paths.join(', ')}; merge it yourself`, 'person') : undefined;
    case 'merge-refused':
      return line('merge', 'werk', `refused: the PR head is ${e.head}, the gate passed on ${e.gated}`, 'bad');
    case 'land-refused':
      return line('merge', 'werk', `land refused: ${e.detail}`, 'bad');
    case 'transition':
      if (e.to === 'done') return line('done', 'done', `${e.from} → done`, 'ok');
      if (e.to === 'rejected') return line('rejected', 'rejected', `${e.from} → rejected${e.reason ? `: ${e.reason}` : ''}`, 'bad');
      return undefined;
    default:
      return undefined;
  }
}
