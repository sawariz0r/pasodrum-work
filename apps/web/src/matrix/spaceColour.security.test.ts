import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixEvent, PendingEventOrdering, Room, type MatrixClient } from 'matrix-js-sdk';
import { createWorkspaceStore } from './store';
import type { Session, WorkspaceStore } from './types';
import { LEVEL } from './levels';

const SWATCHES = ['#2F4A6D', '#7A4B2A', '#5B3E8C', '#1F6F5C', '#9A3B3B'] as const;
const READER = '@reader:pasodrum.test';
const ADMIN = '@admin:pasodrum.test';
const CLIENT_SPACE = '!client:pasodrum.test';
const WORKSPACE = '!workspace:pasodrum.test';
const SPACE_STATE = 'work.pasodrum.space';

/** Strings a browser will request when they are used as `background: var(--tile-bg)`. */
const UNSAFE = [
  'url(http://127.0.0.1/space-colour)',
  'url("http://127.0.0.1/space-colour")',
  'URL(http://127.0.0.1/space-colour)',
  '#2F4A6D url(http://127.0.0.1/space-colour)',
  '  url(http://127.0.0.1/space-colour)',
  'image-set(url("http://127.0.0.1/space-colour") 1x)',
  '\\75 rl(http://127.0.0.1/space-colour)',
  '#123456',
] as const;

const h = vi.hoisted(() => ({
  rooms: [] as Room[],
  client: undefined as MatrixClient | undefined,
  created: [] as Array<Record<string, unknown>>,
  sent: [] as Array<{ roomId: string; type: string; content: Record<string, unknown>; stateKey: string }>,
}));

function isSwatch(value: unknown): value is string {
  return typeof value === 'string' && SWATCHES.some((hex) => hex.toLowerCase() === value.toLowerCase());
}

function noProbe(value: unknown) {
  const text = JSON.stringify(value);
  expect(text.toLowerCase()).not.toContain('url(');
  expect(text).not.toContain('127.0.0.1');
  expect(text).not.toContain('\\75');
}

function stateEvent(roomId: string, type: string, stateKey: string, content: Record<string, unknown>, sender: string, id: string) {
  return new MatrixEvent({ type, state_key: stateKey, content, sender, room_id: roomId, event_id: id });
}

function makeSpace(roomId: string, name: string, kind: 'client' | 'workspace', colour: string | undefined, me: string, creator: string) {
  const client = h.client;
  if (!client) throw new Error('no client');
  const room = new Room(roomId, client, me, { pendingEventOrdering: PendingEventOrdering.Detached });
  const space: Record<string, unknown> = { kind };
  if (colour) space.colour = colour;
  room.currentState.setStateEvents([
    stateEvent(roomId, 'm.room.create', '', { type: 'm.space', room_version: '12' }, creator, `${roomId}-create`),
    stateEvent(roomId, SPACE_STATE, '', space, creator, `${roomId}-space`),
    stateEvent(roomId, 'm.room.name', '', { name }, creator, `${roomId}-name`),
    stateEvent(roomId, 'm.room.member', me, { membership: 'join' }, creator, `${roomId}-member`),
    stateEvent(
      roomId,
      'm.room.power_levels',
      '',
      { users: { [creator]: LEVEL.admin }, users_default: 0, state_default: LEVEL.admin, events_default: kind === 'workspace' ? LEVEL.admin : 0 },
      creator,
      `${roomId}-levels`,
    ),
  ]);
  room.recalculate();
  room.loadMembersIfNeeded = () => Promise.resolve(true);
  return room;
}

