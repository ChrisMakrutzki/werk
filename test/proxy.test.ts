// The allowlisting proxy: the pure matcher, then a live proxy on loopback with upstream connections redirected to a local server.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, connect, Socket, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { allowed, inSubnet, startProxy, type Proxy } from '../src/proxy.js';

describe('allowed', () => {
  const list = ['api.anthropic.com', '*.githubusercontent.com'];
  it('matches an exact name', () => {
    assert.equal(allowed('api.anthropic.com', 443, list), true);
    assert.equal(allowed('x.api.anthropic.com', 443, list), false);
    assert.equal(allowed('anthropic.com', 443, list), false);
  });
  it('matches a *. entry on subdomains only, not on the bare name', () => {
    assert.equal(allowed('raw.githubusercontent.com', 443, list), true);
    assert.equal(allowed('a.b.githubusercontent.com', 443, list), true);
    assert.equal(allowed('githubusercontent.com', 443, list), false);
    assert.equal(allowed('evilgithubusercontent.com', 443, list), false);
  });
  it('lowercases and drops a trailing dot', () => {
    assert.equal(allowed('API.Anthropic.COM.', 443, list), true);
    assert.equal(allowed('Raw.GithubUserContent.com.', 443, list), true);
  });
  it('denies IP literals, even when listed, and bracketed IPv6', () => {
    assert.equal(allowed('1.1.1.1', 443, ['1.1.1.1']), false);
    assert.equal(allowed('[::1]', 443, ['[::1]']), false);
    assert.equal(allowed('::1', 443, ['::1']), false);
  });
  it('denies any port but 443', () => {
    assert.equal(allowed('api.anthropic.com', 80, list), false);
    assert.equal(allowed('api.anthropic.com', 8443, list), false);
  });
  it('denies hosts that are not plain DNS names: NUL, spaces, numeric shorthand', () => {
    const wild = ['*.githubusercontent.com', '*.1', '*.0.1'];
    assert.equal(allowed('a\u0000.githubusercontent.com', 443, wild), false);
    assert.equal(allowed('a b.githubusercontent.com', 443, wild), false);
    assert.equal(allowed('127.1', 443, wild), false);
    assert.equal(allowed('x.0.1', 443, wild), false);
    assert.equal(allowed('2130706433', 443, ['2130706433']), false);
    assert.equal(allowed('-a.githubusercontent.com', 443, wild), false);
  });
});

describe('inSubnet', () => {
  it('checks an IPv4 CIDR, with IPv4-mapped peers normalised', () => {
    assert.equal(inSubnet('192.168.128.5', '192.168.128.0/24'), true);
    assert.equal(inSubnet('::ffff:192.168.128.5', '192.168.128.0/24'), true);
    assert.equal(inSubnet('192.168.129.5', '192.168.128.0/24'), false);
    assert.equal(inSubnet('::1', '127.0.0.0/8'), false);
    assert.equal(inSubnet(undefined, '127.0.0.0/8'), false);
  });
});

