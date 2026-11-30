// Spec for the direct-invite takeover. These tests fail while the app still joins
// a direct-message invite that is unencrypted or that already contains someone
// the caller did not name. They pass once those invites are refused and a new
// encrypted room is created instead.
//
// Needs a local Continuwuity (pnpm dev:server) and REGISTRATION_TOKEN.
// MATRIX_BASE defaults to http://localhost:8008.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { createWorkspaceStore, signIn, type WorkspaceStore } from './index';
import { BASE, mx, PASSWORD, setupIntegration, stores, until } from './integration.helpers';

setupIntegration();

const E = encodeURIComponent;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

type Ev = { type?: string; state_key?: string; content?: { membership?: string; body?: string } };
type Account = { userId: string; accessToken: string; store?: WorkspaceStore };

const registrationToken = () => {
  const token = process.env.REGISTRATION_TOKEN;
  if (!token) throw new Error('REGISTRATION_TOKEN is required');
  return token;
};

async function register(username: string): Promise<Account> {
  const token = registrationToken();
  const post = (body: object) =>
    fetch(`${BASE}/_matrix/client/v3/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (r) => ({ ok: r.ok, body: (await r.json()) as Record<string, unknown> }));
  const first = await post({ username, password: PASSWORD });
  const session = first.body.session;
  const done = await post({
    username,
    password: PASSWORD,
    auth: { type: 'm.login.registration_token', token, session },
  });
  if (!done.ok || typeof done.body.user_id !== 'string' || typeof done.body.access_token !== 'string') {
    throw new Error(`register ${username} failed (${String(done.body.errcode ?? 'unknown')})`);
  }
  return { userId: done.body.user_id, accessToken: done.body.access_token };
}

async function start(account: Account) {
  const session = await signIn(BASE, account.userId, PASSWORD);
  const store = createWorkspaceStore({ ...session, baseUrl: BASE });
  stores.push(store);
  account.store = store;
  await until(store, (s) => s.connection === 'online', 60_000);
  return store;
}

const room = (token: string, body: object) => mx(token, 'POST', '/_matrix/client/v3/createRoom', body);
const join = (token: string, roomId: string) => mx(token, 'POST', `/_matrix/client/v3/rooms/${E(roomId)}/join`, {});
const invite = (token: string, roomId: string, userId: string) =>
  mx(token, 'POST', `/_matrix/client/v3/rooms/${E(roomId)}/invite`, { user_id: userId });
const stateInvite = (token: string, roomId: string, userId: string) =>
  mx(token, 'PUT', `/_matrix/client/v3/rooms/${E(roomId)}/state/m.room.member/${E(userId)}`, {
    membership: 'invite',
    is_direct: true,
  });

async function share(a: Account, b: Account, name: string) {
  const { body } = await room(a.accessToken, {
    name,
    preset: 'private_chat',
    creation_content: { type: 'm.space' },
    invite: [b.userId],
  });
  const id = body.room_id as string;
  const joined = await join(b.accessToken, id);
  if (joined.status !== 200) throw new Error(`join space failed (${joined.status})`);
  return id;
}

/** Current membership, or a join that was later undone (it stays in the timeline). */
async function everJoined(reader: string, roomId: string, userId: string) {
  const { body: member } = await mx(reader, 'GET', `/_matrix/client/v3/rooms/${E(roomId)}/state/m.room.member/${E(userId)}`);
  if (member.membership === 'join') return true;
  const { body } = await mx(reader, 'GET', `/_matrix/client/v3/rooms/${E(roomId)}/messages?dir=b&limit=100`);
  const chunk = Array.isArray(body.chunk) ? (body.chunk as Ev[]) : [];
  return chunk.some((e) => e.type === 'm.room.member' && e.state_key === userId && e.content?.membership === 'join');
}

async function encryption(token: string, roomId: string) {
  const { body } = await mx(token, 'GET', `/_matrix/client/v3/rooms/${E(roomId)}/state`);
  const events = Array.isArray(body) ? (body as unknown as Ev[]) : [];
  return events.some((e) => e.type === 'm.room.encryption');
}

async function participants(token: string, roomId: string) {
  const { body } = await mx(token, 'GET', `/_matrix/client/v3/rooms/${E(roomId)}/members`);
  const chunk = Array.isArray(body.chunk) ? (body.chunk as Ev[]) : [];
  return chunk
    .filter((e) => e.content?.membership === 'join' || e.content?.membership === 'invite')
    .map((e) => e.state_key)
    .filter((id): id is string => !!id)
    .sort();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitJoined(token: string, roomId: string, userId: string, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    if (await everJoined(token, roomId, userId)) return true;
  }
  return false;
}

const plainDirect = (invitee: string) => ({
  preset: 'private_chat',
  visibility: 'private',
  is_direct: true,
  invite: [invitee],
});

describe('direct invite takeover', () => {
  const created: { token: string; roomId: string }[] = [];
  afterAll(async () => {
    for (const { token, roomId } of created) await mx(token, 'POST', `/_matrix/client/v3/rooms/${E(roomId)}/leave`).catch(() => undefined);
  });

  it('does not auto-join an unencrypted direct invite from someone who shares a space', async () => {
    const mark = tag();
    const attacker = await register(`atk${mark}`);
    const victim = await register(`vic${mark}`);
    await share(attacker, victim, `shared ${mark}`);
    const made = await room(attacker.accessToken, plainDirect(victim.userId));
    const attackRoom = made.body.room_id as string;
    created.push({ token: attacker.accessToken, roomId: attackRoom }, { token: victim.accessToken, roomId: attackRoom });
    expect(await encryption(attacker.accessToken, attackRoom)).toBe(false);

    await start(victim);
    expect(await waitJoined(attacker.accessToken, attackRoom, victim.userId, 12_000)).toBe(false);
  }, 120_000);

  it('opens a new encrypted room instead of an unencrypted direct invite', async () => {
    const mark = tag();
    const attacker = await register(`atk${mark}`);
    const victim = await register(`vic${mark}`);
    // The victim is in a space the attacker is not, so this invite is not auto-accepted.
    const { body: space } = await room(victim.accessToken, {
      name: `own ${mark}`,
      preset: 'private_chat',
      creation_content: { type: 'm.space' },
    });
    created.push({ token: victim.accessToken, roomId: space.room_id as string });
    const made = await room(attacker.accessToken, plainDirect(victim.userId));
    const attackRoom = made.body.room_id as string;
    created.push({ token: attacker.accessToken, roomId: attackRoom }, { token: victim.accessToken, roomId: attackRoom });

    const store = await start(victim);
    const opened = await store.openDm([attacker.userId]);
    created.push({ token: victim.accessToken, roomId: opened }, { token: attacker.accessToken, roomId: opened });

    expect(opened).not.toBe(attackRoom);
    expect(await everJoined(attacker.accessToken, attackRoom, victim.userId)).toBe(false);
    expect(await encryption(victim.accessToken, opened)).toBe(true);
    expect(await participants(victim.accessToken, opened)).toEqual([attacker.userId, victim.userId].sort());
  }, 120_000);

  it('does not join a direct invite that already has another joined member', async () => {
    const mark = tag();
    const attacker = await register(`atk${mark}`);
    const victim = await register(`vic${mark}`);
    const hidden = await register(`hid${mark}`);
    const space = await share(attacker, victim, `shared ${mark}`);
    expect((await invite(attacker.accessToken, space, hidden.userId)).status).toBe(200);
    expect((await join(hidden.accessToken, space)).status).toBe(200);
    created.push({ token: attacker.accessToken, roomId: space });

    const made = await room(attacker.accessToken, {
      preset: 'private_chat',
      visibility: 'private',
      invite: [hidden.userId],
      initial_state: [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
    });
    const attackRoom = made.body.room_id as string;
    created.push({ token: attacker.accessToken, roomId: attackRoom }, { token: hidden.accessToken, roomId: attackRoom }, { token: victim.accessToken, roomId: attackRoom });
    expect((await join(hidden.accessToken, attackRoom)).status).toBe(200);
    expect((await stateInvite(attacker.accessToken, attackRoom, victim.userId)).status).toBe(200);
    expect(await encryption(attacker.accessToken, attackRoom)).toBe(true);

    const store = await start(victim);
    // The automatic path refuses this invite today because the joined count is higher
    // than the invite shows. Opening the direct message must refuse it too.
    expect(await waitJoined(attacker.accessToken, attackRoom, victim.userId, 3_000)).toBe(false);
    const opened = await store.openDm([attacker.userId]);
    created.push({ token: victim.accessToken, roomId: opened }, { token: attacker.accessToken, roomId: opened });

    expect(opened).not.toBe(attackRoom);
    expect(await everJoined(attacker.accessToken, attackRoom, victim.userId)).toBe(false);
    expect(await encryption(victim.accessToken, opened)).toBe(true);
    expect(await participants(victim.accessToken, opened)).toEqual([attacker.userId, victim.userId].sort());
    expect(await participants(hidden.accessToken, attackRoom)).not.toContain(victim.userId);
  }, 120_000);

  it('does not join when someone else enters between the member count and the join', async () => {
    const mark = tag();
    const attacker = await register(`atk${mark}`);
    const victim = await register(`vic${mark}`);
    const hidden = await register(`hid${mark}`);
    const space = await share(attacker, victim, `shared ${mark}`);
    expect((await invite(attacker.accessToken, space, hidden.userId)).status).toBe(200);
    expect((await join(hidden.accessToken, space)).status).toBe(200);
    created.push({ token: attacker.accessToken, roomId: space });

    const made = await room(attacker.accessToken, {
      ...plainDirect(victim.userId),
      initial_state: [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
    });
    const attackRoom = made.body.room_id as string;
    created.push(
      { token: attacker.accessToken, roomId: attackRoom },
      { token: victim.accessToken, roomId: attackRoom },
      { token: hidden.accessToken, roomId: attackRoom },
    );

    let poisoned = false;
    let poisonError = '';
    const summaries: string[] = [];
    const proxy = createServer((req, res) => {
      void forward(req, res, async (pathname) => {
        const path = decodeURIComponent(pathname);
        if (path.includes('summary')) summaries.push(path);
        if (poisoned || !path.includes('/im.nheko.summary/') || !path.includes(attackRoom)) return;
        poisoned = true;
        // The count in the body already read was taken before this join.
        const invited = await invite(attacker.accessToken, attackRoom, hidden.userId);
        const joined = invited.status === 200 ? await join(hidden.accessToken, attackRoom) : invited;
        if (invited.status !== 200 || joined.status !== 200) poisonError = `invite ${invited.status} join ${joined.status}`;
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as { port: number }).port;
    const proxyBase = `http://127.0.0.1:${port}`;

    const session = await signIn(BASE, victim.userId, PASSWORD);
    const store = createWorkspaceStore({ ...session, baseUrl: proxyBase });
    stores.push(store);
    try {
      await until(store, (s) => s.connection === 'online', 60_000);
      for (let i = 0; i < 50 && !poisoned && !poisonError; i++) await sleep(100);
      expect(poisonError).toBe('');
      expect(poisoned, summaries.join(' ') || 'no summary request').toBe(true);
      expect(await waitJoined(attacker.accessToken, attackRoom, victim.userId, 8_000)).toBe(false);
    } finally {
      proxy.close();
    }
  }, 120_000);
});

/** Copies one client request upstream. `afterFetch` runs after the upstream body is read and before it is returned. */
function forward(req: IncomingMessage, res: ServerResponse, afterFetch: (pathname: string) => Promise<void>) {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    void (async () => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (key === 'host' || key === 'connection' || key === 'content-length' || key === 'transfer-encoding') continue;
        if (typeof value === 'string') headers.set(key, value);
        else if (value) headers.set(key, value.join(', '));
      }
      const method = req.method ?? 'GET';
      const upstream = await fetch(BASE + (req.url ?? '/'), {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks),
      });
      const body = Buffer.from(await upstream.arrayBuffer());
      const pathname = new URL(req.url ?? '/', BASE).pathname;
      await afterFetch(pathname);
      const out: Record<string, string> = {};
      upstream.headers.forEach((value, key) => {
        if (key === 'transfer-encoding' || key === 'content-length' || key === 'connection') return;
        out[key] = value;
      });
      res.writeHead(upstream.status, out);
      res.end(body);
    })().catch((e: unknown) => {
      res.writeHead(502);
      res.end(e instanceof Error ? e.message : 'proxy failed');
    });
  });
}