vi.mock('matrix-js-sdk', async () => {
  const actual = await vi.importActual<typeof import('matrix-js-sdk')>('matrix-js-sdk');

  const event = (roomId: string, type: string, stateKey: string, content: Record<string, unknown>, sender: string, id: string) =>
    new actual.MatrixEvent({ type, state_key: stateKey, content, sender, room_id: roomId, event_id: id });

  return {
    ...actual,
    createClient(opts: { baseUrl?: string; userId?: string; deviceId?: string; accessToken?: string }) {
      const userId = opts.userId ?? READER;
      const client = actual.createClient({
        baseUrl: opts.baseUrl ?? 'http://127.0.0.1:9',
        userId,
        deviceId: opts.deviceId,
        accessToken: opts.accessToken,
        fetchFn: () => Promise.reject(new Error('offline')),
      });
      h.client = client;
      h.rooms = [];
      client.getRooms = () => h.rooms;
      client.getRoom = ((id: string) => h.rooms.find((room) => room.roomId === id) ?? null) as MatrixClient['getRoom'];
      client.getAccountData = (() => undefined) as MatrixClient['getAccountData'];
      client.getProfileInfo = () => Promise.resolve({});
      client.initRustCrypto = () => Promise.resolve();
      client.getCrypto = () => ({}) as ReturnType<MatrixClient['getCrypto']>;
      client.startClient = () => {
        client.emit(actual.ClientEvent.Sync, actual.SyncState.Prepared, null);
        return Promise.resolve();
      };
      client.http.authedRequest = (() => Promise.resolve({ chunk: [] })) as MatrixClient['http']['authedRequest'];
      client.getJoinedRooms = () => Promise.resolve({ joined_rooms: h.rooms.map((room) => room.roomId) });
      const ok = () => Promise.resolve({});
      client.invite = ok as MatrixClient['invite'];
      client.kick = ok as MatrixClient['kick'];
      client.leave = ok as MatrixClient['leave'];
      client.forget = ok as MatrixClient['forget'];
      client.logout = () => Promise.resolve({});
      client.clearStores = () => Promise.resolve();
      client.stopClient = () => {};
      client.getStateEvent = (async (roomId: string, type: string, stateKey?: string) => {
        const found = h.rooms.find((room) => room.roomId === roomId)?.currentState.getStateEvents(type, stateKey ?? '');
        if (!found || Array.isArray(found)) {
          throw new actual.MatrixError({ errcode: 'M_NOT_FOUND' }, 404);
        }
        return found.getContent();
      }) as MatrixClient['getStateEvent'];
      client.sendStateEvent = (async (roomId: string, type: string, content: Record<string, unknown>, stateKey?: string) => {
        const key = stateKey ?? '';
        h.sent.push({ roomId, type, content, stateKey: key });
        const room = h.rooms.find((item) => item.roomId === roomId);
        const sent = event(roomId, type, key, content, userId, `$sent-${h.sent.length}`);
        room?.currentState.setStateEvents([sent]);
        room?.recalculate();
        (client.emit as (name: string, event: unknown) => void)(actual.RoomStateEvent.Events, sent);
        return { event_id: sent.getId() };
      }) as MatrixClient['sendStateEvent'];
      client.createRoom = (async (options: Record<string, unknown>) => {
        h.created.push(options);
        const id = `!made-${h.created.length}:pasodrum.test`;
        const room = new actual.Room(id, client, userId, { pendingEventOrdering: actual.PendingEventOrdering.Detached });
        const initial = Array.isArray(options.initial_state) ? (options.initial_state as Array<{ type: string; state_key?: string; content?: Record<string, unknown> }>) : [];
        const creation = (options.creation_content ?? {}) as Record<string, unknown>;
        room.currentState.setStateEvents([
          event(id, 'm.room.create', '', { room_version: '12', ...creation }, userId, `${id}-create`),
          event(id, 'm.room.name', '', { name: options.name ?? id }, userId, `${id}-name`),
          event(id, 'm.room.member', userId, { membership: 'join' }, userId, `${id}-member`),
          ...initial.map((item, index) => event(id, item.type, item.state_key ?? '', item.content ?? {}, userId, `${id}-init-${index}`)),
        ]);
        room.recalculate();
        room.loadMembersIfNeeded = () => Promise.resolve(true);
        h.rooms.push(room);
        return { room_id: id };
      }) as MatrixClient['createRoom'];
      return client;
    },
  };
});

const session = (userId: string): Session => ({
  baseUrl: 'http://127.0.0.1:9',
  userId,
  deviceId: 'DEVICE',
  accessToken: 'placeholder-token',
});

