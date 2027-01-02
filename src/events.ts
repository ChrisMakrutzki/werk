// What a person watching werk cares about, as one line each: derived from the journal (claims, transitions, merge holds,
// given-up actions, routine filings) and from the driver log, `.werk/state/driver.jsonl`, where `werk run` notes its own
// life (started, paused, stopped, …). Each event says whether it needs the person, and its text stands on its own: a chat
// woken by it knows what to do without any other context.

import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config.js';
import type { JournalEntry } from './journal.js';
import type { StateStore } from './state.js';
import { issueRef, type Job } from './types.js';

export type EventKind = 'claimed' | 'needs-human' | 'needs-info' | 'spec-review' | 'ready-to-merge' | 'merge-held' | 'done' | 'rejected' | 'given-up' | 'filed' | 'driver';

/** Whether each kind needs a person: `depends` is decided per event (a PR waits for a person only when werk may not merge it). */
export const EVENT_KINDS: Record<EventKind, boolean | 'depends'> = {
  claimed: false,
  'needs-human': true,
  'needs-info': true,
  'spec-review': true,
  'ready-to-merge': 'depends',
  'merge-held': true,
  done: false,
  rejected: false,
  'given-up': true,
  filed: false,
  driver: 'depends',
};

export interface WerkEvent {
  at: string;
  kind: EventKind;
  needs_you: boolean;
  /** The issue it is about; absent for a routine's or the driver's own. */
  issue?: number;
  text: string;
}

/** What `werk run` notes about itself in the driver log. */
export type DriverNote = 'started' | 'paused' | 'resumed' | 'stopping' | 'stopped' | 'restarting' | 'config-invalid' | 'crashed';

export interface DriverLogEntry {
  at: string;
  kind: 'driver';
  note: DriverNote;
  pid: number;
  detail?: string;
}

/** The driver notes that need a person: the driver cannot go on as asked. */
const DRIVER_NEEDS_YOU: ReadonlySet<DriverNote> = new Set(['config-invalid', 'crashed']);

export const driverLogFile = (store: StateStore): string => join(store.dir, 'driver.jsonl');

export function noteDriver(store: StateStore, note: DriverNote, detail?: string): void {
  const file = driverLogFile(store);
  mkdirSync(dirname(file), { recursive: true });
  const entry: DriverLogEntry = { at: new Date().toISOString(), kind: 'driver', note, pid: process.pid, ...(detail !== undefined ? { detail } : {}) };
  appendFileSync(file, JSON.stringify(entry) + '\n');
}

/** What an event needs to say more than its entry holds: the config (source, merge policy) and the jobs (PR links, risk). */
export interface EventContext {
  config: Pick<Config, 'source' | 'merge'>;
  job(n: number): Job | undefined;
}

/** The event a journal entry is, or undefined when it is none a person cares about. */
export function journalEvent(e: JournalEntry, c: EventContext): WerkEvent | undefined {
  if (e.issue === undefined) {
    if (e.kind === 'filed') return { at: e.at, kind: 'filed', needs_you: false, text: `routine ${e.routine} filed ${issueRef(c.config.source, e.number)}: ${e.title}` };
    return undefined;
  }
  const n = e.issue;
  const ref = issueRef(c.config.source, n);
  const files = c.config.source.kind === 'files';
  const ev = (kind: EventKind, needs_you: boolean, text: string): WerkEvent => ({ at: e.at, kind, needs_you, issue: n, text });
  switch (e.kind) {
    case 'claimed':
      return ev('claimed', false, `${ref} claimed: ${e.title}`);
    case 'merge-hold': {
      if (!e.paths.length) return undefined;
      if (c.config.merge.via === 'local') return ev('merge-held', true, `werk: ${ref} needs you: its branch changes ${e.paths.join(', ')}, so werk leaves the merge to you. Approve with: werk approve ${ref}`);
      const pr = c.job(n)?.pr;
      return ev('merge-held', true, `werk: ${ref} needs you: its PR changes ${e.paths.join(', ')}, so werk leaves the merge to you${pr ? `: ${pr.url}` : ''}`);
    }
    case 'abandoned':
      return ev('given-up', true, `werk: ${ref} needs you: its ${e.stage}${e.reviewer ? ` (${e.reviewer})` : ''} gave no valid result twice: ${e.error}. Fix it, or werk drop ${ref}`);
    case 'transition':
      // An approval leaves the job in ready-to-merge: it is no second arrival there.
      if (e.event === 'approve') return undefined;
      switch (e.to) {
        case 'needs-human': {
          const answer = e.from === 'build' ? `Answer with: werk resume ${ref} --answer "<answer>"` : `Then: werk resume ${ref}`;
          return ev('needs-human', true, `werk: ${ref} needs you (${e.from}): ${e.reason ?? 'no reason given'}. ${answer}`);
        }
        case 'needs-info':
          return ev('needs-info', true, `werk: ${ref} needs you: intake asked on the issue: ${e.reason ?? 'see the issue'}. Answer ${files ? 'in the issue file' : 'on the issue'}, then ${files ? `werk issue move ${ref} ready` : 'move the card back to ready'}`);
        case 'spec-review':
          return ev('spec-review', true, `werk: ${ref} needs you: its spec waits for approval. Approve with ${files ? `werk issue move ${ref} approved` : 'the card in the approved column'}`);
        case 'ready-to-merge': {
          const job = c.job(n);
          const auto = c.config.merge.auto;
          const werkMerges = auto === 'always' || (auto === 'low-risk' && job?.intake?.risk === 'low');
          if (c.config.merge.via === 'local' && !werkMerges) return ev('ready-to-merge', true, `werk: ${ref} needs you: the reviewers approved. Approve with: werk approve ${ref}`);
          const pr = job?.pr ? ` ${job.pr.url}` : '';
          return werkMerges ? ev('ready-to-merge', false, `${ref} approved; werk merges the PR${pr} once CI passes`) : ev('ready-to-merge', true, `werk: ${ref} needs you: the reviewers approved; merge the PR${pr}`);
        }
        case 'done':
          return ev('done', false, `${ref} done`);
        case 'rejected':
          return ev('rejected', false, `${ref} rejected${e.reason ? `: ${e.reason}` : ''}`);
        default:
          return undefined;
      }
    default:
      return undefined;
  }
}

