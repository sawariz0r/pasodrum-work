// Staff and client invitations must not plant a room the caller controls onto the
// invited account's trust list. External invitations already refuse that.
// Run: pnpm exec vitest run services/invite/src/channel-trust.test.ts
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { matrixClient } from './matrix.ts';
import { keyFrom } from './secret.ts';
import { openStore } from './store.ts';

const SERVER = 'pasodrum.localhost';
const ALIAS = `#workspace:${SERVER}`;
const REGISTRATION_TOKEN = 'placeholder-registration-token';
const CLAIM_PASSWORD = 'placeholder-password';
const SECRET = 'placeholder-invite-secret-not-real';

type Membership = 'join' | 'invite';
type StateEvent = { type: string; state_key: string; sender: string; content: Record<string, unknown>; event_id: string; origin_server_ts: number };
type Member = { membership: Membership; sender: string; displayname?: string; direct?: boolean };

let seq = 0;
const eventId = () => `$e${++seq}`;

function memberEvent(roomId: string, userId: string, member: Member): StateEvent {
  return {
    type: 'm.room.member',
    state_key: userId,
    sender: member.sender,
    event_id: eventId(),
    origin_server_ts: 1,
    content: {
      membership: member.membership,
      ...(member.displayname ? { displayname: member.displayname } : {}),
      ...(member.direct ? { is_direct: true } : {}),
    },
    room_id: roomId,
  } as StateEvent;
}

class Room {
  members = new Map<string, Member>();
  /** Child ids appended on state reads after the first, for one test. */
  injectChildren: string[] = [];
  reads = 0;
  id: string;
  name: string;
  creator: string;
  power: Record<string, number>;
  opts: { space?: 'workspace' | 'client'; version?: string; parents?: string[] };
  constructor(id: string, name: string, creator: string, power: Record<string, number>, opts: Room['opts'] = {}) {
    this.id = id;
    this.name = name;
    this.creator = creator;
    this.power = power;
    this.opts = opts;
  }

  join(userId: string, displayname: string, level?: number) {
    this.members.set(userId, { membership: 'join', sender: userId, displayname });
    if (level !== undefined) this.power[userId] = level;
  }

  invite(userId: string, sender: string, direct = false) {
    this.members.set(userId, { membership: 'invite', sender, direct });
  }

  /** Membership the homeserver reports, after a client join overrides an invite. */
  effective(userId: string, joined: Set<string>): Membership | null {
    if (joined.has(`${userId}|${this.id}`)) return 'join';
    return this.members.get(userId)?.membership ?? null;
  }

  state(userId: string, joined: Set<string>, widen: boolean): StateEvent[] {
    this.reads += 1;
    const version = this.opts.version ?? '12';
    const events: StateEvent[] = [
      { type: 'm.room.create', state_key: '', sender: this.creator, event_id: eventId(), origin_server_ts: 1, content: { room_version: version, ...(this.opts.space ? { type: 'm.space' } : {}) } },
      { type: 'm.room.name', state_key: '', sender: this.creator, event_id: eventId(), origin_server_ts: 1, content: { name: this.name } },
      {
        type: 'm.room.power_levels',
        state_key: '',
        sender: this.creator,
        event_id: eventId(),
        origin_server_ts: 1,
        content: { users: { ...this.power }, users_default: 0 },
      },
    ];
    if (this.opts.space === 'client') {
      events.push({ type: 'work.pasodrum.space', state_key: '', sender: this.creator, event_id: eventId(), origin_server_ts: 1, content: { kind: 'client' } });
    }
    const children = [...this.childIds];
    if (widen && this.reads > 1) children.push(...this.injectChildren);
    for (const child of children) {
      events.push({ type: 'm.space.child', state_key: child, sender: this.creator, event_id: eventId(), origin_server_ts: 1, content: { via: [SERVER] } });
    }
    for (const parent of this.opts.parents ?? []) {
      events.push({ type: 'm.space.parent', state_key: parent, sender: this.creator, event_id: eventId(), origin_server_ts: 1, content: { via: [SERVER], canonical: true } });
    }
    for (const [id, member] of this.members) {
      const membership = this.effective(id, joined) ?? member.membership;
      events.push(memberEvent(this.id, id, { ...member, membership }));
    }
    // A client who joined during this test but was not a member when the room was built.
    for (const key of joined) {
      const [who, roomId] = key.split('|');
      if (roomId !== this.id || !who || this.members.has(who)) continue;
      events.push(memberEvent(this.id, who, { membership: 'join', sender: who }));
    }
    return events;
  }

