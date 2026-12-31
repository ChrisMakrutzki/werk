// `werk logs`: the readable live log `werk run` or `werk agent` writes for a model agent (`.werk/state/live/<n>/<key>.log`), once or followed.

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { type Ctx, UsageError } from './engine.js';
import { clean } from './stream.js';
import { actionKey, runningActions } from './journal.js';
import { entrySubject, isRoutine, subjectKey, type Subject, subjectLabel } from './subject.js';
import { logKey } from './views/model.js';

const POLL_MS = 500;
/** At most this much is read at a time, and an unfinished line is held up to it: a log a container planted may be any size. */
const CHUNK = 1024 * 1024;

const safe = (text: string): string => text.split('\n').map(clean).join('\n');

/** The key a `--stage` names: `intake`, `spec`, `build` or `review.<reviewer>`, where the reviewer is configured. */
export function parseStageKey(ctx: Ctx, raw: string): { stage: 'intake' | 'spec' | 'build' | 'review'; reviewer?: string } {
  if (raw === 'intake' || raw === 'spec' || raw === 'build') return { stage: raw };
  const reviewer = raw.startsWith('review.') ? raw.slice('review.'.length) : undefined;
  if (reviewer !== undefined && ctx.config.reviewers.some((r) => r.name === reviewer)) return { stage: 'review', reviewer };
  const valid = ['intake', 'spec', 'build', ...ctx.config.reviewers.map((r) => `review.${r.name}`)];
  throw new UsageError(`unknown stage "${raw}"; use one of: ${valid.join(', ')}`);
}

/** Reads a regular file from `from` on; null when it is absent. */
function readFrom(path: string, from: number): { text: Buffer; size: number } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new UsageError(`${path} is not a regular file`);
    const size = st.size;
    if (size < from) from = 0;
    const buf = Buffer.alloc(Math.min(size - from, CHUNK));
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    return { text: buf.subarray(0, got), size: from + got };
  } finally {
    closeSync(fd);
  }
}

export async function logs(ctx: Ctx, subject: Subject, opts: { stage?: string; follow: boolean }, signals: NodeJS.EventEmitter = process): Promise<number> {
  let target: { stage: 'intake' | 'spec' | 'build' | 'review' | 'routine'; reviewer?: string };
  const key = subjectKey(subject);
  if (opts.stage !== undefined && isRoutine(subject)) throw new UsageError('--stage only applies to an issue; a routine has one agent');
  if (opts.stage !== undefined) target = parseStageKey(ctx, opts.stage);
  else {
    const last = ctx.journal
      .read()
      .findLast((e) => subjectKey(entrySubject(e)) === key && e.kind === 'started' && e.stage !== 'gate' && !(e.stage === 'review' && ctx.config.reviewers.find((r) => r.name === e.reviewer)?.check !== undefined));
    if (!last || last.kind !== 'started') throw new UsageError(`no agent has run for ${subjectLabel(subject, ctx.config.source)}`);
    target = { stage: last.stage as 'intake' | 'spec' | 'build' | 'review' | 'routine', ...(last.reviewer ? { reviewer: last.reviewer } : {}) };
  }
  const path = ctx.store.liveLogFile(subject, logKey(target.stage, target.reviewer));
  const running = (): boolean => runningActions(ctx.journal.read()).has(actionKey(subject, target.stage, target.reviewer));

  let offset = 0;
  let partial = '';
  const print = (): boolean => {
    for (let first = true; ; first = false) {
      const r = readFrom(path, offset);
      if (!r) return !first;
      const grew = r.size > offset;
      offset = r.size;
      const text = partial + r.text.toString('utf8');
      const cut = text.lastIndexOf('\n') + 1;
      partial = text.slice(cut, cut + CHUNK);
      if (cut) process.stdout.write(safe(text.slice(0, cut)));
      if (!grew || r.text.length < CHUNK) return true;
    }
  };

  const first = print();
  if (!first && !running()) throw new UsageError(`no live log at ${path}; werk run writes one for model profiles`);
  if (!opts.follow) {
    if (partial) process.stdout.write(`${safe(partial)}\n`);
    return 0;
  }
  let interrupted = false;
  let wake = (): void => {};
  const onInt = (): void => {
    interrupted = true;
    wake();
  };
  signals.on('SIGINT', onInt);
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, POLL_MS);
      });
      clearTimeout(timer);
      if (interrupted) return 0;
      // The journal is read first: what the agent wrote before it ended is still printed.
      const was = running();
      print();
      if (!was) break;
    }
    if (partial) process.stdout.write(`${safe(partial)}\n`);
    return 0;
  } finally {
    signals.off('SIGINT', onInt);
  }
}
