// The allowlisting HTTP(S) proxy werk runs on the host for sandboxed containers: CONNECT to port 443 of an allowed host, nothing else.

import { appendNoFollow } from './exec.js';
import { connect as netConnect, createServer, isIP, type Server, type Socket } from 'node:net';

export interface Proxy {
  port: number;
  close(): Promise<void>;
}

export interface ProxyOptions {
  /** The network's gateway IP the proxy listens on. */
  host: string;
  /** IPv4 CIDR of the network; peers outside it are closed at once. */
  subnet: string;
  allow: string[];
  /** File each decision is appended to. */
  log: string;
  /** Opens the upstream connection; `net.connect` unless a test redirects it. */
  connect?: (port: number, host: string) => Socket;
}

/** Dot-joined labels of letters, digits and inner dashes: nothing getaddrinfo or `net.connect` could read as anything else. */
const DNS_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** `host` lowercased without a trailing dot, as the allowlist sees it. */
const normalise = (host: string): string => host.toLowerCase().replace(/\.$/, '');

/** Whether `host:port` may be reached: port 443 and an exact or `*.suffix` match; an IP literal never. */
export function allowed(host: string, port: number, list: string[]): boolean {
  if (port !== 443) return false;
  const h = normalise(host);
  if (!DNS_NAME.test(h) || isIP(h) !== 0 || /^\d+$/.test(h.slice(h.lastIndexOf('.') + 1))) return false;
  return list.some((entry) => (entry.startsWith('*.') ? h.endsWith(entry.slice(1)) && h.length > entry.length - 1 : h === entry));
}

const ipv4 = (ip: string): number | null => {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0]! << 24) | (p[1]! << 16) | (p[2]! << 8) | p[3]!) >>> 0;
};

/** Whether a peer address (an IPv4-mapped IPv6 one normalised) lies in an IPv4 CIDR. */
export function inSubnet(addr: string | undefined, cidr: string): boolean {
  if (!addr) return false;
  const [base, bits = '32'] = cidr.split('/');
  const a = ipv4(addr.replace(/^::ffff:/i, ''));
  const b = ipv4(base!);
  const n = Number(bits);
  if (a === null || b === null || !Number.isInteger(n) || n < 0 || n > 32) return false;
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
  return (a & mask) === (b & mask);
}

const HEAD_LIMIT = 16 * 1024;

/** Listens on the gateway IP, which can appear a moment after the container starts: EADDRNOTAVAIL is retried for 5 s. */
export async function startProxy(o: ProxyOptions): Promise<Proxy> {
  const upstream = o.connect ?? ((port, host) => netConnect(port, host));
  const record = (verdict: 'allow' | 'deny', host: string, port: number): void => {
    try {
      // The host is the client's text: only characters that cannot forge a line or a shell construct reach the log.
      appendNoFollow(o.log, `${new Date().toISOString()} ${verdict} ${host.replace(/[^a-z0-9.*_-]/g, '?').slice(0, 253)}:${port}\n`);
    } catch {
      // a log that cannot be written never breaks the proxy
    }
  };
  const sockets = new Set<Socket>();

  const answer = (c: Socket, status: string): void => {
    c.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  const serve = (c: Socket): void => {
    if (!inSubnet(c.remoteAddress, o.subnet)) {
      c.destroy();
      return;
    }
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
    c.on('error', () => c.destroy());
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > HEAD_LIMIT) {
          c.off('data', onData);
          answer(c, '403 Forbidden');
        }
        return;
      }
      c.off('data', onData);
      c.pause();
      const line = head.subarray(0, end).toString('latin1').split('\r\n')[0]!;
      const rest = head.subarray(end + 4);
      const m = /^CONNECT (\S+) HTTP\/1\.[01]$/.exec(line);
      if (!m) {
        record('deny', line.split(' ')[1] ?? '-', 0);
        answer(c, '403 Forbidden');
        return;
      }
      const target = m[1]!;
      const i = target.lastIndexOf(':');
      const host = i < 0 ? target : target.slice(0, i);
      const port = i < 0 ? NaN : Number(target.slice(i + 1));
      const shown = normalise(host);
      if (!Number.isInteger(port) || !allowed(host, port, o.allow)) {
        record('deny', shown, Number.isInteger(port) ? port : 0);
        answer(c, '403 Forbidden');
        return;
      }
      record('allow', shown, port);
      let up: Socket;
      try {
        up = upstream(port, shown);
      } catch {
        answer(c, '502 Bad Gateway');
        return;
      }
      sockets.add(up);
      up.on('close', () => sockets.delete(up));
      c.on('close', () => up.destroy());
      up.on('close', () => c.destroy());
      let connected = false;
      up.on('error', () => {
        if (connected) c.destroy();
        else answer(c, '502 Bad Gateway');
        up.destroy();
      });
      up.once('connect', () => {
        connected = true;
        c.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) up.write(rest);
        c.pipe(up);
        up.pipe(c);
        c.resume();
      });
    };
    c.on('data', onData);
  };

  const server: Server = createServer(serve);
  const listen = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const fail = (e: Error): void => reject(e);
      server.once('error', fail);
      server.listen(0, o.host, () => {
        server.off('error', fail);
        resolve();
      });
    });
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      await listen();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRNOTAVAIL' || Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const port = (server.address() as { port: number }).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
