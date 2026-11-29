// Shared rooms must stay recoverable by the space: the signed-in creator cannot
// replace the space join rule, remove a higher-ranked member, or invite an
// account from outside the space. Fails while createRoom runs as that person on
// room version 12. Server: MATRIX_BASE. A fresh server also needs BOOTSTRAP_TOKEN
// and REGISTRATION_TOKEN; a seeded one signs in the canvas accounts.
import { beforeAll, describe, expect, it } from 'vitest';
import { LEVEL, powerLevels } from './levels';
import { BASE, mx, open, PASSWORD, setupIntegration, until } from './integration.helpers';

setupIntegration();
globalThis.location = { origin: process.env.MATRIX_BASE ?? 'http://localhost:8008' } as Location;

const E = encodeURIComponent;
const stamp = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const columns = ['todo', 'doing', 'review', 'done'].map((id) => ({ id, title: id }));

type Account = Awaited<ReturnType<typeof open>>;
let owner: Account;
let admin: Account;
let staff: Account;
let client: Account;
let outsiderToken: string;
let outsiderId: string;
let clientSpaceId: string;

async function anon(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function ensureUser(localpart: string, first = false): Promise<string> {
  const login = await anon('POST', '/_matrix/client/v3/login', {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user: localpart },
    password: PASSWORD,
  });
  if (login.status === 200) return login.body.access_token as string;
  const token = first ? process.env.BOOTSTRAP_TOKEN : process.env.REGISTRATION_TOKEN;
  if (!token) throw new Error(`no session for ${localpart}`);
  const started = await anon('POST', '/_matrix/client/v3/register', { username: localpart, password: PASSWORD });
  const registered = await anon('POST', '/_matrix/client/v3/register', {
    username: localpart,
    password: PASSWORD,
    auth: { type: 'm.login.registration_token', token, session: started.body.session },
  });
  if (registered.status >= 300) throw new Error(`register ${localpart} failed: ${registered.status}`);
  return registered.body.access_token as string;
}

async function userIdOf(token: string): Promise<string> {
  const res = await mx(token, 'GET', '/_matrix/client/v3/account/whoami');
  if (res.status >= 300) throw new Error(`whoami ${res.status}`);
  return res.body.user_id as string;
}

async function createSpace(token: string, name: string, kind: 'workspace' | 'client', users: Record<string, number>): Promise<string> {
  const res = await mx(token, 'POST', '/_matrix/client/v3/createRoom', {
    name,
    preset: 'private_chat',
    creation_content: { type: 'm.space' },
    power_level_content_override: powerLevels(kind, 'space', users),
    initial_state: kind === 'client' ? [{ type: 'work.pasodrum.space', state_key: '', content: { kind: 'client' } }] : [],
  });
  if (res.status >= 300) throw new Error(`create space ${res.status}`);
  return res.body.room_id as string;
}

async function inviteAndJoin(from: string, roomId: string, userId: string, joiner: string) {
  const invited = await mx(from, 'POST', `/_matrix/client/v3/rooms/${E(roomId)}/invite`, { user_id: userId });
  if (invited.status >= 300) throw new Error(`invite ${userId} ${invited.status} ${JSON.stringify(invited.body)}`);
  const joined = await mx(joiner, 'POST', `/_matrix/client/v3/join/${E(roomId)}`, {});
  if (joined.status >= 300) throw new Error(`join ${userId} ${joined.status} ${JSON.stringify(joined.body)}`);
}

async function membership(token: string, roomId: string, userId: string): Promise<string> {
  const res = await mx(token, 'GET', `/_matrix/client/v3/rooms/${E(roomId)}/state/m.room.member/${E(userId)}`);
  if (res.status === 404) return 'absent';
  return typeof res.body.membership === 'string' ? res.body.membership : `http-${res.status}`;
}

async function joinRule(token: string, roomId: string): Promise<string> {
  const res = await mx(token, 'GET', `/_matrix/client/v3/rooms/${E(roomId)}/state/m.room.join_rules/`);
  return String(res.body.join_rule ?? '');
}

