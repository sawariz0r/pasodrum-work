// Archive must make a client space's pages and issue tracker read-only below Admin.
// The homeserver check is Continuwuity 26.9.2's event auth (get_user_power_level, get_send_level,
// can_send_event, the joined-sender check, and the invite / already-invited join checks), with Ruma
// power-level defaults from the revision that release links (e7384f01).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Window } from 'happy-dom';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LEVEL, powerLevels } from './levels';
import { createWorkspaceStore, type DocsBoards, type DocsBoardsSnapshot, type Session, type WorkspaceStore } from './index';

vi.mock('./crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./crypto')>();
  const security = {
    state: () => ({ device: 'confirmed' as const, otherConfirmedDevices: 0, needsRecoveryKey: false }),
    init: async () => true,
    refresh: () => {},
    confirmed: async () => new Set<string>(),
    requestConfirmation: () => {},
    acceptConfirmation: () => {},
    declineConfirmation: () => {},
    confirmEmoji: () => {},
    dismissConfirmation: () => {},
    useRecoveryKey: async () => {},
    newRecoveryKey: async () => 'unused',
    resetEncryption: async () => 'unused',
    signOutRisk: async () => 'none' as const,
    requestPersonConfirmation: () => {},
    personConfirmed: async () => false,
    hasSignedDevice: async () => false,
    deviceVerified: async () => false,
    useHere: () => {},
    stop: () => {},
  };
  return { ...actual, createSecurity: () => security };
});

const SERVER_NAME = 'pasodrum.localhost';
const ADMIN = `@admin:${SERVER_NAME}`;
const CLIENT = `@client:${SERVER_NAME}`;
const STAFF = `@staff:${SERVER_NAME}`;
const TOKENS: Record<string, string> = { 'admin-token': ADMIN, 'client-token': CLIENT, 'staff-token': STAFF };
const UPDATE = 'work.pasodrum.docs.update';
const SNAPSHOT = 'work.pasodrum.docs.snapshot';
const ISSUE = 'work.pasodrum.boards.issue';
const DESCRIPTION = 'work.pasodrum.boards.description';
const COLUMNS = 'work.pasodrum.boards.columns';
const PAGE = 'work.pasodrum.docs.page';
type Content = Record<string, unknown>;
type MxEvent = {
  type: string;
  state_key?: string;
  sender: string;
  event_id: string;
  origin_server_ts: number;
  content: Content;
  room_id: string;
  seq: number;
};

const stateKeyOf = (ev: MxEvent) => `${ev.type}|${ev.state_key ?? ''}`;

class Room {
  readonly state = new Map<string, MxEvent>();
  readonly timeline: MxEvent[] = [];
  constructor(readonly id: string) {}
  get(type: string, key = ''): MxEvent | undefined {
    return this.state.get(`${type}|${key}`);
  }
  membership(userId: string): string {
    const m = this.get('m.room.member', userId)?.content.membership;
    return typeof m === 'string' ? m : 'leave';
  }
}

type Attempt = { userId: string; roomId: string; type: string; stateKey?: string; status: number; stored: boolean };

class Homeserver {
  readonly rooms = new Map<string, Room>();
  readonly attempts: Attempt[] = [];
  private seq = 0;
  private n = 0;
  private readonly account = new Map<string, Map<string, Content>>();
  private readonly cursors = new Map<string, number>();
  private readonly waiters = new Set<(userId: string) => void>();

  constructor() {
    const spacePl = powerLevels('client', 'space', { [STAFF]: LEVEL.staff });
    const channelPl = powerLevels('client', 'channel', { [STAFF]: LEVEL.staff });
    const workspacePl = powerLevels('workspace', 'space', { [STAFF]: LEVEL.staff });
    this.seed('!ws', ADMIN, { type: 'm.space' }, workspacePl, 'Pasodrum', [ADMIN, STAFF]);
    this.seed('!sp', ADMIN, { type: 'm.space' }, spacePl, 'Nordlys', [ADMIN, CLIENT, STAFF], { kind: 'client' });
    this.seed('!ch', ADMIN, {}, channelPl, 'general', [ADMIN, CLIENT, STAFF]);
    this.putState('!sp', ADMIN, 'm.space.child', '!ch', { via: [SERVER_NAME] }, true);
    this.putState('!ch', ADMIN, 'm.space.parent', '!sp', { via: [SERVER_NAME], canonical: true }, true);
    this.putState('!ch', ADMIN, 'm.room.join_rules', '', { join_rule: 'restricted', allow: [{ type: 'm.room_membership', room_id: '!sp' }] }, true);
  }

