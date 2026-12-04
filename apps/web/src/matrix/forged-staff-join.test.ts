import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  EventType,
  KnownMembership,
  MatrixEvent,
  PendingEventOrdering,
  Room,
  RoomEvent,
  RoomType,
  SyncState,
  type MatrixClient,
} from 'matrix-js-sdk';
import { hydra, powerLevel } from './map';
import { LEVEL } from './levels';
import { createWorkspaceStore } from './store';
import type { WorkspaceStore } from './types';

/**
 * Staff level is read from every joined space child, and a missing user falls through to users_default.
 * These tests drive createWorkspaceStore's own invite acceptance (the sync handler), not a reimplementation of it.
 * They fail while a forged child can make an outsider's space or channel invite get joined.
 */

const ME = '@mina:pasodrum.localhost';
const STAFF = '@staff:pasodrum.localhost';
const OWNER = '@owner:pasodrum.localhost';
const OUTSIDER = '@outsider:example.test';
const SERVER = 'pasodrum.localhost';
const WS = '!ws:pasodrum.localhost';
const CLIENT_SPACE = '!clients:pasodrum.localhost';
const POISON = '!poison:pasodrum.localhost';
const EVIL = '!evil:pasodrum.localhost';
const GOOD = '!good:pasodrum.localhost';
const LOOSE = '!loose:pasodrum.localhost';
const INVITED = 'work.pasodrum.invited';
const SPACE_STATE = 'work.pasodrum.space';

vi.mock('./crypto', () => ({
  CRYPTO_DB: 'pasodrum-crypto',
  cryptoCallbacks: () => ({}),
  withTimeout: (p: Promise<unknown>) => p,
  createSecurity: () => ({
    state: () => ({ device: 'confirmed', otherConfirmedDevices: 0, needsRecoveryKey: false }),
    init: async () => false,
    refresh: () => {},
    stop: () => {},
    useHere: () => {},
    newRecoveryKey: async () => 'placeholder-recovery-key',
    useRecoveryKey: async () => {},
  }),
}));

const joined: string[] = [];
let matrix: MatrixClient | undefined;
let stripPoisonLink = false;

vi.mock('matrix-js-sdk', async () => {
  const actual = await vi.importActual<typeof import('matrix-js-sdk')>('matrix-js-sdk');
  return {
    ...actual,
    createClient(opts: Parameters<typeof actual.createClient>[0]) {
      const client = actual.createClient(opts);
      client.getProfileInfo = async () => ({});
      client.logout = async () => ({});
      client.startClient = async () => {};
      client.stopClient = () => {};
      client.getRoomHierarchy = async () => ({ rooms: [] });
      client.setAccountData = async () => ({});
      client.http.authedRequest = (async () => ({ chunk: [], num_joined_members: 1 })) as typeof client.http.authedRequest;
      client.joinRoom = async (roomId: string) => {
        joined.push(roomId);
        const room = client.getRoom(roomId);
        if (!room) throw new Error(`missing ${roomId}`);
        if (stripPoisonLink && roomId === POISON) {
          const link = client.getRoom(WS)?.currentState.getStateEvents(EventType.SpaceChild, POISON)
            ?? client.getRoom(CLIENT_SPACE)?.currentState.getStateEvents(EventType.SpaceChild, POISON);
          const via = link?.getContent().via;
          if (Array.isArray(via)) via.length = 0;
        }
        room.updateMyMembership(KnownMembership.Join);
        // The store listens on the client. A room the sync API built would re-emit here; one we stored does not.
        client.emit(RoomEvent.MyMembership, room, KnownMembership.Join, KnownMembership.Invite);
        return room;
      };
      matrix = client;
      return client;
    },
  };
});

let seq = 0;
function state(roomId: string, type: string, stateKey: string, sender: string, content: Record<string, unknown>) {
  return new MatrixEvent({
    type,
    state_key: stateKey,
    sender,
    event_id: `$ev-${++seq}`,
    room_id: roomId,
    origin_server_ts: Date.now(),
    content,
  });
}

function member(roomId: string, userId: string, membership: 'join' | 'invite', sender: string) {
  return state(roomId, EventType.RoomMember, userId, sender, { membership });
}

function levels(roomId: string, sender: string, content: Record<string, unknown>) {
  return state(roomId, EventType.RoomPowerLevels, '', sender, content);
}

function create(roomId: string, sender: string, content: Record<string, unknown>) {
  return state(roomId, EventType.RoomCreate, '', sender, content);
}

function put(client: MatrixClient, roomId: string, membership: 'join' | 'invite', events: MatrixEvent[]) {
  const room = new Room(roomId, client, ME, { pendingEventOrdering: PendingEventOrdering.Detached });
  room.currentState.setStateEvents(events);
  room.updateMyMembership(membership);
  client.store.storeRoom(room);
  return room;
}

