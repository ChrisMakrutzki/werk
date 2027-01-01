// The retry of transient network errors of gh calls: the predicate, and the retrying run against a stub program.

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ExecError, GH_RETRY_DELAYS_MS, runRetried, transientError } from '../src/exec.js';

describe('transientError', () => {
  const cases: [string, 'not-sent' | 'maybe-sent' | null][] = [
    ['Post "https://api.github.com/graphql": dial tcp 140.82.121.6:443: i/o timeout', 'not-sent'],
    ['Get "https://api.github.com/x": dial tcp 140.82.121.6:443: connect: connection refused', 'not-sent'],
    ['dial tcp: lookup api.github.com: no such host', 'not-sent'],
    ['net/http: TLS handshake timeout', 'not-sent'],
    ['dial tcp 1.2.3.4:443: connect: network is unreachable', 'not-sent'],
    ['read tcp 10.0.0.2:5555->140.82.121.6:443: read: connection reset by peer', 'maybe-sent'],
    ['Post "https://api.github.com/graphql": unexpected EOF', 'maybe-sent'],
    ['read tcp 10.0.0.2:5555->140.82.121.6:443: i/o timeout', 'maybe-sent'],
    ['context deadline exceeded', 'maybe-sent'],
    ['net/http: request canceled (Client.Timeout exceeded while awaiting headers)', 'maybe-sent'],
    ['HTTP 502: Bad Gateway (https://api.github.com/graphql)', 'maybe-sent'],
    ['non-200 OK status code: 503 Service Unavailable body: ""', 'maybe-sent'],
    ['HTTP 404: Not Found (https://api.github.com/repos/a/b)', null],
    ['HTTP 401: Bad credentials (https://api.github.com/graphql)', null],
    ["no checks reported on the 'x' branch", null],
    ['', null],
  ];
  for (const [stderr, kind] of cases) it(`${JSON.stringify(stderr)} is ${kind}`, () => assert.equal(transientError(stderr), kind));

  it('waits 1 s, then 3 s, in production', () => assert.deepEqual([...GH_RETRY_DELAYS_MS], [1000, 3000]));
});

describe('runRetried', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'werk-exec-'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  /** A program that counts its calls and, for the first `failFor` calls, writes `stderr` and exits 1; later it prints ok. Returns its path and the call count. */
  function stub(name: string, stderr: string, failFor: number) {
    const count = join(dir, `${name}.count`);
    const bin = join(dir, name);
    writeFileSync(bin, `#!/bin/sh\necho x >> '${count}'\nn=$(wc -l < '${count}')\nif [ "$n" -le ${failFor} ]; then echo '${stderr}' >&2; exit 1; fi\necho ok\n`);
    chmodSync(bin, 0o755);
    return { bin, calls: () => readFileSync(count, 'utf8').split('\n').filter(Boolean).length };
  }
  const retry = (repeatable: boolean) => ({ delaysMs: [0, 0], repeatable });

  it('runs again after a network error and resolves', async () => {
    const s = stub('once', 'dial tcp 1.2.3.4:443: i/o timeout', 1);
    assert.equal((await runRetried(s.bin, [], { retry: retry(true) })).trim(), 'ok');
    assert.equal(s.calls(), 2);
  });

  it('throws the last attempt\'s ExecError after 3 runs', async () => {
    const s = stub('always', 'connection reset by peer', 99);
    await assert.rejects(runRetried(s.bin, [], { retry: retry(true) }), (e: unknown) => e instanceof ExecError && e.stderr.trim() === 'connection reset by peer' && e.code === 1);
    assert.equal(s.calls(), 3);
  });

  it('does not retry an error that is not a network error', async () => {
    const s = stub('notfound', 'HTTP 404: Not Found', 99);
    await assert.rejects(runRetried(s.bin, [], { retry: retry(true) }), ExecError);
    assert.equal(s.calls(), 1);
  });

  it('does not repeat a create call on an error that may have been sent', async () => {
    const s = stub('create-reset', 'connection reset by peer', 1);
    await assert.rejects(runRetried(s.bin, [], { retry: retry(false) }), ExecError);
    assert.equal(s.calls(), 1);
  });

  it('repeats a create call on an error that shows nothing was sent', async () => {
    const s = stub('create-dial', 'dial tcp 1.2.3.4:443: i/o timeout', 1);
    assert.equal((await runRetried(s.bin, [], { retry: retry(false) })).trim(), 'ok');
    assert.equal(s.calls(), 2);
  });
});