  private id(prefix: string) {
    this.n += 1;
    return `${prefix}${this.n}`;
  }

  private event(roomId: string, sender: string, type: string, content: Content, stateKey?: string): MxEvent {
    this.seq += 1;
    return {
      type,
      ...(stateKey !== undefined ? { state_key: stateKey } : {}),
      sender,
      event_id: `$${this.id('e')}`,
      origin_server_ts: Date.now(),
      content,
      room_id: roomId,
      seq: this.seq,
    };
  }

  private apply(room: Room, ev: MxEvent) {
    if (ev.state_key !== undefined) room.state.set(stateKeyOf(ev), ev);
    else room.timeline.push(ev);
    for (const wake of this.waiters) wake(ev.sender);
    for (const userId of new Set(Object.values(TOKENS))) if (room.membership(userId) === 'join' || room.membership(userId) === 'invite') for (const wake of this.waiters) wake(userId);
  }

  /** Room version 12: the create sender is a creator and outranks every level. */
  private userLevel(room: Room, userId: string): number {
    const create = room.get('m.room.create', '');
    const version = create?.content.room_version;
    const v12 = (typeof version === 'string' && (Number(version) >= 12 || version.includes('hydra'))) || typeof version === 'number';
    const extra = Array.isArray(create?.content.additional_creators) ? (create.content.additional_creators as string[]) : [];
    if (v12 && create && (create.sender === userId || extra.includes(userId))) return Infinity;
    const pl = room.get('m.room.power_levels', '')?.content;
    if (!pl) return create?.sender === userId ? 100 : 0;
    const users = (pl.users ?? {}) as Record<string, unknown>;
    if (typeof users[userId] === 'number') return users[userId];
    return typeof pl.users_default === 'number' ? pl.users_default : 0;
  }

  /** Explicit `events[type]` wins; otherwise state_default (50) or events_default (0). */
  private sendLevel(room: Room, type: string, stateKey: string | undefined): number {
    const pl = room.get('m.room.power_levels', '')?.content;
    if (!pl) return stateKey !== undefined ? 50 : 0;
    const events = (pl.events ?? {}) as Record<string, unknown>;
    if (typeof events[type] === 'number') return events[type];
    if (stateKey !== undefined) return typeof pl.state_default === 'number' ? pl.state_default : 50;
    return typeof pl.events_default === 'number' ? pl.events_default : 0;
  }

  private allowSend(room: Room, userId: string, type: string, stateKey?: string): boolean {
    if (room.membership(userId) !== 'join') return false;
    if (stateKey?.startsWith('@') && stateKey !== userId) return false;
    return this.userLevel(room, userId) >= this.sendLevel(room, type, stateKey);
  }

