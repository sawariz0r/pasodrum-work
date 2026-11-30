import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { localpartFor, localpartOf, newCode } from './ids.ts';
import type { Matrix } from './matrix.ts';
import { matrixClient } from './matrix.ts';
import { keyFrom, seal } from './secret.ts';
import { openStore, type Invite, type Store } from './store.ts';

const SERVER = 'pasodrum.test';
const ADMIN = `@admin:${SERVER}`;
const WORKSPACE = `!workspace:${SERVER}`;
const GENERAL = `!general:${SERVER}`;
const CLIENT_SPACE = `!client:${SERVER}`;
const ALIAS = `#workspace:${SERVER}`;
const TEMP = 'placeholder-temporary-password';
const ATTACKER = 'placeholder-attacker-password';
const NOW = 1_700_000_000_000;
const KEY = keyFrom('placeholder-invite-secret-value-x');

type Json = Record<string, unknown>;
type Membership = 'join' | 'invite';
type Person = { membership: Membership; power: number; name: string };

/**
 * Stand-in for Continuwuity v26.9.4 (the `continuwuity:latest` line in deploy/docker-compose.yml;
 * latest public release of that image). Password change follows
 * src/api/client/account/mod.rs change_password_route: UIAA password auth, then set_password.
 * The pause sits after authentication and before the password is stored, which is while
 * matrix.ts changePassword is awaiting that response. A second invite read before the call
 * has already returned by then.
 */