  childIds: string[] = [];
}

class World {
  users = new Map<string, { userId: string; password: string; displayname: string }>();
  tokens = new Map<string, string>();
  rooms = new Map<string, Room>();
  alias = new Map<string, string>();
  account = new Map<string, Map<string, unknown>>();
  /** `${userId}|${roomId}` joined via POST /join, including over an invite. */
  joined = new Set<string>();
  joins: { userId: string; roomId: string }[] = [];
  sessions = new Map<string, { username: string }>();
  generation = 1;
  waiters: (() => void)[] = [];
  log: string[] = [];
  widen = false;

  constructor() {
    this.user('sofia', 'Sofia Olsen');
    this.user('jonas', 'Jonas Berg');
    this.user('extra', 'Extra Account');
  }

  user(localpart: string, displayname: string, password = CLAIM_PASSWORD) {
    const userId = `@${localpart}:${SERVER}`;
    this.users.set(localpart, { userId, password, displayname });
    this.tokens.set(`placeholder-token-${localpart}`, localpart);
    return userId;
  }

  token(localpart: string) {
    return `placeholder-token-${localpart}`;
  }

  idOf(localpart: string) {
    return this.users.get(localpart)!.userId;
  }

  add(room: Room) {
    this.rooms.set(room.id, room);
    return room;
  }

  reset() {
    this.rooms.clear();
    this.account.clear();
    this.joined.clear();
    this.joins = [];
    this.sessions.clear();
    this.generation = 1;
    this.widen = false;
    this.log = [];
    for (const w of this.waiters) w();
    this.waiters = [];
    for (const [localpart, user] of this.users) {
      if (!['sofia', 'jonas', 'extra'].includes(localpart)) this.users.delete(localpart);
      else user.password = CLAIM_PASSWORD;
    }
    for (const [token, localpart] of this.tokens) {
      if (!['sofia', 'jonas', 'extra'].includes(localpart)) this.tokens.delete(token);
    }
  }

  bump() {
    this.generation += 1;
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  localpart(userId: string) {
    return userId.slice(1, userId.indexOf(':'));
  }

  accountData(userId: string) {
    return this.account.get(userId) ?? new Map();
  }
}

const world = new World();

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body?: unknown) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, payload ? { 'Content-Type': 'application/json' } : {});
  res.end(payload);
}