  private putState(roomId: string, sender: string, type: string, stateKey: string, content: Content, trusted: boolean): MxEvent | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    if (!trusted && !this.allowSend(room, sender, type, stateKey)) return null;
    const ev = this.event(roomId, sender, type, content, stateKey);
    this.apply(room, ev);
    return ev;
  }

  private seed(id: string, creator: string, creation: Content, levels: Content, name: string, members: string[], space?: Content) {
    const room = new Room(id);
    this.rooms.set(id, room);
    const create = this.event(id, creator, 'm.room.create', { room_version: '12', ...creation }, '');
    this.apply(room, create);
    for (const userId of members) this.apply(room, this.event(id, userId, 'm.room.member', { membership: 'join' }, userId));
    this.apply(room, this.event(id, creator, 'm.room.power_levels', levels, ''));
    this.apply(room, this.event(id, creator, 'm.room.name', { name }, ''));
    this.apply(room, this.event(id, creator, 'm.room.history_visibility', { history_visibility: 'shared' }, ''));
    this.apply(room, this.event(id, creator, 'm.room.join_rules', { join_rule: 'restricted', allow: [{ type: 'm.room_membership', room_id: id === '!ws' ? '!ws' : '!sp' }] }, ''));
    if (space) this.apply(room, this.event(id, creator, 'work.pasodrum.space', space, ''));
  }

  private inviteLevel(room: Room): number {
    const pl = room.get('m.room.power_levels', '')?.content;
    return typeof pl?.invite === 'number' ? pl.invite : 0;
  }

  invite(roomId: string, sender: string, userId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.membership(sender) !== 'join') return false;
    const current = room.membership(userId);
    if (current === 'join' || current === 'ban') return false;
    if (this.userLevel(room, sender) < this.inviteLevel(room)) return false;
    return !!this.putState(roomId, sender, 'm.room.member', userId, { membership: 'invite' }, true);
  }

  join(roomId: string, userId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.membership(userId) === 'ban') return false;
    const current = room.membership(userId);
    if (current === 'join') return true;
    const rules = room.get('m.room.join_rules', '')?.content ?? {};
    const rule = rules.join_rule;
    const invited = current === 'invite';
    if (rule === 'public' || invited) {
      this.putState(roomId, userId, 'm.room.member', userId, { membership: 'join' }, true);
      return true;
    }
    if (rule !== 'restricted') return false;
    const allow = Array.isArray(rules.allow) ? (rules.allow as { type?: string; room_id?: string }[]) : [];
    const inRoom = allow.some((a) => a.type === 'm.room_membership' && !!a.room_id && this.rooms.get(a.room_id)?.membership(userId) === 'join');
    const needed = this.inviteLevel(room);
    const authoriser = [...room.state.values()].some((ev) => ev.type === 'm.room.member' && ev.content.membership === 'join' && this.userLevel(room, ev.state_key!) >= needed);
    if (!inRoom || !authoriser) return false;
    this.putState(roomId, userId, 'm.room.member', userId, { membership: 'join', join_authorised_via_users_server: ADMIN }, true);
    return true;
  }

  send(roomId: string, userId: string, type: string, content: Content, stateKey?: string): { status: number; event_id?: string } {
    const room = this.rooms.get(roomId);
    const allowed = !!room && (stateKey !== undefined ? this.allowSend(room, userId, type, stateKey) : this.allowSend(room, userId, type, undefined));
    if (!room || !allowed) {
      this.attempts.push({ userId, roomId, type, ...(stateKey !== undefined ? { stateKey } : {}), status: 403, stored: false });
      return { status: 403 };
    }
    const ev = this.event(roomId, userId, type, content, stateKey);
    this.apply(room, ev);
    this.attempts.push({ userId, roomId, type, ...(stateKey !== undefined ? { stateKey } : {}), status: 200, stored: true });
    return { status: 200, event_id: ev.event_id };
  }

  createRoom(creator: string, body: Content): string {
    const id = `!${this.id('r')}:${SERVER_NAME}`;
    const room = new Room(id);
    this.rooms.set(id, room);
    const creation = (body.creation_content ?? {}) as Content;
    this.apply(room, this.event(id, creator, 'm.room.create', { room_version: '12', ...creation }, ''));
    this.apply(room, this.event(id, creator, 'm.room.member', { membership: 'join' }, creator));
    const levels = (body.power_level_content_override ?? { users_default: 0, events_default: 0, state_default: 50, users: {} }) as Content;
    this.apply(room, this.event(id, creator, 'm.room.power_levels', levels, ''));
    if (typeof body.name === 'string') this.apply(room, this.event(id, creator, 'm.room.name', { name: body.name }, ''));
    const initial = Array.isArray(body.initial_state) ? (body.initial_state as { type: string; state_key?: string; content?: Content }[]) : [];
    for (const ev of initial) {
      if (!this.allowSend(room, creator, ev.type, ev.state_key ?? '')) continue;
      this.apply(room, this.event(id, creator, ev.type, ev.content ?? {}, ev.state_key ?? ''));
    }
    return id;
  }

  private visible(userId: string, room: Room) {
    const m = room.membership(userId);
    return m === 'join' || m === 'invite';
  }

  sync(userId: string, since: number) {
    const join: Record<string, unknown> = {};
    const invite: Record<string, unknown> = {};
    for (const room of this.rooms.values()) {
      const membership = room.membership(userId);
      if (membership !== 'join' && membership !== 'invite') continue;
      const fresh = [...room.state.values(), ...room.timeline].filter((ev) => ev.seq > since && this.visible(userId, room));
      if (since > 0 && !fresh.length && membership === 'join') continue;
      const stateEvents = [...room.state.values()].sort((a, b) => a.seq - b.seq);
      const wire = (ev: MxEvent) => ({ ...ev });
      if (membership === 'invite') {
        invite[room.id] = { invite_state: { events: stateEvents.filter((ev) => ev.type === 'm.room.member' || ev.type === 'm.room.name' || ev.type === 'm.room.create').map(wire) } };
        continue;
      }
      const events = since === 0 ? [] : fresh.sort((a, b) => a.seq - b.seq).map(wire);
      join[room.id] = {
        state: { events: (since === 0 ? stateEvents : stateEvents.filter((ev) => ev.seq > since && !room.timeline.includes(ev))).map(wire) },
        timeline: { events, prev_batch: 'p0', limited: false },
        unread_notifications: { notification_count: 0, highlight_count: 0 },
        summary: { 'm.joined_member_count': [...room.state.values()].filter((ev) => ev.type === 'm.room.member' && ev.content.membership === 'join').length },
        ephemeral: { events: [] },
        account_data: { events: [] },
      };
    }
    const data = this.account.get(userId);
    return {
      next_batch: String(this.seq),
      rooms: { join, invite, leave: {} },
      account_data: { events: data ? [...data.entries()].map(([type, content]) => ({ type, content })) : [] },
    };
  }

  async syncResponse(userId: string, since: number, timeout: number) {
    const ready = () => {
      if (since === 0) return true;
      for (const room of this.rooms.values()) {
        if (!this.visible(userId, room)) continue;
        if ([...room.state.values(), ...room.timeline].some((ev) => ev.seq > since)) return true;
      }
      return false;
    };
    if (!ready() && timeout > 0) {
      await new Promise<void>((resolve) => {
        const pending: { timer?: ReturnType<typeof setTimeout> } = {};
        const onWake = (id: string) => {
          if (id === userId) done();
        };
        const done = () => {
          clearTimeout(pending.timer);
          this.waiters.delete(onWake);
          resolve();
        };
        pending.timer = setTimeout(done, Math.min(timeout, 30_000));
        this.waiters.add(onWake);
      });
    }
    const body = this.sync(userId, since);
    this.cursors.set(userId, this.seq);
    return body;
  }

  setAccountData(userId: string, type: string, content: Content) {
    const data = this.account.get(userId) ?? new Map<string, Content>();
    data.set(type, content);
    this.account.set(userId, data);
    this.seq += 1;
    for (const wake of this.waiters) wake(userId);
  }

  hierarchy(userId: string, roomId: string) {
    const room = this.rooms.get(roomId);
    if (!room || room.membership(userId) !== 'join') return null;
    const rooms = [room];
    for (const ev of room.state.values()) {
      if (ev.type !== 'm.space.child' || !(ev.content.via as unknown[] | undefined)?.length) continue;
      const child = ev.state_key ? this.rooms.get(ev.state_key) : undefined;
      if (child) rooms.push(child);
    }
    return {
      rooms: rooms.map((r) => ({
        room_id: r.id,
        name: (r.get('m.room.name', '')?.content.name as string | undefined) ?? '',
        room_type: r.get('m.room.create', '')?.content.type,
        num_joined_members: 1,
      })),
    };
  }
}

