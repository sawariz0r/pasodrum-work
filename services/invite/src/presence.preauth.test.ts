// Anonymous presence upgrades must share the per-address HTTP budget and must not
// leave more than MAX_UNAUTHENTICATED sockets waiting for a token. These tests
// fail while every such upgrade is handed to the WebSocket server.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type Config } from './app.ts';
import type { Matrix } from './matrix.ts';
import { keyFrom } from './secret.ts';
import { openStore } from './store.ts';

/** Same budget as `limit(\`ip:${ip}\`, 300, MINUTE)` on ordinary invite routes. */
const PER_ADDRESS_PER_MINUTE = 300;
/**
 * Sockets that have not presented a token. Above this, the upgrade must be
 * closed before the WebSocket handshake (no 101), for one address and for
 * several addresses together.
 */
const MAX_UNAUTHENTICATED = 64;
const UPGRADE_MS = 2_000;
const ADDRESS_A = '203.0.113.10';
const ADDRESS_B = '203.0.113.11';

type Calls = { whoami: number; membership: number };
type Opened = { kind: 'open'; status: number; socket: Socket };
type Refused = { kind: 'refused'; status: number | null };
type Hung = { kind: 'hung' };
type UpgradeResult = Opened | Refused | Hung;

const placeholderKey = 'x'.repeat(32);

function matrix(calls: Calls): Matrix {
  const impl = {
    async whoami(token: string) {
      calls.whoami += 1;
      return token === 'placeholder-token' ? '@person:example.test' : null;
    },
    async membership() {
      calls.membership += 1;
      return 'join';
    },
  };
  return new Proxy(impl, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      return () => Promise.reject(new Error(`matrix.${String(prop)}`));
    },
  }) as unknown as Matrix;
}

function harness() {
  const calls: Calls = { whoami: 0, membership: 0 };
  const held: Socket[] = [];
  let dir = '';
  const cfg: Config = {
    serverName: 'example.test',
    publicUrl: 'https://example.test',
    registrationToken: placeholderKey,
    workspaceAlias: '#workspace:example.test',
    translate: null,
    translateDailyLimit: 0,
  };
  const started = (async () => {
    dir = await mkdtemp(join(tmpdir(), 'presence-preauth-'));
    const store = openStore(join(dir, 'invites.db'));
    const app = createApp({
      cfg,
      store,
      mx: matrix(calls),
      sendMail: async () => {},
      key: keyFrom(placeholderKey),
      confirmKey: keyFrom(placeholderKey, 'pasodrum-confirm-keys/v1', 'CONFIRM_KEY_SECRET'),
    });
    // Same wiring as services/invite/src/index.ts: the HTTP server accepts the
    // TCP connection, then this listener is the only gate before the relay.
    const server = createServer(app);
    server.on('upgrade', (req, socket, head) => {
      if (!app.upgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return {
      port,
      async stop() {
        for (const socket of held) socket.destroy();
        app.closeSockets();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
        store.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  })();

  return {
    calls,
    hold(socket: Socket) {
      socket.on('error', () => {});
      held.push(socket);
      return socket;
    },
    async port() {
      return (await started).port;
    },
    async stop() {
      await (await started).stop();
    },
  };
}

let active: ReturnType<typeof harness> | null = null;
afterEach(async () => {
  const current = active;
  active = null;
  await current?.stop();
});

function upgrade(port: number, path: string, forwardedFor?: string): Promise<UpgradeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: UpgradeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ kind: 'hung' }), UPGRADE_MS);
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
      },
    });
    req.on('upgrade', (res: IncomingMessage, socket) => finish({ kind: 'open', status: res.statusCode ?? 0, socket }));
    req.on('response', (res) => {
      res.resume();
      res.on('end', () => finish({ kind: 'refused', status: res.statusCode ?? null }));
    });
    req.on('error', () => finish({ kind: 'refused', status: null }));
    req.end();
  });
}

function presencePath(i: number): string {
  if (i % 3 === 0) return `/api/presence/%21flood-${i}`;
  if (i % 3 === 1) return `/api/presence/!flood-${i}?n=${i}`;
  return `/api/presence/!flood-${i}`;
}

async function openMany(port: number, count: number, forwardedFor?: string, pathAt: (i: number) => string = presencePath) {
  const results = await Promise.all(Array.from({ length: count }, (_, i) => upgrade(port, pathAt(i), forwardedFor)));
  return results;
}

function openedSockets(results: UpgradeResult[], hold: (socket: Socket) => Socket): Socket[] {
  expect(results.some((result) => result.kind === 'hung')).toBe(false);
  const sockets: Socket[] = [];
  for (const result of results) {
    if (result.kind === 'open') {
      expect(result.status).toBe(101);
      sockets.push(hold(result.socket));
    }
  }
  return sockets;
}

function httpStatus(port: number, path: string, forwardedFor?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function clientText(text: string): Buffer {
  const payload = Buffer.from(text);
  if (payload.length >= 126) throw new Error('frame too long');
  const mask = randomBytes(4);
  const frame = Buffer.alloc(6 + payload.length);
  frame[0] = 0x81;
  frame[1] = 0x80 | payload.length;
  mask.copy(frame, 2);
  for (let i = 0; i < payload.length; i++) frame[6 + i] = payload[i]! ^ mask[i & 3]!;
  return frame;
}

function closeFrame(socket: Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => reject(new Error('no close frame')), 13_000);
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const all = Buffer.concat(chunks);
      if (all.length < 4 || all[0] !== 0x88) return;
      clearTimeout(timer);
      socket.off('data', onData);
      resolve(all);
    };
    socket.on('data', onData);
  });
}