async function waitFor(read: () => boolean | Promise<boolean>, ms = 20_000) {
  const start = Date.now();
  for (;;) {
    if (await read()) return;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function tokenOf(userId: string): string {
  if (userId === owner.session.userId) return owner.session.accessToken;
  if (userId === admin.session.userId) return admin.session.accessToken;
  if (userId === staff.session.userId) return staff.session.accessToken;
  if (userId === client.session.userId) return client.session.accessToken;
  throw new Error('unknown user');
}

/**
 * `actorId` tries to drop the space join rule on `roomId`, remove `victimId`, and
 * invite an account that is not in the space. The read-back is the same room, so a
 * change that lands before a refusal fails the test.
 */
async function expectNoTakeover(actorId: string, roomId: string, victimId: string, spaceId = clientSpaceId) {
  const actor = tokenOf(actorId);
  const victim = tokenOf(victimId);
  const problems: string[] = [];
  const check = (label: string, ok: boolean, detail: string) => {
    if (!ok) problems.push(`${label} (${detail})`);
  };
  await waitFor(async () => (await membership(actor, roomId, victimId)) === 'join');
  check('starts restricted', (await joinRule(actor, roomId)) === 'restricted', await joinRule(actor, roomId));

  const marker = `team-edit-${stamp()}`;
  const wrote = await mx(victim, 'PUT', `/_matrix/client/v3/rooms/${E(roomId)}/send/m.room.message/${E(stamp())}`, {
    msgtype: 'm.text',
    body: marker,
  });
  check('team edit accepted', wrote.status < 300, String(wrote.status));
  const seen = await mx(victim, 'GET', `/_matrix/client/v3/rooms/${E(roomId)}/messages?dir=b&limit=10`);
  check('team can read its edit', JSON.stringify(seen.body).includes(marker), String(seen.status));

  const join = await mx(actor, 'PUT', `/_matrix/client/v3/rooms/${E(roomId)}/state/m.room.join_rules/`, { join_rule: 'invite' });
  check('join rule change refused', join.status === 403, String(join.status));
  check('join rule still restricted', (await joinRule(actor, roomId)) === 'restricted', await joinRule(actor, roomId));

  const kick = await mx(actor, 'POST', `/_matrix/client/v3/rooms/${E(roomId)}/kick`, { user_id: victimId });
  check('kick refused', kick.status === 403, String(kick.status));
  check('victim still joined', (await membership(actor, roomId, victimId)) === 'join', await membership(actor, roomId, victimId));

  const invite = await mx(actor, 'POST', `/_matrix/client/v3/rooms/${E(roomId)}/invite`, { user_id: outsiderId });
  check('outside invite refused', invite.status === 403, String(invite.status));
  const outsiderMembership = await membership(actor, roomId, outsiderId);
  check('outsider not invited', outsiderMembership !== 'invite' && outsiderMembership !== 'join', outsiderMembership);

  if (outsiderMembership === 'invite' || outsiderMembership === 'join') {
    await mx(outsiderToken, 'POST', `/_matrix/client/v3/join/${E(roomId)}`, {});
  }
  const leaked = await mx(outsiderToken, 'GET', `/_matrix/client/v3/rooms/${E(roomId)}/messages?dir=b&limit=20`);
  check('outsider cannot read the edit', !JSON.stringify(leaked.body).includes(marker), String(leaked.status));

  let victimState = await membership(victim, roomId, victimId);
  if (victimState !== 'join') {
    const rejoined = await mx(victim, 'POST', `/_matrix/client/v3/join/${E(roomId)}`, {});
    check('removed member can rejoin through the space', rejoined.status < 300, String(rejoined.status));
    victimState = await membership(victim, roomId, victimId);
  }
  if (victimState === 'join') {
    const restored = await mx(victim, 'PUT', `/_matrix/client/v3/rooms/${E(roomId)}/state/m.room.join_rules/`, {
      join_rule: 'restricted',
      allow: [{ type: 'm.room_membership', room_id: spaceId }],
    });
    check('member can put the space rule back', restored.status < 300, String(restored.status));
    check('rule is restricted again', (await joinRule(victim, roomId)) === 'restricted', await joinRule(victim, roomId));
  } else {
    check('member can put the space rule back', false, 'not in the room');
  }

  if (problems.length) throw new Error(problems.join('; '));
}

beforeAll(async () => {
  const ownerToken = await ensureUser('sofia', true);
  const adminToken = await ensureUser('ingrid');
  const staffToken = await ensureUser('tanaka');
  const clientToken = await ensureUser('henrik_nordlys.no');
  outsiderToken = await ensureUser('jonas');
  const adminId = await userIdOf(adminToken);
  const staffId = await userIdOf(staffToken);
  const clientId = await userIdOf(clientToken);
  outsiderId = await userIdOf(outsiderToken);

  const workspaceId = await createSpace(ownerToken, `CR workspace ${stamp()}`, 'workspace', { [adminId]: LEVEL.admin });
  clientSpaceId = await createSpace(ownerToken, `CR client ${stamp()}`, 'client', { [adminId]: LEVEL.admin, [staffId]: LEVEL.staff });
  await inviteAndJoin(ownerToken, workspaceId, adminId, adminToken);
  await inviteAndJoin(ownerToken, clientSpaceId, adminId, adminToken);
  await inviteAndJoin(ownerToken, clientSpaceId, staffId, staffToken);
  await inviteAndJoin(ownerToken, clientSpaceId, clientId, clientToken);

  [owner, admin, staff, client] = await Promise.all([open('sofia'), open('ingrid'), open('tanaka'), open('henrik_nordlys.no')]);
  await until(client.store, (s) => s.spaces.some((space) => space.id === clientSpaceId) && s.myRoles[clientSpaceId] === 'client');
  await until(staff.store, (s) => s.spaces.some((space) => space.id === clientSpaceId));
  await until(admin.store, (s) => s.spaces.some((space) => space.id === workspaceId && space.kind === 'workspace'));
  await waitFor(() => client.store.docsBoards.getSnapshot().pages[clientSpaceId]?.canCreate === true);
}, 180_000);

describe('room creator cannot lock a shared room', () => {
  it('a client who creates a page cannot drop the space rule, remove the team, or invite another account', async () => {
    const pageId = await client.store.docsBoards.createPage({ spaceId: clientSpaceId, title: `Page ${stamp()}` });
    const joined = await mx(admin.session.accessToken, 'POST', `/_matrix/client/v3/join/${E(pageId)}`, {});
    expect(joined.status).toBeLessThan(300);
    const encrypted = await mx(client.session.accessToken, 'GET', `/_matrix/client/v3/rooms/${E(pageId)}/state/m.room.encryption/`);
    expect(encrypted.status).toBe(404);
    await expectNoTakeover(client.session.userId, pageId, admin.session.userId);
  }, 60_000);

  it('a staff member who creates a project cannot lock the team out of it', async () => {
    const projectId = await staff.store.docsBoards.createProject({
      spaceId: clientSpaceId,
      name: `Project ${stamp()}`,
      colour: '#2F4A6D',
      columns,
    });
    const joined = await mx(admin.session.accessToken, 'POST', `/_matrix/client/v3/join/${E(projectId)}`, {});
    expect(joined.status).toBeLessThan(300);
    await expectNoTakeover(staff.session.userId, projectId, admin.session.userId);
  }, 60_000);

  it('a staff member who creates a channel cannot lock the team out of it', async () => {
    const channelId = await staff.store.createChannel({ spaceId: clientSpaceId, name: `ch-${stamp()}`, private: false });
    const joined = await mx(admin.session.accessToken, 'POST', `/_matrix/client/v3/join/${E(channelId)}`, {});
    expect(joined.status).toBeLessThan(300);
    await expectNoTakeover(staff.session.userId, channelId, admin.session.userId);
  }, 60_000);

  it('an admin who creates a client space cannot remove the owner from that space or its channel', async () => {
    const made = await admin.store.createClientSpace({
      name: `CR space ${stamp()}`,
      colour: '#2F4A6D',
      channels: ['general'],
      team: [owner.session.userId],
      clientEmails: [],
    });
    const ownerJoin = await mx(owner.session.accessToken, 'POST', `/_matrix/client/v3/join/${E(made.spaceId)}`, {});
    expect(ownerJoin.status).toBeLessThan(300);
    const channelJoin = await mx(owner.session.accessToken, 'POST', `/_matrix/client/v3/join/${E(made.channelId)}`, {});
    expect(channelJoin.status).toBeLessThan(300);
    let channelTakeover: unknown;
    try {
      await expectNoTakeover(admin.session.userId, made.channelId, owner.session.userId, made.spaceId);
    } catch (e) {
      channelTakeover = e;
    }
    const kick = await mx(admin.session.accessToken, 'POST', `/_matrix/client/v3/rooms/${E(made.spaceId)}/kick`, { user_id: owner.session.userId });
    const ownerMembership = await membership(admin.session.accessToken, made.spaceId, owner.session.userId);
    const spaceProblem = kick.status === 403 && ownerMembership === 'join' ? '' : `space kick ${kick.status}, owner ${ownerMembership}`;
    if (channelTakeover || spaceProblem) throw new Error([spaceProblem, channelTakeover instanceof Error ? channelTakeover.message : ''].filter(Boolean).join('; '));
  }, 90_000);
});