const hs = new Homeserver();
let base = '';
const stores: WorkspaceStore[] = [];

function userOf(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return TOKENS[token] ?? null;
}

async function readBody(req: IncomingMessage): Promise<Content> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Content;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const raw = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) });
  res.end(raw);
}

const forbidden = { errcode: 'M_FORBIDDEN', error: 'forbidden' };
const missing = { errcode: 'M_NOT_FOUND', error: 'not found' };

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const userId = userOf(req);
  if (url.pathname.startsWith('/api/invites/confirm')) return sendJson(res, 403, { error: 'staff' });
  if (!userId && url.pathname !== '/_matrix/client/versions') return sendJson(res, 401, { errcode: 'M_UNKNOWN_TOKEN', error: 'unknown' });
  if (url.pathname === '/_matrix/client/versions') return sendJson(res, 200, { versions: ['v1.11'] });
  if (url.pathname.endsWith('/sync') && userId) {
    const since = Number(url.searchParams.get('since') ?? '0');
    const timeout = Number(url.searchParams.get('timeout') ?? '0');
    const body = await hs.syncResponse(userId, Number.isFinite(since) ? since : 0, Number.isFinite(timeout) ? timeout : 0);
    return sendJson(res, 200, body);
  }
  if (url.pathname.includes('/profile/') && userId) return sendJson(res, 200, { displayname: userId.slice(1, userId.indexOf(':')) });
  if (url.pathname.endsWith('/pushrules/') || url.pathname.includes('/pushrules')) return sendJson(res, 200, { global: {} });
  if (req.method === 'POST' && url.pathname.endsWith('/createRoom') && userId) {
    const roomId = hs.createRoom(userId, await readBody(req));
    return sendJson(res, 200, { room_id: roomId });
  }
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const roomsAt = parts.indexOf('rooms');
  const joinAt = parts.indexOf('join');
  if (req.method === 'POST' && joinAt >= 0 && userId) {
    const roomId = parts[joinAt + 1]!;
    if (!hs.join(roomId, userId)) return sendJson(res, 403, forbidden);
    return sendJson(res, 200, { room_id: roomId });
  }
  if (roomsAt < 0) {
    if (req.method === 'PUT' && parts.includes('account_data') && userId) {
      hs.setAccountData(userId, parts.at(-1)!, await readBody(req));
      return sendJson(res, 200, {});
    }
    if (req.method === 'POST' && url.pathname.endsWith('/logout')) return sendJson(res, 200, {});
    if (url.pathname.includes('/hierarchy') && userId) {
      const roomId = parts[parts.indexOf('rooms') + 1] ?? parts[parts.indexOf('hierarchy') - 1];
      const body = roomId ? hs.hierarchy(userId, roomId) : null;
      if (!body) return sendJson(res, 403, forbidden);
      return sendJson(res, 200, body);
    }
    return sendJson(res, 200, {});
  }
  const roomId = parts[roomsAt + 1]!;
  const room = hs.rooms.get(roomId);
  if (!room || !userId) return sendJson(res, 404, missing);
  const tail = parts.slice(roomsAt + 2);
  if (req.method === 'GET' && tail[0] === 'state' && tail.length >= 2) {
    const key = tail[2] ?? '';
    const ev = room.get(tail[1]!, key);
    if (!ev || room.membership(userId) !== 'join') return sendJson(res, ev ? 403 : 404, ev ? forbidden : missing);
    return sendJson(res, 200, ev.content);
  }
  if (req.method === 'PUT' && tail[0] === 'state' && tail.length >= 2) {
    const key = tail[2] ?? '';
    const result = hs.send(roomId, userId, tail[1]!, await readBody(req), key);
    if (result.status !== 200) return sendJson(res, 403, forbidden);
    return sendJson(res, 200, { event_id: result.event_id });
  }
  if (req.method === 'PUT' && tail[0] === 'send' && tail.length >= 3) {
    const result = hs.send(roomId, userId, tail[1]!, await readBody(req));
    if (result.status !== 200) return sendJson(res, 403, forbidden);
    return sendJson(res, 200, { event_id: result.event_id });
  }
  if (req.method === 'POST' && tail[0] === 'invite') {
    const body = await readBody(req);
    if (typeof body.user_id !== 'string' || !hs.invite(roomId, userId, body.user_id)) return sendJson(res, 403, forbidden);
    return sendJson(res, 200, {});
  }
  if (req.method === 'GET' && tail[0] === 'hierarchy') {
    const body = hs.hierarchy(userId, roomId);
    if (!body) return sendJson(res, 403, forbidden);
    return sendJson(res, 200, body);
  }
  if (req.method === 'GET' && tail[0] === 'members') {
    const events = [...room.state.values()].filter((ev) => ev.type === 'm.room.member');
    return sendJson(res, 200, { chunk: events });
  }
  if (req.method === 'GET' && tail[0] === 'messages') return sendJson(res, 200, { chunk: [], end: url.searchParams.get('from') ?? 'm1' });
  if (req.method === 'GET' && tail[0] === 'threads') return sendJson(res, 200, { chunk: [] });
  if (req.method === 'GET' && tail[0] === 'state' && tail.length === 1) return sendJson(res, 200, [...room.state.values()]);
  return sendJson(res, 200, {});
}