async function matrixHandler(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://matrix');
  const path = decodeURIComponent(url.pathname);
  world.log.push(`${req.method} ${path}`);
  const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
  const localpart = token ? world.tokens.get(token) : undefined;
  const user = localpart ? world.users.get(localpart) : undefined;
  const text = req.method === 'GET' || req.method === 'HEAD' ? '' : await readBody(req);
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};

  if (path === '/_matrix/client/versions') return send(res, 200, { versions: ['v1.11'] });
  if (path === '/_matrix/client/v3/capabilities') return send(res, 200, { capabilities: {} });
  if (path === '/_matrix/client/v3/account/whoami') {
    if (!user) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN' });
    return send(res, 200, { user_id: user.userId, device_id: `device-${localpart}` });
  }
  if (path.startsWith('/_matrix/client/v3/directory/room/')) {
    const alias = path.slice('/_matrix/client/v3/directory/room/'.length);
    const roomId = world.alias.get(alias);
    return roomId ? send(res, 200, { room_id: roomId }) : send(res, 404, { errcode: 'M_NOT_FOUND' });
  }
  if (path === '/_matrix/client/v3/register/available') {
    const username = url.searchParams.get('username') ?? '';
    if (world.users.has(username)) return send(res, 400, { errcode: 'M_USER_IN_USE' });
    return send(res, 200, { available: true });
  }
  if (path === '/_matrix/client/v3/register' && req.method === 'POST') {
    const username = String(body.username ?? '');
    const auth = body.auth as { session?: string; token?: string } | undefined;
    if (!auth) return send(res, 401, { session: `reg-${username}`, flows: [{ stages: ['m.login.registration_token'] }] });
    if (auth.token !== REGISTRATION_TOKEN) return send(res, 403, { errcode: 'M_FORBIDDEN' });
    const userId = `@${username}:${SERVER}`;
    world.users.set(username, { userId, password: String(body.password ?? ''), displayname: username });
    const access = `placeholder-token-${username}`;
    world.tokens.set(access, username);
    return send(res, 200, { access_token: access, user_id: userId, device_id: `device-${username}` });
  }
  if (path === '/_matrix/client/v3/login' && req.method === 'POST') {
    const id = body.identifier as { user?: string } | undefined;
    const username = id?.user ?? '';
    const found = world.users.get(username);
    if (!found || found.password !== body.password) return send(res, 403, { errcode: 'M_FORBIDDEN' });
    const access = `placeholder-token-${username}`;
    world.tokens.set(access, username);
    return send(res, 200, { access_token: access, user_id: found.userId, device_id: `device-${username}` });
  }
  if (path === '/_matrix/client/v3/account/password' && req.method === 'POST') {
    if (!user || !localpart) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN' });
    user.password = String(body.new_password ?? '');
    return send(res, 200, {});
  }
  if (path === '/_matrix/client/v3/logout' && req.method === 'POST') return send(res, 200, {});
  if (path.startsWith('/_matrix/client/v3/profile/')) {
    const rest = path.slice('/_matrix/client/v3/profile/'.length);
    const slash = rest.indexOf('/');
    const userId = slash === -1 ? rest : rest.slice(0, slash);
    const field = slash === -1 ? '' : rest.slice(slash + 1);
    const owner = world.users.get(world.localpart(userId));
    if (req.method === 'PUT' && field === 'displayname') {
      if (owner) owner.displayname = String((body as { displayname?: string }).displayname ?? '');
      return send(res, 200, {});
    }
    if (req.method === 'PUT') return send(res, 200, {});
    if (!owner) return send(res, 404, { errcode: 'M_NOT_FOUND' });
    if (field === 'displayname') return send(res, 200, { displayname: owner.displayname });
    return send(res, 200, { displayname: owner.displayname });
  }

  const account = path.match(/^\/_matrix\/client\/v3\/user\/([^/]+)\/account_data\/([^/]+)$/);
  if (account) {
    const userId = account[1]!;
    const type = account[2]!;
    const data = world.account.get(userId) ?? new Map<string, unknown>();
    world.account.set(userId, data);
    if (req.method === 'GET') return data.has(type) ? send(res, 200, data.get(type)) : send(res, 404, { errcode: 'M_NOT_FOUND' });
    data.set(type, body);
    world.bump();
    return send(res, 200, {});
  }

  const state = path.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state$/);
  if (state && req.method === 'GET') {
    const room = world.rooms.get(state[1]!);
    if (!room || !user) return send(res, user ? 404 : 401, { errcode: user ? 'M_NOT_FOUND' : 'M_UNKNOWN_TOKEN' });
    if (room.effective(user.userId, world.joined) !== 'join') return send(res, 403, { errcode: 'M_FORBIDDEN' });
    return send(res, 200, room.state(user.userId, world.joined, world.widen));
  }
  const member = path.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state\/m\.room\.member\/([^/]+)$/);
  if (member && req.method === 'GET') {
    const room = world.rooms.get(member[1]!);
    const who = member[2]!;
    if (!room || !user || room.effective(user.userId, world.joined) !== 'join') return send(res, 403, { errcode: 'M_FORBIDDEN' });
    const membership = room.effective(who, world.joined);
    const record = room.members.get(who);
    if (!membership || !record) return send(res, 404, { errcode: 'M_NOT_FOUND' });
    return send(res, 200, { membership });
  }
  const members = path.match(/^\/_matrix\/client\/(?:v3|r0)\/rooms\/([^/]+)\/members$/);
  if (members && req.method === 'GET') {
    const room = world.rooms.get(members[1]!);
    if (!room || !user) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN' });
    const events = room.state(user.userId, world.joined, false).filter((e) => e.type === 'm.room.member' && e.content.membership !== 'leave');
    return send(res, 200, { chunk: events });
  }
  const summary = path.match(/^\/_matrix\/client\/unstable\/im\.nheko\.summary\/rooms\/([^/]+)\/summary$/);
  if (summary && req.method === 'GET') {
    const room = world.rooms.get(summary[1]!);
    if (!room) return send(res, 404, { errcode: 'M_NOT_FOUND' });
    let n = 0;
    for (const id of new Set([...room.members.keys(), ...[...world.joined].filter((k) => k.endsWith(`|${room.id}`)).map((k) => k.split('|')[0]!)])) {
      if (room.effective(id, world.joined) === 'join') n += 1;
    }
    return send(res, 200, { num_joined_members: n });
  }
  const threads = path.match(/^\/_matrix\/client\/v1\/rooms\/([^/]+)\/threads$/);
  if (threads) return send(res, 200, { chunk: [] });

  const join = path.match(/^\/_matrix\/client\/v3\/join\/([^/]+)$/);
  if (join && req.method === 'POST') {
    if (!user) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN' });
    const roomId = join[1]!;
    world.joined.add(`${user.userId}|${roomId}`);
    world.joins.push({ userId: user.userId, roomId });
    world.bump();
    return send(res, 200, { room_id: roomId });
  }

  if (path === '/_matrix/client/v3/sync' && req.method === 'GET') {
    if (!user) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN' });
    const since = url.searchParams.get('since');
    const timeout = Number(url.searchParams.get('timeout') ?? 0);
    if (since && Number(since) >= world.generation && timeout > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(timeout, 500));
        world.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const invite: Record<string, unknown> = {};
    const joinRooms: Record<string, unknown> = {};
    for (const room of world.rooms.values()) {
      const membership = room.effective(user.userId, world.joined);
      if (!membership) continue;
      const events = room.state(user.userId, world.joined, false);
      if (membership === 'invite') invite[room.id] = { invite_state: { events } };
      else joinRooms[room.id] = { state: { events }, timeline: { events: [], limited: false } };
    }
    const events = [...(world.account.get(user.userId)?.entries() ?? [])].map(([type, content]) => ({ type, content }));
    return send(res, 200, {
      next_batch: String(world.generation),
      account_data: { events },
      rooms: { invite, join: joinRooms },
      device_one_time_keys_count: {},
      to_device: { events: [] },
    });
  }

  if (path === '/_matrix/client/v3/keys/upload' || path === '/_matrix/client/v3/keys/query') return send(res, 200, { one_time_key_counts: {}, device_keys: {}, failures: {} });
  if (path.startsWith('/_matrix/client/v3/room_keys/version')) return send(res, 404, { errcode: 'M_NOT_FOUND' });
  if (path.includes('/filter')) return send(res, 200, { filter_id: 'f' });
  if (path === '/_matrix/client/v3/pushrules/') return send(res, 200, { global: { override: [], content: [], room: [], sender: [], underride: [] } });
  if (path.endsWith('/devices')) return send(res, 200, { devices: [] });
  return send(res, 200, {});
}