function startHomeserver() {
  const passwords = new Map<string, string>([[ADMIN, TEMP]]);
  const people = new Map<string, Person>([[ADMIN, { membership: 'join', power: 100, name: 'Admin' }]]);
  const tokens = new Map<string, { userId: string; deviceId: string }>();
  const adminToken = randomBytes(18).toString('base64url');
  tokens.set(adminToken, { userId: ADMIN, deviceId: 'admin-device' });
  const names = new Map<string, string>();
  const accountData = new Map<string, Map<string, Json>>();
  const writes: { userId: string; password: string }[] = [];
  let armed: string | null = null;
  let enteredResolve: (() => void) | null = null;
  let releaseResolve: (() => void) | null = null;
  let entered = Promise.resolve();
  let releaseP = Promise.resolve();

  const arm = (userId: string) => {
    armed = userId;
    entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    releaseP = new Promise<void>((resolve) => { releaseResolve = resolve; });
  };
  const release = () => {
    releaseResolve?.();
    releaseResolve = null;
    armed = null;
  };

  const userIdFor = (user: string) => (user.startsWith('@') && user.includes(':') ? user : `@${user}:${SERVER}`);
  const bearer = (req: IncomingMessage) => req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? null;
  const session = (req: IncomingMessage) => {
    const token = bearer(req);
    return token ? tokens.get(token) ?? null : null;
  };
  const send = (res: ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const read = async (req: IncomingMessage): Promise<Json> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (!chunks.length) return {};
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : {};
  };
  const stateOf = (roomId: string) => {
    const kind = roomId === CLIENT_SPACE ? 'client' : 'workspace';
    const name = roomId === CLIENT_SPACE ? 'Client' : roomId === GENERAL ? 'general' : 'Pasodrum';
    return [
      { type: 'm.room.create', state_key: '', sender: ADMIN, content: { room_version: '10' } },
      { type: 'm.room.name', state_key: '', content: { name } },
      { type: 'work.pasodrum.space', state_key: '', sender: ADMIN, content: { kind } },
      { type: 'm.room.power_levels', state_key: '', content: { users: Object.fromEntries([...people].map(([id, p]) => [id, p.power])) } },
      ...[...people].map(([id, p]) => ({ type: 'm.room.member', state_key: id, sender: ADMIN, content: { membership: p.membership, displayname: p.name } })),
    ];
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://homeserver');
    const parts = url.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    const [, , version, a, b, c, d] = parts;
    try {
      if (req.method === 'POST' && a === 'login' && version === 'v3') {
        const body = await read(req);
        const identifier = body.identifier as Json | undefined;
        const user = typeof identifier?.user === 'string' ? identifier.user : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const userId = userIdFor(user);
        if (passwords.get(userId) !== password) return send(res, 403, { errcode: 'M_FORBIDDEN', error: 'Invalid identifier or password' });
        const token = randomBytes(18).toString('base64url');
        const deviceId = randomBytes(8).toString('base64url');
        tokens.set(token, { userId, deviceId });
        return send(res, 200, { access_token: token, user_id: userId, device_id: deviceId });
      }
      if (req.method === 'GET' && a === 'account' && b === 'whoami') {
        const who = session(req);
        if (!who) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN', error: 'unknown token' });
        return send(res, 200, { user_id: who.userId, device_id: who.deviceId });
      }
      if (req.method === 'POST' && a === 'logout') {
        const token = bearer(req);
        if (token) tokens.delete(token);
        return send(res, 200, {});
      }
      if (req.method === 'GET' && a === 'register' && b === 'available') {
        const username = url.searchParams.get('username') ?? '';
        const userId = userIdFor(username);
        if (passwords.has(userId)) return send(res, 400, { errcode: 'M_USER_IN_USE', error: 'taken' });
        return send(res, 200, { available: true });
      }
      if (req.method === 'GET' && a === 'directory' && b === 'room') {
        return send(res, c === ALIAS ? 200 : 404, c === ALIAS ? { room_id: WORKSPACE } : { errcode: 'M_NOT_FOUND' });
      }
      if (req.method === 'GET' && a === 'rooms' && c === 'state') {
        if (!session(req)) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN' });
        if (b !== WORKSPACE && b !== GENERAL && b !== CLIENT_SPACE) return send(res, 404, { errcode: 'M_NOT_FOUND' });
        return send(res, 200, stateOf(b));
      }
      if (req.method === 'PUT' && a === 'profile' && c === 'displayname') {
        const who = session(req);
        if (!who || who.userId !== b) return send(res, 403, { errcode: 'M_FORBIDDEN' });
        const body = await read(req);
        if (typeof body.displayname === 'string') names.set(b!, body.displayname);
        return send(res, 200, {});
      }
      if (req.method === 'GET' && a === 'profile' && c === 'displayname') {
        const name = names.get(b!);
        return send(res, name ? 200 : 404, name ? { displayname: name } : { errcode: 'M_NOT_FOUND' });
      }
      if ((req.method === 'GET' || req.method === 'PUT') && a === 'user' && c === 'account_data') {
        const who = session(req);
        if (!who || who.userId !== b) return send(res, 403, { errcode: 'M_FORBIDDEN' });
        const bag = accountData.get(b!) ?? new Map<string, Json>();
        accountData.set(b!, bag);
        if (req.method === 'GET') {
          const stored = bag.get(d!);
          return send(res, stored ? 200 : 404, stored ?? { errcode: 'M_NOT_FOUND' });
        }
        bag.set(d!, await read(req));
        return send(res, 200, {});
      }
      if (req.method === 'POST' && a === 'account' && b === 'password') {
        const who = session(req);
        const body = await read(req);
        const auth = body.auth as Json | undefined;
        const identifier = auth?.identifier as Json | undefined;
        const user = typeof identifier?.user === 'string' ? identifier.user : '';
        const oldPassword = typeof auth?.password === 'string' ? auth.password : '';
        const next = typeof body.new_password === 'string' ? body.new_password : '';
        const userId = userIdFor(user);
        if (!who || who.userId !== userId || auth?.type !== 'm.login.password' || passwords.get(userId) !== oldPassword) {
          return send(res, 401, { errcode: 'M_FORBIDDEN', error: 'Invalid identifier or password', flows: [{ stages: ['m.login.password'] }] });
        }
        if (armed === userId) {
          enteredResolve?.();
          await releaseP;
        }
        passwords.set(userId, next);
        writes.push({ userId, password: next });
        if (body.logout_devices === true) {
          for (const [token, s] of tokens) if (s.userId === userId && token !== bearer(req)) tokens.delete(token);
        }
        return send(res, 200, {});
      }
      console.error(`homeserver unmatched ${req.method} ${url.pathname}`);
      return send(res, 404, { errcode: 'M_UNRECOGNIZED' });
    } catch (e) {
      console.error(`homeserver ${req.method} ${url.pathname}: ${(e as Error).message}`);
      return send(res, 500, { errcode: 'M_UNKNOWN' });
    }
  });

  return {
    server, adminToken, passwords, people, names, accountData, writes, arm, release,
    entered: () => entered,
    addUser(userId: string, password: string) {
      passwords.set(userId, password);
      people.set(userId, { membership: 'invite', power: 0, name: userId });
    },
  };
}

type Homeserver = ReturnType<typeof startHomeserver>;

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