function readText(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => finish(new Error('no text frame')), UPGRADE_MS);
    const finish = (err: Error | null, value?: string) => {
      clearTimeout(timer);
      socket.off('data', onData);
      if (err) reject(err);
      else resolve(value ?? '');
    };
    const onData = (buf: Buffer) => {
      chunks.push(buf);
      const all = Buffer.concat(chunks);
      if (all.length < 2) return;
      const length = all[1]! & 0x7f;
      if ((all[1]! & 0x80) !== 0 || length >= 126) return finish(new Error('unexpected frame'));
      if (all.length < 2 + length) return;
      if ((all[0]! & 0x0f) !== 0x1) return finish(new Error('not a text frame'));
      finish(null, all.subarray(2, 2 + length).toString('utf8'));
    };
    socket.on('data', onData);
  });
}

describe('presence upgrades before a token', () => {
  it('completes a handshake for one signed-in tab', async () => {
    active = harness();
    const port = await active.port();
    const result = await upgrade(port, '/api/presence/!room');
    expect(result.kind).toBe('open');
    if (result.kind !== 'open') return;
    const socket = active.hold(result.socket);
    const incoming = readText(socket);
    socket.write(clientText(JSON.stringify({ token: 'placeholder-token' })));
    expect(JSON.parse(await incoming)).toMatchObject({ ready: true });
    expect(active.calls).toEqual({ whoami: 1, membership: 1 });
  });

  it('keeps one socket that never sends a token until the sign-in timer closes it', async () => {
    active = harness();
    const port = await active.port();
    const openedAt = Date.now();
    const result = await upgrade(port, '/api/presence/%21room');
    expect(result.kind).toBe('open');
    if (result.kind !== 'open') return;
    expect(result.status).toBe(101);
    const socket = active.hold(result.socket);
    const frame = await closeFrame(socket);
    const held = Date.now() - openedAt;
    expect(held).toBeGreaterThanOrEqual(9_000);
    expect(held).toBeLessThan(13_000);
    expect(frame[0]).toBe(0x88);
    expect(frame.readUInt16BE(2)).toBe(4401);
    // The close frame starts the handshake. Until the caller answers it, the
    // underlying socket is still the relay's, so the caller can keep the descriptor.
    expect(socket.destroyed).toBe(false);
    expect(active.calls).toEqual({ whoami: 0, membership: 0 });
  }, 20_000);

  it('does not complete a handshake past the unauthenticated cap from one address', async () => {
    active = harness();
    const port = await active.port();
    const burst = MAX_UNAUTHENTICATED + 16;
    const results = await openMany(port, burst);
    const sockets = openedSockets(results, active.hold);
    expect(sockets.length).toBeGreaterThan(0);
    expect(sockets.length).toBeLessThanOrEqual(MAX_UNAUTHENTICATED);
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (const socket of sockets) expect(socket.destroyed).toBe(false);
    expect(active.calls).toEqual({ whoami: 0, membership: 0 });
  });

  it('does not complete a handshake past the unauthenticated cap across addresses', async () => {
    active = harness();
    const port = await active.port();
    const each = MAX_UNAUTHENTICATED - 24;
    const [fromA, fromB] = await Promise.all([
      openMany(port, each, ADDRESS_A),
      openMany(port, each, ADDRESS_B),
    ]);
    const sockets = openedSockets([...fromA, ...fromB], active.hold);
    expect(sockets.length).toBeGreaterThan(0);
    expect(sockets.length).toBeLessThanOrEqual(MAX_UNAUTHENTICATED);
    expect(active.calls).toEqual({ whoami: 0, membership: 0 });
  });

  it('counts an accepted presence upgrade against that address HTTP budget', async () => {
    active = harness();
    const port = await active.port();
    const result = await upgrade(port, '/api/presence/!room', ADDRESS_A);
    expect(result.kind).toBe('open');
    if (result.kind !== 'open') return;
    active.hold(result.socket);
    for (let i = 0; i < PER_ADDRESS_PER_MINUTE - 1; i++) {
      expect(await httpStatus(port, '/api/no-such', ADDRESS_A)).toBe(404);
    }
    expect(await httpStatus(port, '/api/no-such', ADDRESS_A)).toBe(429);
    expect(await httpStatus(port, '/api/no-such', ADDRESS_B)).toBe(404);
    expect(active.calls).toEqual({ whoami: 0, membership: 0 });
  }, 20_000);

  it('refuses the presence upgrade once that address HTTP budget is spent', async () => {
    active = harness();
    const port = await active.port();
    for (let i = 0; i < PER_ADDRESS_PER_MINUTE; i++) {
      expect(await httpStatus(port, '/api/no-such', ADDRESS_A)).toBe(404);
    }
    const blocked = await upgrade(port, '/api/presence/!room?n=1', ADDRESS_A);
    expect(blocked.kind).not.toBe('open');
    expect(blocked.kind).not.toBe('hung');
    const other = await upgrade(port, '/api/presence/!room', ADDRESS_B);
    expect(other.kind).toBe('open');
    if (other.kind === 'open') {
      expect(other.status).toBe(101);
      active.hold(other.socket);
    }
    expect(active.calls).toEqual({ whoami: 0, membership: 0 });
  }, 20_000);
});
