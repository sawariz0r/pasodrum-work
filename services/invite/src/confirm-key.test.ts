// Spec for the recovery-key store: a password session may upload the first key, and may replace it only by
// proving it still holds the stored key, or while this same device and session has a collectable email tap.
// Run: pnpm exec vitest run services/invite/src/confirm-key.test.ts
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import type { Mail } from './mail.ts';
import { matrixClient } from './matrix.ts';
import { keyFrom, seal, unseal } from './secret.ts';
import { openStore, type Store } from './store.ts';

const SERVER_NAME = 'pasodrum.test';
const WORKSPACE_ALIAS = `#workspace:${SERVER_NAME}`;
const WORKSPACE_ID = `!workspace:${SERVER_NAME}`;
const USER = `@kari_example.test:${SERVER_NAME}`;
const PASSWORD = 'placeholder-password';
const HELD = 'placeholder-recovery-key-held';
const ATTACKER = 'placeholder-recovery-key-attacker';
const RACED = 'placeholder-recovery-key-raced';
const HELD_ID = 'held-key';
const ATTACKER_ID = 'attacker-key';
const RACED_ID = 'raced-key';

type Membership = 'join' | 'leave' | 'absent';
type ReplyBody = Record<string, unknown>;
type SignedIn = { token: string; userId: string; deviceId: string };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text) as unknown);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function bearer(req: IncomingMessage): string | null {
  return req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? null;
}

/**
 * Homeserver stand-in for the endpoints matrix.ts actually calls.
 * Login and whoami follow the Client-Server spec (v1.16): a password login returns
 * access_token, user_id and device_id; whoami returns that user and device, or 401.
 */
async function startHomeserver(membership: Membership): Promise<{ url: string; close: () => Promise<void> }> {
  const accounts = new Map<string, { userId: string; password: string }>([
    [USER, { userId: USER, password: PASSWORD }],
    ['kari_example.test', { userId: USER, password: PASSWORD }],
  ]);
  const sessions = new Map<string, { userId: string; deviceId: string }>();
  const names = new Map<string, string>();

  const issue = (userId: string, deviceId: string, name: string) => {
    for (const [token, session] of sessions) {
      if (session.userId === userId && session.deviceId === deviceId) sessions.delete(token);
    }
    const token = randomBytes(32).toString('base64url');
    sessions.set(token, { userId, deviceId });
    names.set(`${userId}\0${deviceId}`, name);
    return token;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://homeserver');
    const path = decodeURIComponent(url.pathname);
    try {
      if (req.method === 'POST' && path === '/_matrix/client/v3/login') {
        const body = (await readBody(req)) as Record<string, unknown>;
        const identifier = body.identifier as { type?: unknown; user?: unknown } | undefined;
        const user = identifier?.type === 'm.id.user' && typeof identifier.user === 'string' ? identifier.user : '';
        const account = accounts.get(user);
        if (body.type !== 'm.login.password' || !account || body.password !== account.password) {
          return send(res, 403, { errcode: 'M_FORBIDDEN', error: 'Invalid username or password' });
        }
        const deviceId = typeof body.device_id === 'string' && body.device_id ? body.device_id : randomBytes(8).toString('hex');
        const name = typeof body.initial_device_display_name === 'string' ? body.initial_device_display_name : '';
        const token = issue(account.userId, deviceId, name);
        return send(res, 200, { user_id: account.userId, device_id: deviceId, access_token: token });
      }
      const token = bearer(req);
      const session = token ? sessions.get(token) : undefined;
      if (req.method === 'GET' && path === '/_matrix/client/v3/account/whoami') {
        if (!session) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Unrecognised access token.' });
        return send(res, 200, { user_id: session.userId, device_id: session.deviceId });
      }
      if (!session) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Unrecognised access token.' });
      if (req.method === 'GET' && path.startsWith('/_matrix/client/v3/directory/room/')) {
        return send(res, 200, { room_id: WORKSPACE_ID });
      }
      const member = path.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state\/m\.room\.member\/([^/]+)$/);
      if (req.method === 'GET' && member) {
        if (member[1] !== WORKSPACE_ID || member[2] !== session.userId || membership === 'absent') return send(res, 404, { errcode: 'M_NOT_FOUND' });
        return send(res, 200, { membership });
      }
      if (req.method === 'GET' && /^\/_matrix\/client\/v3\/rooms\/[^/]+\/state$/.test(path)) return send(res, 404, { errcode: 'M_NOT_FOUND' });
      const device = path.match(/^\/_matrix\/client\/v3\/devices\/([^/]+)$/);
      if (req.method === 'GET' && device) {
        const name = names.get(`${session.userId}\0${device[1]}`);
        if (!name) return send(res, 404, { errcode: 'M_NOT_FOUND' });
        return send(res, 200, { display_name: name });
      }
      return send(res, 404, { errcode: 'M_UNRECOGNIZED' });
    } catch {
      return send(res, 400, { errcode: 'M_BAD_JSON' });
    }
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, close: () => closeServer(server) };
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no port');
      resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