describe('startProxy', () => {
  let dir: string;
  let log: string;
  let echo: Server;
  let echoPort: number;
  let proxy: Proxy | undefined;
  const sockets: Socket[] = [];
  const open = (): Socket => {
    const s = connect(proxy!.port, '127.0.0.1');
    sockets.push(s);
    return s;
  };
  /** Sends a request head and resolves everything the proxy answers before it closes (or after `ms`). */
  const ask = (head: string, ms = 1000): Promise<string> =>
    new Promise((resolve) => {
      const s = open();
      let out = '';
      s.on('data', (d) => (out += d));
      s.on('close', () => resolve(out));
      s.on('error', () => resolve(out));
      s.write(head);
      setTimeout(() => resolve(out), ms).unref();
    });
  const start = async (o: { subnet?: string; connect?: (port: number, host: string) => Socket } = {}): Promise<Proxy> =>
    (proxy = await startProxy({ host: '127.0.0.1', subnet: o.subnet ?? '127.0.0.0/8', allow: ['api.anthropic.com'], log, connect: o.connect ?? (() => connect(echoPort, '127.0.0.1')) }));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'werk-proxy-'));
    log = join(dir, 'proxy.log');
    echo = createServer((c) => c.on('data', (d) => c.write(d)).on('error', () => {}));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
    echoPort = (echo.address() as { port: number }).port;
  });
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy();
    await proxy?.close();
    proxy = undefined;
    await new Promise<void>((r) => echo.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('tunnels an allowed CONNECT: 200, then bytes both ways', async () => {
    await start();
    const s = open();
    let got = '';
    s.on('data', (d) => (got += d));
    s.write('CONNECT API.Anthropic.com.:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
    await until(() => got.includes('\r\n\r\n'));
    assert.match(got, /^HTTP\/1\.1 200 Connection Established\r\n/);
    got = '';
    s.write('ping');
    await until(() => got === 'ping');
    assert.equal(got, 'ping');
  });

  it('answers 403 and closes for a host, a port or a method that is not allowed', async () => {
    await start();
    for (const head of ['CONNECT evil.example:443 HTTP/1.1\r\n\r\n', 'CONNECT api.anthropic.com:80 HTTP/1.1\r\n\r\n', 'CONNECT 1.1.1.1:443 HTTP/1.1\r\n\r\n', 'GET http://api.anthropic.com/ HTTP/1.1\r\nHost: api.anthropic.com\r\n\r\n']) {
      assert.match(await ask(head), /^HTTP\/1\.1 403 Forbidden\r\n/, head);
    }
  });

  it('answers 403 to a NUL host and a numeric shorthand, without crashing', async () => {
    await start({ connect: () => { throw new Error('must not be called'); } });
    assert.match(await ask('CONNECT a\u0000.api.anthropic.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403/);
    assert.match(await ask('CONNECT 127.1:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403/);
  });

  it('answers 502 when opening the upstream throws', async () => {
    await start({ connect: () => { throw new Error('bad'); } });
    assert.match(await ask('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 502/);
  });

  it('destroys the upstream when the client leaves before it connects', async () => {
    let up: Socket | undefined;
    await start({ connect: () => (up = new Socket()) });
    const s = open();
    s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n');
    await until(() => up !== undefined);
    s.destroy();
    await until(() => up!.destroyed);
    assert.equal(up!.destroyed, true);
  });

  it('answers 502 when the upstream connection fails', async () => {
    await start({ connect: () => connect(1, '127.0.0.1') });
    assert.match(await ask('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 502 Bad Gateway\r\n/);
  });

  it('logs every decision to proxy.log', async () => {
    await start();
    await ask('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n', 200);
    await ask('CONNECT evil.example:443 HTTP/1.1\r\n\r\n');
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^\d{4}-\d\d-\d\dT[\d:.]+Z allow api\.anthropic\.com:443$/);
    assert.match(lines[1]!, /^\d{4}-\d\d-\d\dT[\d:.]+Z deny evil\.example:443$/);
  });

  it('logs only safe characters of a client-chosen host, never a forged line', async () => {
    await start();
    await ask('GET http://a$(id)\nfake allow x:443 HTTP/1.1\r\n\r\n');
    await ask('CONNECT $(id)`x`:443 HTTP/1.1\r\n\r\n');
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2, lines.join('|'));
    for (const l of lines) assert.match(l, /^\S+ deny [a-z0-9.*_?-]+:\d+$/);
  });

  it('does not write through a symlinked proxy.log', async () => {
    const target = join(dir, 'host-file');
    writeFileSync(target, 'untouched\n');
    symlinkSync(target, log);
    await start();
    assert.match(await ask('CONNECT evil.example:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403/);
    assert.equal(readFileSync(target, 'utf8'), 'untouched\n');
  });

  it('keeps serving when the log cannot be written', async () => {
    proxy = await startProxy({ host: '127.0.0.1', subnet: '127.0.0.0/8', allow: ['api.anthropic.com'], log: join(dir, 'missing', 'proxy.log'), connect: () => connect(echoPort, '127.0.0.1') });
    assert.match(await ask('CONNECT evil.example:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403/);
    assert.ok(!existsSync(join(dir, 'missing')));
  });

  it('closes a peer outside the subnet without a response', async () => {
    await start({ subnet: '10.0.0.0/8' });
    assert.equal(await ask('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n'), '');
    assert.ok(!existsSync(log));
  });

  it('rejects when the address is never available', async () => {
    const t = Date.now();
    await assert.rejects(startProxy({ host: '203.0.113.9', subnet: '203.0.113.0/24', allow: [], log }), (e: NodeJS.ErrnoException) => e.code === 'EADDRNOTAVAIL');
    assert.ok(Date.now() - t >= 4900, 'retried for about 5 s');
  });

  it('close() frees the port and drops open tunnels', async () => {
    const p = await start();
    const s = open();
    s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n');
    await new Promise((r) => s.once('data', r));
    const closed = new Promise((r) => s.on('close', r));
    await p.close();
    proxy = undefined;
    await closed;
    await assert.rejects(new Promise((_, rej) => connect(p.port, '127.0.0.1').on('error', rej)));
  });
});

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
}