const dir = mkdtempSync(join(tmpdir(), 'channel-trust-'));
const dbPath = join(dir, 'invites.db');
let matrixUrl = '';
let inviteUrl = '';
const servers: { close: () => Promise<void> }[] = [];

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((e: unknown) => {
      if (!res.headersSent) send(res, 500, { error: (e as Error).message });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  servers.push({
    close: () => new Promise((resolve) => server.close(() => resolve())),
  });
  return `http://127.0.0.1:${port}`;
}

beforeAll(async () => {
  matrixUrl = await listen(matrixHandler);
  const store = openStore(dbPath);
  const app = createApp({
    cfg: {
      serverName: SERVER,
      publicUrl: 'http://127.0.0.1:5173',
      registrationToken: REGISTRATION_TOKEN,
      workspaceAlias: ALIAS,
      translate: null,
      translateDailyLimit: 0,
    },
    store,
    mx: matrixClient(matrixUrl),
    sendMail: async () => {},
    key: keyFrom(SECRET),
    confirmKey: keyFrom(SECRET, 'pasodrum-confirm-keys/v1', 'CONFIRM_KEY_SECRET'),
  });
  inviteUrl = await listen(app);
});

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  rmSync(dir, { recursive: true, force: true });
});

type Built = {
  workspace: Room;
  general: Room;
  client: Room;
  chat: Room;
  other: Room;
  otherChat: Room;
  hidden: Room;
  spoof: Room;
  absent: string;
  sneaky: string;
};