let store: WorkspaceStore | undefined;

afterEach(async () => {
  const current = store;
  store = undefined;
  h.rooms = [];
  h.created = [];
  h.sent = [];
  if (current) await current.signOut().catch(() => {});
});

async function open(scenario: 'read' | 'admin', userId: string, colour = '#2F4A6D') {
  h.created = [];
  h.sent = [];
  h.rooms = [];
  store = createWorkspaceStore(session(userId));
  if (scenario === 'read') h.rooms.push(makeSpace(CLIENT_SPACE, 'Nordlys', 'client', colour, userId, ADMIN));
  else {
    h.rooms.push(makeSpace(WORKSPACE, 'Pasodrum', 'workspace', undefined, userId, userId));
    h.rooms.push(makeSpace(CLIENT_SPACE, 'Nordlys', 'client', '#2F4A6D', userId, userId));
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  return store;
}

describe('space colour read from the space state event', () => {
  it.each(UNSAFE)('a joined client does not keep %j as the space colour', async (colour) => {
    const opened = await open('read', READER, colour);
    const room = h.rooms.find((item) => item.roomId === CLIENT_SPACE)!;
    const stored = room.currentState.getStateEvents(SPACE_STATE, '')?.getContent().colour;
    expect(stored).toBe(colour);
    const create = room.currentState.getStateEvents('m.room.create', '');
    expect(create?.getSender()).toBe(ADMIN);
    expect(create?.getContent().room_version).toBe('12');
    const levels = room.currentState.getStateEvents('m.room.power_levels', '')?.getContent() ?? {};
    expect(levels.state_default).toBe(LEVEL.admin);
    expect(levels.users?.[READER]).toBeUndefined();

    const space = opened.getSnapshot().spaces.find((item) => item.id === CLIENT_SPACE);
    expect(space?.kind).toBe('client');
    expect(space?.colour === undefined || isSwatch(space.colour)).toBe(true);
    noProbe(space);
  });

  it('keeps one of the five swatches', async () => {
    const opened = await open('read', READER, '#1F6F5C');
    expect(opened.getSnapshot().spaces.find((item) => item.id === CLIENT_SPACE)?.colour).toBe('#1F6F5C');
  });
});

describe('space colour written to the space state event', () => {
  it('stores a swatch and does not store a css url', async () => {
    const opened = await open('admin', ADMIN);
    await opened.updateSpace(CLIENT_SPACE, { colour: '#9A3B3B' });
    expect(h.sent.at(-1)).toMatchObject({ roomId: CLIENT_SPACE, type: SPACE_STATE, content: { kind: 'client', colour: '#9A3B3B' } });

    h.sent = [];
    const payload = '#2F4A6D url(http://127.0.0.1/space-colour)';
    await opened.updateSpace(CLIENT_SPACE, { colour: payload });
    for (const write of h.sent.filter((item) => item.type === SPACE_STATE)) {
      noProbe(write.content);
      if (write.content.colour !== undefined) expect(isSwatch(write.content.colour)).toBe(true);
    }
    const seen = opened.getSnapshot().spaces.find((item) => item.id === CLIENT_SPACE);
    expect(seen?.colour === undefined || isSwatch(seen.colour)).toBe(true);
    noProbe(seen);
  }, 20_000);

  it('does not put a css url on a new client space', async () => {
    const opened = await open('admin', ADMIN);
    const payload = 'url(http://127.0.0.1/space-colour)';
    await opened.createClientSpace({ name: 'Probe', colour: payload, channels: ['general'], team: [], clientEmails: [] }).catch(() => {});
    const made = h.created.find((options) => {
      const creation = options.creation_content as { type?: string } | undefined;
      return creation?.type === 'm.space';
    });
    expect(made).toBeTruthy();
    const initial = (made?.initial_state ?? []) as Array<{ type?: string; content?: Record<string, unknown> }>;
    const content = initial.find((item) => item.type === SPACE_STATE)?.content;
    if (content && 'colour' in content) expect(isSwatch(content.colour)).toBe(true);
    noProbe(made);
    noProbe(h.sent);
  }, 20_000);
});