// The read is the check. A concurrent writer commits a different key before the handler returns that row,
// so a later unconditional upsert (or a second lookup that then writes) replaces a key the check did not authorize.
function watchConfirmKey(store: Store, onRead: (userId: string) => void): Store {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'confirmKey') {
        return (userId: string) => {
          const row = target.confirmKey(userId);
          onRead(userId);
          return row;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? (value as (...args: never[]) => unknown).bind(target) : value;
    },
  }) as Store;
}

async function boot(membership: Membership) {
  const dir = mkdtempSync(join(tmpdir(), 'confirm-key-'));
  const raw = openStore(join(dir, 'invites.db'));
  const secret = keyFrom(`${'placeholder-confirm-secret-'}xxxxxxxxxxxxxxxx`, 'pasodrum-confirm-keys/v1', 'CONFIRM_KEY_SECRET');
  const inviteKey = keyFrom(`${'placeholder-invite-secret-'}xxxxxxxxxxxxxxxxx`);
  let armed = false;
  const store = watchConfirmKey(raw, (userId) => {
    if (!armed) return;
    armed = false;
    raw.putConfirmKey(userId, seal(secret, RACED, userId), RACED_ID, 1);
  });
  raw.insert({
    code: 'confirmkeytestcode0001',
    email: 'kari@example.test',
    name: 'Kari',
    role: membership === 'leave' ? 'external' : 'client',
    userId: USER,
    spaceId: '!nord:pasodrum.test',
    spaceName: 'Nord',
    spaceKind: 'client',
    inviterId: `@ingrid:${SERVER_NAME}`,
    inviterName: 'Ingrid',
    team: [],
    rooms: [],
    locale: 'en',
    secret: null,
    createdTs: 1,
    expiresTs: 2,
    claimedTs: 1,
    revokedTs: null,
  });
  const homeserver = await startHomeserver(membership);
  let mailed: Mail | null = null;
  const app = createApp({
    cfg: {
      serverName: SERVER_NAME,
      publicUrl: 'http://127.0.0.1:5173',
      registrationToken: 'placeholder-registration-token',
      workspaceAlias: WORKSPACE_ALIAS,
      translate: null,
      translateDailyLimit: 0,
    },
    store,
    mx: matrixClient(homeserver.url),
    sendMail: async (mail) => {
      mailed = mail;
    },
    key: inviteKey,
    confirmKey: secret,
    now: () => 1_700_000_000_000,
  });
  const server = createServer(app);
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const world = {
    raw,
    secret,
    armRace: () => {
      armed = true;
    },
    async signIn(deviceName: string, deviceId?: string): Promise<SignedIn> {
      // Same request the web app sends (matrix/session.ts signIn).
      const res = await fetch(`${homeserver.url}/_matrix/client/v3/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: 'kari_example.test' },
          password: PASSWORD,
          initial_device_display_name: deviceName,
          ...(deviceId ? { device_id: deviceId } : {}),
        }),
      });
      const body = (await res.json()) as { user_id: string; device_id: string; access_token: string };
      if (!res.ok) throw new Error(`login ${res.status}`);
      return { token: body.access_token, userId: body.user_id, deviceId: body.device_id };
    },
    async call(token: string | null, method: string, path: string, body?: unknown) {
      const res = await fetch(base + path, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : {}) as ReplyBody };
    },
    mail: () => mailed,
    plaintext(): string | undefined {
      const row = raw.confirmKey(USER);
      return row ? unseal(secret, row.sealed, USER) : undefined;
    },
    keyId(): string | undefined {
      return raw.confirmKey(USER)?.keyId;
    },
  };
  closers.push(async () => {
    await closeServer(server);
    await homeserver.close();
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return world;
}

function putKey(world: Awaited<ReturnType<typeof boot>>, token: string, key: string, keyId: string, currentKey?: string) {
  return world.call(token, 'POST', '/api/invites/confirm/key', { key, keyId, ...(currentKey === undefined ? {} : { currentKey }) });
}

async function tap(world: Awaited<ReturnType<typeof boot>>, token: string) {
  const started = await world.call(token, 'POST', '/api/invites/confirm/start', { locale: 'en' });
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const code = world.mail()?.text.match(/\/confirm\/([A-Za-z0-9_-]{24})/)?.[1];
  expect(code).toBeTruthy();
  const tapped = await world.call(null, 'POST', `/api/invites/confirm/${code}`);
  expect(tapped.status, JSON.stringify(tapped.body)).toBe(200);
}

describe('recovery key replacement', () => {
  it('stores a first upload and releases that key after the email tap', async () => {
    const world = await boot('absent');
    const device = await world.signIn('Chrome on Mac');
    expect((await putKey(world, device.token, HELD, HELD_ID)).status).toBe(204);
    expect(world.plaintext()).toBe(HELD);
    await tap(world, device.token);
    expect(await world.call(device.token, 'POST', '/api/invites/confirm/collect')).toEqual({ status: 200, body: { key: HELD } });
  });

  it.each(['absent', 'leave'] as const)('a new password session (%s of the workspace) cannot replace the stored key', async (membership) => {
    const world = await boot(membership);
    const holder = await world.signIn('Chrome on Mac');
    expect((await putKey(world, holder.token, HELD, HELD_ID)).status).toBe(204);
    const attacker = await world.signIn('Safari on iPhone');
    const me = await world.call(attacker.token, 'GET', '/api/invites/confirm/me');
    expect(me.body.keyId).toBe(HELD_ID);
    const replaced = await putKey(world, attacker.token, ATTACKER, String(me.body.keyId));
    expect(world.plaintext()).toBe(HELD);
    expect(world.keyId()).toBe(HELD_ID);
    expect(replaced).toEqual({ status: 409, body: { error: 'not-confirmed' } });
    await tap(world, attacker.token);
    expect(await world.call(attacker.token, 'POST', '/api/invites/confirm/collect')).toEqual({ status: 200, body: { key: HELD } });
  });

  it('the session that stored the key cannot replace it without a tap or the current key', async () => {
    const world = await boot('absent');
    const device = await world.signIn('Chrome on Mac');
    expect((await putKey(world, device.token, HELD, HELD_ID)).status).toBe(204);
    const replaced = await putKey(world, device.token, ATTACKER, ATTACKER_ID);
    expect(world.plaintext()).toBe(HELD);
    expect(replaced).toEqual({ status: 409, body: { error: 'not-confirmed' } });
  });

  it('a new login that reuses the device id cannot replace the key', async () => {
    const world = await boot('absent');
    const device = await world.signIn('Chrome on Mac');
    expect((await putKey(world, device.token, HELD, HELD_ID)).status).toBe(204);
    const again = await world.signIn('Chrome on Mac', device.deviceId);
    expect(again.deviceId).toBe(device.deviceId);
    expect(again.token).not.toBe(device.token);
    const replaced = await putKey(world, again.token, ATTACKER, ATTACKER_ID);
    expect(world.plaintext()).toBe(HELD);
    expect(replaced).toEqual({ status: 409, body: { error: 'not-confirmed' } });
  });

  it('a tap on one device does not let another session replace the key', async () => {
    const world = await boot('absent');
    const holder = await world.signIn('Chrome on Mac');
    expect((await putKey(world, holder.token, HELD, HELD_ID)).status).toBe(204);
    const other = await world.signIn('Safari on iPhone');
    await tap(world, holder.token);
    const replaced = await putKey(world, other.token, ATTACKER, ATTACKER_ID);
    expect(world.plaintext()).toBe(HELD);
    expect(replaced).toEqual({ status: 409, body: { error: 'not-confirmed' } });
    expect(await world.call(holder.token, 'POST', '/api/invites/confirm/collect')).toEqual({ status: 200, body: { key: HELD } });
  });

  it('after the key is released, that session cannot replace it without the current key', async () => {
    const world = await boot('absent');
    const device = await world.signIn('Chrome on Mac');
    expect((await putKey(world, device.token, HELD, HELD_ID)).status).toBe(204);
    await tap(world, device.token);
    expect(await world.call(device.token, 'POST', '/api/invites/confirm/collect')).toEqual({ status: 200, body: { key: HELD } });
    const replaced = await putKey(world, device.token, ATTACKER, ATTACKER_ID);
    expect(world.plaintext()).toBe(HELD);
    expect(replaced).toEqual({ status: 409, body: { error: 'not-confirmed' } });
  });

  it('the device and session that just tapped can replace the key before it is released', async () => {
    const world = await boot('absent');
    const device = await world.signIn('Chrome on Mac');
    expect((await putKey(world, device.token, HELD, HELD_ID)).status).toBe(204);
    await tap(world, device.token);
    expect((await putKey(world, device.token, ATTACKER, ATTACKER_ID)).status).toBe(204);
    expect(world.plaintext()).toBe(ATTACKER);
    expect(await world.call(device.token, 'POST', '/api/invites/confirm/collect')).toEqual({ status: 200, body: { key: ATTACKER } });
  });

  it('presenting the current key allows a replacement, and a different value does not', async () => {
    const world = await boot('absent');
    const holder = await world.signIn('Chrome on Mac');
    expect((await putKey(world, holder.token, HELD, HELD_ID)).status).toBe(204);
    const other = await world.signIn('Safari on iPhone');
    const wrong = await putKey(world, other.token, ATTACKER, ATTACKER_ID, 'placeholder-recovery-key-wrong');
    expect(world.plaintext()).toBe(HELD);
    expect(wrong).toEqual({ status: 409, body: { error: 'not-confirmed' } });
    const right = await putKey(world, other.token, ATTACKER, ATTACKER_ID, HELD);
    expect(right.status).toBe(204);
    expect(world.plaintext()).toBe(ATTACKER);
  });

  it('a tapped session does not replace a key that changed after the check', async () => {
    const world = await boot('absent');
    const device = await world.signIn('Chrome on Mac');
    expect((await putKey(world, device.token, HELD, HELD_ID)).status).toBe(204);
    await tap(world, device.token);
    world.armRace();
    const replaced = await putKey(world, device.token, ATTACKER, ATTACKER_ID);
    expect(world.keyId()).toBe(RACED_ID);
    expect(world.plaintext()).toBe(RACED);
    expect(replaced).toEqual({ status: 409, body: { error: 'conflict' } });
  });

  it('proof of the key that was read does not replace a key that changed after the check', async () => {
    const world = await boot('absent');
    const holder = await world.signIn('Chrome on Mac');
    expect((await putKey(world, holder.token, HELD, HELD_ID)).status).toBe(204);
    const other = await world.signIn('Safari on iPhone');
    world.armRace();
    const replaced = await putKey(world, other.token, ATTACKER, ATTACKER_ID, HELD);
    expect(world.keyId()).toBe(RACED_ID);
    expect(world.plaintext()).toBe(RACED);
    expect(replaced).toEqual({ status: 409, body: { error: 'conflict' } });
  });

  it('a workspace member is refused and the held key is dropped', async () => {
    const world = await boot('join');
    world.raw.putConfirmKey(USER, seal(world.secret, HELD, USER), HELD_ID, 1);
    const device = await world.signIn('Chrome on Mac');
    expect(await putKey(world, device.token, ATTACKER, ATTACKER_ID)).toEqual({ status: 403, body: { error: 'staff' } });
    expect(world.raw.confirmKey(USER)).toBeUndefined();
  });
});