function build(): Built {
  world.reset();
  new DatabaseSync(dbPath).exec('DELETE FROM invites');
  const sofia = world.idOf('sofia');
  const jonas = world.idOf('jonas');
  const extra = world.idOf('extra');
  const workspace = world.add(new Room('!workspace:pasodrum.localhost', 'Pasodrum', sofia, { [jonas]: 10 }));
  workspace.join(sofia, 'Sofia Olsen');
  workspace.join(jonas, 'Jonas Berg', 10);
  const general = world.add(new Room('!general:pasodrum.localhost', 'general', sofia, { [jonas]: 10 }, { parents: [workspace.id] }));
  general.join(sofia, 'Sofia Olsen');
  general.join(jonas, 'Jonas Berg', 10);
  workspace.childIds.push(general.id);
  const client = world.add(new Room('!client:pasodrum.localhost', 'Nordlys', sofia, { [jonas]: 10 }, { space: 'client' }));
  client.join(sofia, 'Sofia Olsen');
  client.join(jonas, 'Jonas Berg', 10);
  const chat = world.add(new Room('!chat:pasodrum.localhost', 'chat', sofia, { [jonas]: 10 }, { parents: [client.id] }));
  chat.join(sofia, 'Sofia Olsen');
  chat.join(jonas, 'Jonas Berg', 10);
  client.childIds.push(chat.id);
  const other = world.add(new Room('!other:pasodrum.localhost', 'Other', sofia, { [jonas]: 10 }, { space: 'client' }));
  other.join(sofia, 'Sofia Olsen');
  other.join(jonas, 'Jonas Berg', 10);
  const otherChat = world.add(new Room('!otherchat:pasodrum.localhost', 'other chat', sofia, { [jonas]: 10 }, { parents: [other.id] }));
  otherChat.join(jonas, 'Jonas Berg', 10);
  other.childIds.push(otherChat.id);
  // Jonas created it (room version 12: the creator outranks everyone) and set Extra to staff level.
  const hidden = world.add(new Room('!hidden:pasodrum.localhost', 'hidden', jonas, { [extra]: 10 }));
  hidden.join(jonas, 'Jonas Berg');
  hidden.join(extra, 'Extra Account', 10);
  hidden.join(sofia, 'Sofia Olsen', 50);
  const spoof = world.add(new Room('!spoof:pasodrum.localhost', 'spoof', jonas, {}, { parents: [client.id] }));
  spoof.join(jonas, 'Jonas Berg');
  world.alias.set(ALIAS, workspace.id);
  const absent = '!absent:pasodrum.localhost';
  const sneaky = '!sneaky:pasodrum.localhost';
  return { workspace, general, client, chat, other, otherChat, hidden, spoof, absent, sneaky };
}