export function driverEvent(e: DriverLogEntry): WerkEvent {
  const needs = DRIVER_NEEDS_YOU.has(e.note);
  const what: Record<DriverNote, string> = {
    started: 'werk run started',
    paused: 'werk run paused: it claims nothing new',
    resumed: 'werk run resumed: it claims again',
    stopping: 'werk run stopping: it starts nothing more',
    stopped: 'werk run stopped',
    restarting: 'werk run restarting: werk changed on disk',
    'config-invalid': 'werk: the config does not load, so werk run keeps the last one',
    crashed: 'werk: werk run crashed',
  };
  return { at: e.at, kind: 'driver', needs_you: needs, text: `${what[e.note]}${e.detail ? `: ${e.detail}` : ''}${needs ? '. Fix it, then werk driver status' : ''}` };
}

/** Reads the complete lines appended to a file since the last read; a torn last line waits for the next. */
export class Tail {
  private offset: number;
  private rest = '';

  /** `fromEnd`: start at the file's current end, so only what is appended later is read. */
  constructor(
    readonly file: string,
    fromEnd: boolean,
  ) {
    this.offset = fromEnd && existsSync(file) ? fstatSize(file) : 0;
  }

  read(): string[] {
    if (!existsSync(this.file)) return [];
    const fd = openSync(this.file, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) this.offset = 0; // replaced
      if (size === this.offset) return [];
      const buf = Buffer.alloc(size - this.offset);
      readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = size;
      const text = this.rest + buf.toString('utf8');
      const lines = text.split('\n');
      this.rest = lines.pop()!;
      return lines.filter((l) => l.trim());
    } finally {
      closeSync(fd);
    }
  }
}

function fstatSize(file: string): number {
  const fd = openSync(file, 'r');
  try {
    return fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
}

/** The events of the journal and the driver log, oldest first, read through tails so a follower reads only what is new. */
export class EventReader {
  private readonly journal: Tail;
  private readonly driver: Tail;

  constructor(
    root: string,
    store: StateStore,
    private readonly context: () => EventContext,
    fromEnd: boolean,
  ) {
    this.journal = new Tail(join(root, '.werk', 'state', 'journal.jsonl'), fromEnd);
    this.driver = new Tail(driverLogFile(store), fromEnd);
  }

  read(): WerkEvent[] {
    const out: WerkEvent[] = [];
    const c = this.context();
    for (const line of this.journal.read()) {
      const e = parse<JournalEntry>(line);
      const ev = e && (e.issue !== undefined || e.routine !== undefined) ? journalEvent(e, c) : undefined;
      if (ev) out.push(ev);
    }
    for (const line of this.driver.read()) {
      const e = parse<DriverLogEntry>(line);
      if (e?.kind === 'driver') out.push(driverEvent(e));
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }
}

function parse<T>(line: string): T | undefined {
  try {
    return JSON.parse(line) as T;
  } catch {
    return undefined;
  }
}

/** One event as a line: `10:04  W-7 claimed: …`. */
export function eventLine(e: WerkEvent): string {
  const d = new Date(e.at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}  ${e.text}`;
}