type Account = { session: Session; store: WorkspaceStore };

async function open(token: string, userId: string): Promise<Account> {
  const session: Session = { baseUrl: base, userId, deviceId: 'DEV', accessToken: token };
  const store = createWorkspaceStore(session);
  stores.push(store);
  await untilStore(store, (s) => s.connection === 'online' && s.spaces.length > 0);
  return { session, store };
}

function untilStore<T>(store: WorkspaceStore, pick: (s: ReturnType<WorkspaceStore['getSnapshot']>) => T | undefined | false, ms = 20_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const v = pick(store.getSnapshot());
      if (v === undefined || v === false) return;
      stop();
      clearTimeout(timer);
      resolve(v);
    };
    const stop = store.subscribe(check);
    const timer = setTimeout(() => {
      stop();
      reject(new Error('timed out waiting for the store'));
    }, ms);
    check();
  });
}

function untilDocs<T>(db: DocsBoards, pick: (s: DocsBoardsSnapshot) => T | undefined | false, ms = 20_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const v = pick(db.getSnapshot());
      if (v === undefined || v === false) return;
      stop();
      clearTimeout(timer);
      resolve(v);
    };
    const stop = db.subscribe(check);
    const timer = setTimeout(() => {
      stop();
      reject(new Error('timed out waiting for docs'));
    }, ms);
    check();
  });
}