function field(body: Record<string, unknown> | null, key: string): string {
  const value = body?.[key];
  if (typeof value !== 'string') throw new Error(`missing ${key}`);
  return value;
}

async function api(token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${inviteUrl}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

let n = 0;
const email = () => `person${++n}@example.com`;

async function claimedRooms(code: string, userId: string) {
  const claim = await api(null, 'POST', `/api/invites/${code}/claim`, { name: 'Claimed Person', password: CLAIM_PASSWORD });
  expect(claim.status, JSON.stringify(claim.body)).toBe(200);
  const localpart = userId.slice(1, userId.indexOf(':'));
  const login = await fetch(`${matrixUrl}/_matrix/client/v3/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'm.login.password', identifier: { type: 'm.id.user', user: localpart }, password: CLAIM_PASSWORD }),
  });
  const session = (await login.json()) as { access_token: string };
  const data = await fetch(`${matrixUrl}/_matrix/client/v3/user/${encodeURIComponent(userId)}/account_data/${encodeURIComponent('work.pasodrum.invited')}`, {
    headers: { Authorization: `Bearer ${session.access_token}` },
  });
  expect(data.status).toBe(200);
  return (await data.json()) as { rooms: string[] };
}

function registered(address: string) {
  const localpart = `${address.replace('@', '_')}`;
  return world.users.has(localpart);
}

describe('channel ids on an invitation', () => {
  let rooms: Built;
  beforeEach(() => {
    rooms = build();
  });

  it('keeps a client invitation to a channel that client space lists', async () => {
    const address = email();
    const created = await api(world.token('jonas'), 'POST', '/api/invites', {
      email: address, role: 'client', spaceId: rooms.client.id, channelIds: [rooms.chat.id], locale: 'en',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const written = await claimedRooms(field(created.body, 'code'), field(created.body, 'userId'));
    expect(written.rooms).toEqual([rooms.client.id, rooms.chat.id]);
  });

  it('keeps a staff invitation to a channel the workspace lists', async () => {
    const address = email();
    const created = await api(world.token('sofia'), 'POST', '/api/invites', {
      email: address, role: 'staff', spaceId: rooms.workspace.id, channelIds: [rooms.general.id], locale: 'en',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const written = await claimedRooms(field(created.body, 'code'), field(created.body, 'userId'));
    expect(written.rooms).toEqual([rooms.workspace.id, rooms.general.id]);
  });

  it('still refuses an external invitation that names a room outside the workspace and its client spaces', async () => {
    const created = await api(world.token('sofia'), 'POST', '/api/invites', {
      email: email(), role: 'external', spaceId: rooms.workspace.id, channelIds: [rooms.hidden.id],
    });
    expect(created.status).toBe(403);
    expect(created.body).toEqual({ error: 'not-allowed' });
  });

  async function planted(role: string, token: string, spaceId: string, channelIds: string[], rogue: string) {
    const address = email();
    const created = await api(token, 'POST', '/api/invites', { email: address, role, spaceId, channelIds, locale: 'en' });
    let claimed: string[] | null = null;
    if (created.status === 201) claimed = (await claimedRooms(field(created.body, 'code'), field(created.body, 'userId'))).rooms;
    const stored = new DatabaseSync(dbPath).prepare('SELECT rooms FROM invites').all() as { rooms: string }[];
    return {
      status: created.status,
      registered: registered(address),
      claimed,
      stored: stored.map((row) => JSON.parse(row.rooms) as string[]),
      rogue,
    };
  }

  it('refuses a client invitation that names a room the staff member controls which that space does not list', async () => {
    const result = await planted('client', world.token('jonas'), rooms.client.id, [rooms.hidden.id], rooms.hidden.id);
    expect(result).toMatchObject({ status: 403, registered: false, claimed: null });
    expect(result.stored.some((ids) => ids.includes(rooms.hidden.id))).toBe(false);
  });

  it('refuses a staff invitation that names a room the admin controls which the workspace does not list', async () => {
    const result = await planted('staff', world.token('sofia'), rooms.workspace.id, [rooms.hidden.id], rooms.hidden.id);
    expect(result).toMatchObject({ status: 403, registered: false, claimed: null });
    expect(result.stored.some((ids) => ids.includes(rooms.hidden.id))).toBe(false);
  });

  it('refuses the legacy staff role the same way', async () => {
    const result = await planted('member', world.token('sofia'), rooms.workspace.id, [rooms.hidden.id], rooms.hidden.id);
    expect(result).toMatchObject({ status: 403, registered: false, claimed: null });
    expect(result.stored.some((ids) => ids.includes(rooms.hidden.id))).toBe(false);
  });

  it('refuses a room id that is not a room, a room the caller has not joined, a parent claim the space does not list, and a channel of another space', async () => {
    const cases: [string, string, string, string[]][] = [
      ['missing room', 'client', world.token('jonas'), [rooms.absent]],
      ['not joined', 'staff', world.token('sofia'), [rooms.otherChat.id]],
      ['parent claim', 'client', world.token('jonas'), [rooms.spoof.id]],
      ['other space', 'client', world.token('jonas'), [rooms.otherChat.id]],
      ['workspace channel on a client invite', 'client', world.token('jonas'), [rooms.general.id]],
    ];
    // Sofia is not in the other client space's channel.
    expect(rooms.otherChat.members.has(world.idOf('sofia'))).toBe(false);
    for (const [what, role, token, channelIds] of cases) {
      const spaceId = role === 'staff' ? rooms.workspace.id : rooms.client.id;
      const result = await planted(role, token, spaceId, channelIds, channelIds[0]!);
      expect(result.status, what).toBe(403);
      expect(result.registered, what).toBe(false);
      expect(result.claimed, what).toBeNull();
      expect(result.stored.some((ids) => ids.includes(channelIds[0]!)), what).toBe(false);
    }
  });

  it('refuses a listed channel mixed with a room the space does not list, and does not register the account', async () => {
    const result = await planted('client', world.token('jonas'), rooms.client.id, [rooms.chat.id, rooms.hidden.id], rooms.hidden.id);
    expect(result).toMatchObject({ status: 403, registered: false, claimed: null });
    expect(result.stored.some((ids) => ids.includes(rooms.hidden.id) || ids.includes(rooms.chat.id))).toBe(false);
  });

  it('does not revive an unchecked room from an open invite, and does not revoke that invite while refusing', async () => {
    const address = email();
    const first = await api(world.token('jonas'), 'POST', '/api/invites', {
      email: address, role: 'client', spaceId: rooms.client.id, channelIds: [rooms.chat.id],
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await api(world.token('jonas'), 'POST', '/api/invites', {
      email: address, role: 'client', spaceId: rooms.client.id, channelIds: [rooms.hidden.id],
    });
    const written = second.status === 403
      ? await claimedRooms(field(first.body, 'code'), field(first.body, 'userId'))
      : await claimedRooms(field(second.body, 'code'), field(second.body, 'userId'));
    expect({ status: second.status, rooms: written.rooms }).toEqual({ status: 403, rooms: [rooms.client.id, rooms.chat.id] });
  });

  it('writes the rooms from the request that were listed, not every child a later read of the space returns', async () => {
    rooms.client.injectChildren = [rooms.sneaky];
    world.widen = true;
    const address = email();
    const created = await api(world.token('jonas'), 'POST', '/api/invites', {
      email: address, role: 'client', spaceId: rooms.client.id, channelIds: [rooms.chat.id],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const written = await claimedRooms(field(created.body, 'code'), field(created.body, 'userId'));
    expect(written.rooms).toEqual([rooms.client.id, rooms.chat.id]);
    expect(written.rooms).not.toContain(rooms.sneaky);
  });
});

describe('a planted room becomes colleague trust', () => {
  type Session = { baseUrl: string; userId: string; deviceId: string; accessToken: string };
  type WorkspaceStore = { signOut(): Promise<void> };
  type CreateWorkspaceStore = (session: Session) => WorkspaceStore;
  let createWorkspaceStore: CreateWorkspaceStore;

  beforeAll(async () => {
    // A non-literal import so this package's typecheck does not compile the web app.
    const specifier = new URL('../../../apps/web/src/matrix/store.ts', import.meta.url).href;
    ({ createWorkspaceStore } = await (import(specifier) as Promise<{ createWorkspaceStore: CreateWorkspaceStore }>));
    const data = new Map<string, string>();
    globalThis.localStorage = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => void data.set(k, v),
      removeItem: (k) => void data.delete(k),
      clear: () => data.clear(),
      key: (i) => [...data.keys()][i] ?? null,
      length: 0,
    } as Storage;
  });

  async function attack(role: 'client' | 'staff') {
    const built = build();
    const space = role === 'client' ? built.client : built.workspace;
    const attacker = role === 'client' ? 'jonas' : 'sofia';
    const address = email();
    const created = await api(world.token(attacker), 'POST', '/api/invites', {
      email: address, role, spaceId: space.id, channelIds: [built.hidden.id], locale: 'en',
    });
    if (created.status !== 201) {
      return { status: created.status, registered: registered(address), claimed: null as string[] | null, joined: [] as string[] };
    }
    const userId = field(created.body, 'userId');
    const claimed = (await claimedRooms(field(created.body, 'code'), userId)).rooms;
    built.hidden.invite(userId, world.idOf(attacker));
    space.invite(userId, world.idOf(attacker));
    const dm = world.add(new Room(`!dm${++n}:pasodrum.localhost`, 'dm', world.idOf('extra'), {}));
    dm.join(world.idOf('extra'), 'Extra Account');
    const localpart = userId.slice(1, userId.indexOf(':'));
    const store = createWorkspaceStore({
      baseUrl: matrixUrl,
      userId,
      deviceId: `device-${localpart}`,
      accessToken: world.token(localpart),
    });
    const joined = new Set<string>();
    const seen = () => world.joins.filter((j) => j.userId === userId).map((j) => j.roomId);
    try {
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline && !seen().includes(built.hidden.id)) await new Promise((r) => setTimeout(r, 200));
      dm.invite(userId, world.idOf('extra'), true);
      world.bump();
      const dmDeadline = Date.now() + 20_000;
      while (Date.now() < dmDeadline && !seen().includes(dm.id)) await new Promise((r) => setTimeout(r, 200));
      for (const id of seen()) joined.add(id);
    } finally {
      await store.signOut();
    }
    return { status: created.status, registered: true, claimed, joined: [...joined] };
  }

  it('a staff member cannot make a new client auto-join a hidden room or an unencrypted direct message from an account outside the space', async () => {
    const result = await attack('client');
    expect(result).toEqual({ status: 403, registered: false, claimed: null, joined: [] });
  }, 90_000);

  it('an admin cannot make a new colleague auto-join a hidden room or an unencrypted direct message from an account outside the workspace', async () => {
    const result = await attack('staff');
    expect(result).toEqual({ status: 403, registered: false, claimed: null, joined: [] });
  }, 90_000);
});