describe('claim loses to a revoke that commits during the password change', () => {
  let hs: Homeserver;
  let store: Store;
  let mx: Matrix;
  let inviteBase = '';
  let seq = 0;
  const servers: Server[] = [];

  beforeAll(async () => {
    hs = startHomeserver();
    servers.push(hs.server);
    const hsPort = await listen(hs.server);
    store = openStore(':memory:');
    mx = matrixClient(`http://127.0.0.1:${hsPort}`);
    const app = createApp({
      cfg: {
        serverName: SERVER,
        publicUrl: 'http://invite.invalid',
        registrationToken: 'placeholder-registration-token',
        workspaceAlias: ALIAS,
        translate: null,
        translateDailyLimit: 0,
      },
      store,
      mx,
      sendMail: async () => {},
      key: KEY,
      confirmKey: keyFrom('placeholder-confirm-secret-value', 'pasodrum-confirm-keys/v1', 'CONFIRM_KEY_SECRET'),
      now: () => NOW,
    });
    const invite = createServer(app);
    servers.push(invite);
    const port = await listen(invite);
    inviteBase = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    for (const server of servers) server.close();
    store?.close();
  });

  function email() {
    seq += 1;
    return `person${seq}@example.com`;
  }

  function seed(opts: { role: Invite['role']; spaceId: string; spaceKind: Invite['spaceKind']; rooms: string[] }): Invite {
    const address = email();
    const userId = `@${localpartFor(address, SERVER)}:${SERVER}`;
    hs.addUser(userId, TEMP);
    const invite: Invite = {
      code: newCode(),
      email: address,
      name: null,
      role: opts.role,
      userId,
      spaceId: opts.spaceId,
      spaceName: opts.spaceKind === 'client' ? 'Client' : 'Pasodrum',
      spaceKind: opts.spaceKind,
      inviterId: ADMIN,
      inviterName: 'Admin',
      team: [{ id: ADMIN, name: 'Admin' }],
      rooms: opts.rooms,
      locale: 'en',
      secret: seal(KEY, TEMP),
      createdTs: NOW,
      expiresTs: NOW + 14 * 24 * 60 * 60 * 1000,
      claimedTs: null,
      revokedTs: null,
    };
    store.insert(invite);
    return invite;
  }

  const staff = () => seed({ role: 'staff', spaceId: WORKSPACE, spaceKind: 'workspace', rooms: [WORKSPACE, GENERAL] });
  const client = () => seed({ role: 'client', spaceId: CLIENT_SPACE, spaceKind: 'client', rooms: [CLIENT_SPACE] });

  function api(method: string, path: string, opts: { token?: string; body?: Json; query?: Record<string, string> } = {}) {
    const url = new URL(path, inviteBase);
    for (const [key, value] of Object.entries(opts.query ?? {})) url.searchParams.set(key, value);
    return fetch(url, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  }

  const claimBody = { name: 'Claimed Person', password: ATTACKER, language: 'en' as const };
  const postClaim = (code: string) => api('POST', `/api/invites/${code}/claim`, { body: claimBody });

  async function signedIn(localpart: string, password: string) {
    try {
      await mx.login(localpart, password);
      return true;
    } catch {
      return false;
    }
  }

  async function duringPasswordChange(target: Invite, bystander: Invite, revoke: () => Promise<Response>) {
    const localpart = localpartOf(target.userId);
    const marked = hs.writes.length;
    hs.arm(target.userId);
    const claimPromise = postClaim(target.code);
    const phase = await Promise.race([
      hs.entered().then(() => 'in-password' as const),
      claimPromise.then(() => 'done' as const),
    ]);
    try {
      if (phase === 'done') {
        const early = await claimPromise;
        expect(early.status, 'claim finished without reaching the password write').not.toBe(200);
        expect(store.get(target.code)?.claimedTs).toBeNull();
        expect(await signedIn(localpart, ATTACKER)).toBe(false);
        return;
      }
      let revokeDone = false;
      const revokePromise = revoke().then((response) => {
        revokeDone = true;
        return response;
      });
      const finished = await Promise.race([
        revokePromise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      const before = store.get(target.code);
      hs.release();
      const claim = await claimPromise;
      if (!finished) await revokePromise;
      const row = store.get(target.code);
      const attackerIn = await signedIn(localpart, ATTACKER);
      const writes = hs.writes.slice(marked).filter((w) => w.userId === target.userId).length;
      const detail = { revokeDone, claim: claim.status, beforeRevoked: before?.revokedTs ?? null, claimed: row?.claimedTs ?? null, attackerIn, writes };
      if (before?.revokedTs != null) {
        expect(detail).toMatchObject({ attackerIn: false, claimed: null, writes: 0 });
        expect(claim.status).not.toBe(200);
        expect(await signedIn(localpart, TEMP)).toBe(true);
      }
      if (row?.revokedTs != null) {
        expect(attackerIn).toBe(false);
        expect(row.claimedTs).toBeNull();
      }
      expect(store.get(bystander.code)?.claimedTs).toBeNull();
      expect(store.get(bystander.code)?.revokedTs).toBeNull();
      expect(await signedIn(localpartOf(bystander.userId), ATTACKER)).toBe(false);
      expect(await signedIn(localpartOf(bystander.userId), TEMP)).toBe(true);
    } finally {
      hs.release();
    }
  }

  it('claims an open code and the chosen password signs in', async () => {
    const invite = staff();
    const claim = await postClaim(invite.code);
    expect(claim.status).toBe(200);
    expect(await claim.json()).toEqual({ userId: invite.userId, identifier: localpartOf(invite.userId) });
    const token = await mx.login(localpartOf(invite.userId), ATTACKER);
    expect(await mx.displayName(token, invite.userId)).toBe('Claimed Person');
    const data = await fetch(`http://127.0.0.1:${(hs.server.address() as AddressInfo).port}/_matrix/client/v3/user/${encodeURIComponent(invite.userId)}/account_data/work.pasodrum.invited`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await data.json()).toEqual({ rooms: [WORKSPACE, GENERAL] });
    expect(await signedIn(localpartOf(invite.userId), TEMP)).toBe(false);
    expect(store.get(invite.code)).toMatchObject({ claimedTs: NOW, revokedTs: null, secret: null });
  });

  it('refuses a code that was revoked before the claim started', async () => {
    const invite = staff();
    expect((await api('DELETE', `/api/invites/${invite.code}`, { token: hs.adminToken })).status).toBe(204);
    expect(store.get(invite.code)?.revokedTs).not.toBeNull();
    expect((await postClaim(invite.code)).status).toBe(410);
    expect(await signedIn(localpartOf(invite.userId), ATTACKER)).toBe(false);
    expect(await signedIn(localpartOf(invite.userId), TEMP)).toBe(true);
  });

  it('does not let an in-flight claim take the account after the code is revoked', async () => {
    const invite = staff();
    const other = staff();
    await duringPasswordChange(invite, other, () => api('DELETE', `/api/invites/${invite.code}`, { token: hs.adminToken }));
  });

  it('does not let an in-flight claim take the account after the person is removed from the space', async () => {
    const invite = client();
    const other = client();
    await duringPasswordChange(invite, other, () => api('DELETE', '/api/invites', {
      token: hs.adminToken,
      query: { spaceId: CLIENT_SPACE, userId: invite.userId },
    }));
  });

  it('does not let an in-flight claim take the account after the client space is deleted', async () => {
    const invite = client();
    const other = staff();
    await duringPasswordChange(invite, other, () => api('DELETE', '/api/invites/space', {
      token: hs.adminToken,
      query: { spaceId: CLIENT_SPACE },
    }));
  });

  it('does not let an in-flight claim take the account after the person is removed from the workspace', async () => {
    const invite = staff();
    const other = staff();
    await duringPasswordChange(invite, other, () => api('DELETE', '/api/invites/person', {
      token: hs.adminToken,
      query: { userId: invite.userId },
    }));
  });

  it('does not let an in-flight claim take the account after a new invite supersedes the code', async () => {
    const invite = staff();
    const other = staff();
    await duringPasswordChange(invite, other, () => api('POST', '/api/invites', {
      token: hs.adminToken,
      body: { email: invite.email, role: 'staff', spaceId: WORKSPACE, channelIds: [], locale: 'en' },
    }));
  });

  it('keeps a revoked row unclaimed when claim is written after each removal', () => {
    const ts = NOW + 10;
    const cases = [
      (row: Invite) => store.revoke(row.code, ts),
      (row: Invite) => store.revokeForUser(row.userId, row.spaceId, ts),
      (row: Invite) => store.revokeForSpace(row.spaceId, ts),
      (row: Invite) => store.revokeAllForUser(row.userId, ts),
      (row: Invite) => store.supersede(row.userId, row.spaceId, ts),
    ];
    for (const remove of cases) {
      const row = staff();
      // Other space and other person: a space-wide removal must not claim or revoke them.
      const untouched = client();
      remove(row);
      store.claim(row.code, row.userId, ts + 1);
      expect(store.get(row.code)?.claimedTs).toBeNull();
      expect(store.get(row.code)?.revokedTs).not.toBeNull();
      expect(store.get(untouched.code)?.revokedTs).toBeNull();
      store.claim(untouched.code, untouched.userId, ts + 1);
      expect(store.get(untouched.code)?.claimedTs).toBe(ts + 1);
    }
  });
});