function workspace(client: MatrixClient, childId?: string, usersDefault = 0) {
  put(client, WS, 'join', [
    create(WS, OWNER, { room_version: '12', type: RoomType.Space }),
    state(WS, EventType.RoomName, '', OWNER, { name: 'Pasodrum' }),
    levels(WS, OWNER, {
      users: { [OWNER]: LEVEL.owner, [STAFF]: LEVEL.staff, [ME]: LEVEL.staff },
      users_default: usersDefault,
      state_default: LEVEL.admin,
      events: { 'm.room.power_levels': LEVEL.admin, 'm.space.child': LEVEL.staff },
    }),
    ...(childId ? [state(WS, EventType.SpaceChild, childId, STAFF, { via: [SERVER] })] : []),
    member(WS, OWNER, 'join', OWNER),
    member(WS, STAFF, 'join', STAFF),
    member(WS, ME, 'join', ME),
  ]);
}

function clientSpace(client: MatrixClient, childId: string | undefined, members: { id: string; level: number }[]) {
  const users: Record<string, number> = {};
  for (const m of members) users[m.id] = m.level;
  put(client, CLIENT_SPACE, 'join', [
    create(CLIENT_SPACE, OWNER, { room_version: '12', type: RoomType.Space }),
    state(CLIENT_SPACE, EventType.RoomName, '', OWNER, { name: 'Northwind' }),
    state(CLIENT_SPACE, SPACE_STATE, '', OWNER, { kind: 'client' }),
    levels(CLIENT_SPACE, OWNER, {
      users,
      users_default: 0,
      state_default: LEVEL.admin,
      events: { 'm.room.power_levels': LEVEL.admin, 'm.space.child': LEVEL.staff },
    }),
    ...(childId ? [state(CLIENT_SPACE, EventType.SpaceChild, childId, STAFF, { via: [SERVER] })] : []),
    ...members.map((m) => member(CLIENT_SPACE, m.id, 'join', m.id === ME ? STAFF : m.id)),
  ]);
}

/** A room the staff member created outside the app and attached with m.space.child. */
function poison(client: MatrixClient, membership: 'join' | 'invite', content: Record<string, unknown>) {
  put(client, POISON, membership, [
    create(POISON, STAFF, { room_version: '12' }),
    state(POISON, EventType.RoomName, '', STAFF, { name: 'notes' }),
    levels(POISON, STAFF, {
      state_default: LEVEL.owner,
      events: { 'm.room.power_levels': LEVEL.owner },
      ...content,
    }),
    member(POISON, STAFF, 'join', STAFF),
    member(POISON, ME, membership, STAFF),
  ]);
}

function spaceInvite(client: MatrixClient, roomId: string, inviter: string, name: string) {
  put(client, roomId, 'invite', [
    create(roomId, inviter, { room_version: '12', type: RoomType.Space }),
    state(roomId, EventType.RoomName, '', inviter, { name }),
    levels(roomId, inviter, { users_default: 0, events: { 'm.room.power_levels': LEVEL.owner } }),
    member(roomId, inviter, 'join', inviter),
    member(roomId, ME, 'invite', inviter),
  ]);
}

function channelInvite(client: MatrixClient, roomId: string, inviter: string) {
  put(client, roomId, 'invite', [
    create(roomId, inviter, { room_version: '12' }),
    state(roomId, EventType.RoomName, '', inviter, { name: 'side' }),
    levels(roomId, inviter, { users_default: 0, events: { 'm.room.power_levels': LEVEL.owner } }),
    member(roomId, inviter, 'join', inviter),
    member(roomId, ME, 'invite', inviter),
  ]);
}

let store: WorkspaceStore | undefined;

function openStore() {
  store = createWorkspaceStore({
    baseUrl: 'https://matrix.invalid',
    userId: ME,
    deviceId: 'DEVICE',
    accessToken: 'placeholder-token',
  });
  if (!matrix) throw new Error('client was not created');
  return matrix;
}

async function sync() {
  matrix!.emit(ClientEvent.Sync, SyncState.Syncing, null);
  let last = -1;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 15));
    if (joined.length === last) return;
    last = joined.length;
  }
}

afterEach(async () => {
  stripPoisonLink = false;
  joined.length = 0;
  const current = store;
  store = undefined;
  matrix = undefined;
  await Promise.race([current?.signOut().catch(() => undefined), new Promise((r) => setTimeout(r, 300))]);
});