async function authed(token: string, method: string, path: string, body?: Content) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.status;
}

const E = encodeURIComponent;
let admin: Account;
let client: Account;
let staff: Account;
let pageId = '';
let projectId = '';
let issueId = '';
const spaceId = '!sp';
const channelId = '!ch';

beforeAll(async () => {
  const server = createServer((req, res) => {
    void handle(req, res).catch((e: unknown) => {
      console.error(e);
      if (!res.headersSent) sendJson(res, 500, { errcode: 'M_UNKNOWN', error: 'failed' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
  globalThis.location = { origin: base } as Location;
  globalThis.DOMParser = new Window().DOMParser as unknown as typeof DOMParser;
  [admin, staff, client] = await Promise.all([open('admin-token', ADMIN), open('staff-token', STAFF), open('client-token', CLIENT)]);
  pageId = await admin.store.docsBoards.createPage({ spaceId, title: 'Brief' });
  projectId = await admin.store.docsBoards.createProject({ spaceId, name: 'Launch', colour: '#0F766E', columns: ['todo', 'doing', 'done'].map((id) => ({ id, title: id })) });
  expect(await authed('admin-token', 'POST', `/_matrix/client/v3/rooms/${E(pageId)}/invite`, { user_id: CLIENT })).toBe(200);
  expect(await authed('admin-token', 'POST', `/_matrix/client/v3/rooms/${E(projectId)}/invite`, { user_id: CLIENT })).toBe(200);
  expect(await authed('admin-token', 'POST', `/_matrix/client/v3/rooms/${E(projectId)}/invite`, { user_id: STAFF })).toBe(200);
  await client.store.docsBoards.ensureProjects();
  await untilDocs(client.store.docsBoards, (s) => s.projects[spaceId]?.find((p) => p.id === projectId && !p.loading));
  issueId = await client.store.docsBoards.createIssue(projectId, { title: 'Before archive', column: 'todo' });
  await untilDocs(client.store.docsBoards, (s) => s.projects[spaceId]?.find((p) => p.id === projectId)?.issues.some((i) => i.id === issueId && i.title === 'Before archive'));
  const session = await client.store.docsBoards.openPage(pageId);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('page did not load')), 20_000);
    const stop = session.subscribe(() => {
      if (session.getState().status === 'loading') return;
      clearTimeout(timer);
      stop();
      if (session.getState().status === 'ready') resolve();
      else reject(new Error('page failed'));
    });
    if (session.getState().status === 'ready') {
      clearTimeout(timer);
      stop();
      resolve();
    }
  });
  session.close();
  expect(await authed('client-token', 'PUT', `/_matrix/client/v3/rooms/${E(channelId)}/send/m.room.message/before`, { msgtype: 'm.text', body: 'before' })).toBe(200);
  await untilDocs(admin.store.docsBoards, (s) => s.projects[spaceId]?.find((p) => p.id === projectId && !p.loading));
  await untilDocs(client.store.docsBoards, (s) => s.pages[spaceId]?.roots.some((p) => p.id === pageId));
  for (let i = 0; i < 40; i++) {
    await admin.store.setArchived(spaceId, true);
    if (hs.rooms.get(projectId)!.get('m.room.power_levels', '')?.content.events_default === LEVEL.admin) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await untilStore(client.store, (s) => s.spaces.find((sp) => sp.id === spaceId)?.archived === true);
  const channelLevels = hs.rooms.get(channelId)!.get('m.room.power_levels', '')!.content;
  const projectLevels = hs.rooms.get(projectId)!.get('m.room.power_levels', '')!.content;
  expect(channelLevels.events_default).toBe(LEVEL.admin);
  expect(projectLevels.events_default).toBe(LEVEL.admin);
  expect(await authed('client-token', 'PUT', `/_matrix/client/v3/rooms/${E(channelId)}/send/m.room.message/after-channel`, { msgtype: 'm.text', body: 'nope' })).toBe(403);
}, 90_000);

afterAll(async () => {
  await Promise.all(stores.map((s) => s.signOut().catch(() => {})));
});

async function attempt(run: () => Promise<unknown>, type: string, roomId: string, userId: string) {
  const from = hs.attempts.length;
  let threw: unknown;
  try {
    await run();
  } catch (e) {
    threw = e;
  }
  const hit = hs.attempts.slice(from).find((a) => a.type === type && a.roomId === roomId && a.userId === userId);
  return { threw, hit };
}

describe('archived client space document writes', () => {
  it('refuses a client work.pasodrum.docs.update in a page room, and restores it on unarchive', async () => {
    const page = await client.store.docsBoards.openPage(pageId);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('page did not reload')), 20_000);
      const done = () => {
        if (page.getState().status !== 'ready') return;
        clearTimeout(timer);
        stop();
        resolve();
      };
      const stop = page.subscribe(done);
      done();
    });
    const from = hs.attempts.length;
    page.doc.getText('t').insert(0, 'rewritten after archive');
    const hit = await new Promise<Attempt | undefined>((resolve, reject) => {
      const pending: { poll?: ReturnType<typeof setInterval> } = {};
      const timer = setTimeout(() => {
        clearInterval(pending.poll);
        reject(new Error('the page edit was never sent'));
      }, 10_000);
      pending.poll = setInterval(() => {
        const found = hs.attempts.slice(from).find((a) => a.userId === CLIENT && a.roomId === pageId && a.type === UPDATE);
        if (!found) return;
        clearTimeout(timer);
        clearInterval(pending.poll);
        resolve(found);
      }, 50);
    });
    expect(hit?.status).toBe(403);
    expect(hit?.stored).toBe(false);
    page.close();
    await admin.store.setArchived(spaceId, false);
    const again = await authed('client-token', 'PUT', `/_matrix/client/v3/rooms/${E(pageId)}/send/${UPDATE}/restored`, { update: 'AAA' });
    expect(again).toBe(200);
    await admin.store.setArchived(spaceId, true);
    await untilStore(client.store, (s) => s.spaces.find((sp) => sp.id === spaceId)?.archived === true);
  }, 40_000);

  it('refuses a client work.pasodrum.docs.snapshot in that page room', async () => {
    const before = hs.rooms.get(pageId)!.get(SNAPSHOT, '')?.content;
    const status = await authed('client-token', 'PUT', `/_matrix/client/v3/rooms/${E(pageId)}/state/${SNAPSHOT}/`, { url: 'mxc://pasodrum.localhost/snap', upto: '$e1' });
    expect(status).toBe(403);
    expect(hs.rooms.get(pageId)!.get(SNAPSHOT, '')?.content).toEqual(before);
  });

  it('refuses a client rewriting the page room while it stays a member', async () => {
    const status = await authed('client-token', 'PUT', `/_matrix/client/v3/rooms/${E(pageId)}/send/m.room.message/page-msg`, { msgtype: 'm.text', body: 'still open' });
    expect(status).toBe(403);
  });

  it('refuses a client work.pasodrum.boards.issue update, including the store path the board uses', async () => {
    const direct = await authed('client-token', 'PUT', `/_matrix/client/v3/rooms/${E(projectId)}/state/${ISSUE}/${E(issueId)}`, { title: 'Changed after archive', column: 'todo', order: 'a0', n: 1 });
    const updated = await attempt(() => client.store.docsBoards.updateIssue(projectId, issueId, { title: 'Changed through the app' }), ISSUE, projectId, CLIENT);
    const moved = await attempt(() => client.store.docsBoards.moveIssue(projectId, issueId, { column: 'doing' }), ISSUE, projectId, CLIENT);
    const deleted = await attempt(() => client.store.docsBoards.deleteIssue(projectId, issueId), ISSUE, projectId, CLIENT);
    expect(direct).toBe(403);
    expect(updated.hit?.status).toBe(403);
    expect(updated.hit?.stored).toBe(false);
    expect(updated.threw).toBeTruthy();
    expect(moved.hit?.status).toBe(403);
    expect(moved.threw).toBeTruthy();
    expect(deleted.hit?.status).toBe(403);
    expect(deleted.threw).toBeTruthy();
    await untilDocs(admin.store.docsBoards, (s) => s.projects[spaceId]?.find((p) => p.id === projectId)?.issues.find((i) => i.id === issueId)?.title === 'Before archive').catch(() => undefined);
    const seen = admin.store.docsBoards.getSnapshot().projects[spaceId]?.find((p) => p.id === projectId)?.issues.find((i) => i.id === issueId);
    expect(seen?.title).toBe('Before archive');
  });

  it('refuses a client work.pasodrum.boards.description write', async () => {
    const { threw, hit } = await attempt(() => client.store.docsBoards.setDescription(projectId, issueId, { body: 'secret edit' }), DESCRIPTION, projectId, CLIENT);
    expect(hit?.status).toBe(403);
    expect(threw).toBeTruthy();
    expect(hit?.stored).toBe(false);
  });

  it('refuses a client changing the page tree and creating another page', async () => {
    const renamed = await attempt(() => client.store.docsBoards.renamePage(pageId, 'Hijacked'), PAGE, spaceId, CLIENT);
    const moved = await attempt(() => client.store.docsBoards.movePage(pageId, {}), PAGE, spaceId, CLIENT);
    const linked = await attempt(() => client.store.docsBoards.setPageLinks(pageId, []), PAGE, spaceId, CLIENT);
    const created = await attempt(() => client.store.docsBoards.createPage({ spaceId, title: 'After' }), PAGE, spaceId, CLIENT);
    const removed = await attempt(() => client.store.docsBoards.deletePage(pageId), PAGE, spaceId, CLIENT);
    expect(renamed.hit?.status).toBe(403);
    expect(renamed.threw).toBeTruthy();
    expect(moved.hit?.status).toBe(403);
    expect(moved.threw).toBeTruthy();
    expect(linked.hit?.status).toBe(403);
    expect(linked.threw).toBeTruthy();
    expect(created.hit?.status).toBe(403);
    expect(created.threw).toBeTruthy();
    expect(removed.hit?.status).toBe(403);
    expect(removed.threw).toBeTruthy();
  });

  it('refuses staff column and project writes that stay below Admin', async () => {
    await staff.store.docsBoards.ensureProjects();
    await untilDocs(staff.store.docsBoards, (s) => s.projects[spaceId]?.find((p) => p.id === projectId && !p.loading));
    const column = await attempt(() => staff.store.docsBoards.createColumn(projectId, 'Sneaked'), COLUMNS, projectId, STAFF);
    const renamed = await attempt(() => staff.store.docsBoards.renameColumn(projectId, 'todo', 'Mine'), COLUMNS, projectId, STAFF);
    const project = await attempt(
      () => staff.store.docsBoards.createProject({ spaceId, name: 'After', colour: '#BE123C', columns: [{ id: 'todo', title: 'Todo' }] }),
      'm.space.child',
      spaceId,
      STAFF,
    );
    expect(column.hit?.status).toBe(403);
    expect(column.hit?.stored).toBe(false);
    expect(column.threw).toBeTruthy();
    expect(renamed.hit?.status).toBe(403);
    expect(renamed.threw).toBeTruthy();
    expect(project.hit?.status).toBe(403);
    expect(project.threw).toBeTruthy();
  });
});