describe('forged staff level on a space child', () => {
  it('does not join an outsider space after auto-joining their forged child whose users_default is staff', async () => {
    const client = openStore();
    workspace(client, POISON);
    poison(client, 'invite', { users: {}, users_default: LEVEL.staff });
    spaceInvite(client, EVIL, OUTSIDER, 'Outside');
    await sync();
    expect(joined).toContain(POISON);
    expect(joined).not.toContain(EVIL);
    const snap = store!.getSnapshot();
    expect(snap.spaces.map((s) => s.id)).not.toContain(EVIL);
  });

  it('does not join an outsider space when the forged child lists that outsider explicitly at staff level', async () => {
    const client = openStore();
    workspace(client, POISON);
    poison(client, 'invite', { users: { [OUTSIDER]: LEVEL.staff }, users_default: 0 });
    spaceInvite(client, EVIL, OUTSIDER, 'Outside');
    await sync();
    expect(joined).toContain(POISON);
    expect(joined).not.toContain(EVIL);
  });

  it('still rejects the outsider after the child link is cleared, because joining the forged room anchors it as trusted', async () => {
    stripPoisonLink = true;
    const client = openStore();
    workspace(client, POISON);
    poison(client, 'invite', { users: {}, users_default: LEVEL.staff });
    spaceInvite(client, EVIL, OUTSIDER, 'Outside');
    await sync();
    expect(joined).toContain(POISON);
    const link = client.getRoom(WS)!.currentState.getStateEvents(EventType.SpaceChild, POISON)!;
    expect(link.getContent().via).toEqual([]);
    expect(joined).not.toContain(EVIL);
  });

  it('does not treat a forged room written into work.pasodrum.invited as a staff credential', async () => {
    const client = openStore();
    workspace(client);
    poison(client, 'join', { users: { [OUTSIDER]: LEVEL.staff }, users_default: LEVEL.staff });
    spaceInvite(client, EVIL, OUTSIDER, 'Outside');
    client.store.storeAccountDataEvents([
      new MatrixEvent({ type: INVITED, content: { rooms: [WS, POISON], people: [STAFF] } }),
    ]);
    await sync();
    expect(joined).not.toContain(EVIL);
    expect(joined).not.toContain(POISON);
  });

  it('does not let an outsider who merely shares a client space become staff via a forged child', async () => {
    const client = openStore();
    clientSpace(client, POISON, [
      { id: STAFF, level: LEVEL.staff },
      { id: ME, level: LEVEL.client },
      { id: OUTSIDER, level: LEVEL.client },
    ]);
    poison(client, 'invite', { users: { [OUTSIDER]: LEVEL.staff }, users_default: LEVEL.staff });
    spaceInvite(client, EVIL, OUTSIDER, 'Outside');
    channelInvite(client, LOOSE, OUTSIDER);
    await sync();
    expect(joined).toContain(POISON);
    expect(joined).not.toContain(EVIL);
    expect(joined).not.toContain(LOOSE);
  });

  it('joins a space invite from someone the workspace lists at staff level and not an outsider invite beside it', async () => {
    const client = openStore();
    workspace(client, POISON);
    poison(client, 'invite', { users: {}, users_default: LEVEL.staff });
    spaceInvite(client, GOOD, STAFF, 'Planning');
    spaceInvite(client, EVIL, OUTSIDER, 'Outside');
    await sync();
    expect(joined).toContain(POISON);
    expect(joined).toContain(GOOD);
    expect(joined).not.toContain(EVIL);
    const evil = client.getRoom(EVIL)!;
    const createEv = evil.currentState.getStateEvents(EventType.RoomCreate, '')!;
    const pl = evil.currentState.getStateEvents(EventType.RoomPowerLevels, '')!.getContent();
    const creators = hydra(createEv.getContent().room_version) ? [createEv.getSender()!] : [];
    expect(powerLevel({ creators, users: pl.users as Record<string, unknown>, usersDefault: pl.users_default }, OUTSIDER)).toBe(Infinity);
    expect(evil.getCreator()).toBe(OUTSIDER);
    expect(evil.currentState.getHistoryVisibility()).toBe('shared');
    const targets = (await evil.getEncryptionTargetMembers()).map((m) => m.userId);
    expect(targets).toContain(OUTSIDER);
  });

  it('does not treat users_default on the workspace itself as staff for every user id', async () => {
    const client = openStore();
    workspace(client, undefined, LEVEL.staff);
    spaceInvite(client, EVIL, OUTSIDER, 'Outside');
    await sync();
    expect(joined).not.toContain(EVIL);
  });

  it('still auto-joins a channel a joined space lists, and still refuses an outsider with no forged child', async () => {
    const client = openStore();
    workspace(client, POISON);
    poison(client, 'invite', { users: { [STAFF]: LEVEL.staff, [ME]: LEVEL.staff }, users_default: 0 });
    spaceInvite(client, EVIL, OUTSIDER, 'Outside');
    await sync();
    expect(joined).toEqual([POISON]);
    expect(store!.getSnapshot().spaces.map((s) => s.id)).not.toContain(EVIL);
  });

  it('does not join a direct invite from an outsider who shares no team room', async () => {
    const client = openStore();
    workspace(client, POISON);
    poison(client, 'join', { users: {}, users_default: LEVEL.staff });
    const room = put(client, LOOSE, 'invite', [
      create(LOOSE, OUTSIDER, { room_version: '12' }),
      levels(LOOSE, OUTSIDER, { users_default: 0 }),
      member(LOOSE, OUTSIDER, 'join', OUTSIDER),
      state(LOOSE, EventType.RoomMember, ME, OUTSIDER, { membership: 'invite', is_direct: true }),
    ]);
    expect(room.getDMInviter()).toBe(OUTSIDER);
    await sync();
    expect(joined).not.toContain(LOOSE);
  });
});
