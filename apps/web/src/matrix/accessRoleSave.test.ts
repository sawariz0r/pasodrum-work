import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatrixClient } from 'matrix-js-sdk';

const ME = '@owner:pasodrum.test';
const ROOM = '!ws:pasodrum.test';
const SWATCHES = ['#0F766E', '#B45309', '#1D4ED8', '#7E22CE', '#BE185D', '#475569'];
const isSwatch = (colour: string) => SWATCHES.some((hex) => hex.toLowerCase() === colour.toLowerCase());

type Sent = { type: string; key: string; content: Record<string, unknown> };
const sent = vi.hoisted(() => ({ events: [] as Sent[], clients: 0 }));

vi.mock('matrix-js-sdk', async () => {
  const actual = await vi.importActual<typeof import('matrix-js-sdk')>('matrix-js-sdk');
  const { MatrixError, ClientEvent, SyncState } = actual;

  function createClient(): MatrixClient {
    sent.clients += 1;
    type Ev = { type: string; key: string; content: Record<string, unknown>; sender: string };
    const state: Ev[] = [
      { type: 'm.room.create', key: '', content: { room_version: '12' }, sender: ME },
      {
        type: 'm.room.power_levels',
        key: '',
        content: {
          users: { [ME]: 100 },
          users_default: 0,
          state_default: 50,
          events: { 'work.pasodrum.access_role': 50, 'work.pasodrum.external': 50 },
        },
        sender: ME,
      },
      { type: 'm.room.name', key: '', content: { name: 'Pasodrum' }, sender: ME },
    ];
    let live = false;
    const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    const on = (event: string, fn: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
      return client;
    };
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };
    const asEvent = (ev: Ev) => ({
      getType: () => ev.type,
      getStateKey: () => ev.key,
      getContent: () => ev.content,
      getSender: () => ev.sender,
      getTs: () => 1,
      getRoomId: () => ROOM,
    });
    const ofType = (type: string, key?: string) => {
      const list = state.filter((ev) => ev.type === type).map(asEvent);
      if (key === undefined) return list;
      return list.find((ev) => ev.getStateKey() === key) ?? null;
    };
    const room = {
      roomId: ROOM,
      name: 'Pasodrum',
      isSpaceRoom: () => true,
      getType: () => 'm.space',
      getMyMembership: () => 'join',
      getJoinRule: () => 'restricted',
      getJoinedMemberCount: () => 1,
      getUnreadNotificationCount: () => 0,
      getMembers: () => [],
      getJoinedMembers: () => [],
      getMember: () => null,
      membersLoaded: () => true,
      loadMembersIfNeeded: () => Promise.resolve(),
      hasEncryptionStateEvent: () => false,
      getLiveTimeline: () => ({ getEvents: () => [], getPaginationToken: () => null }),
      getPendingEvents: () => [],
      getCanonicalAlias: () => null,
      getDMInviter: () => undefined,
      findEventById: () => undefined,
      currentState: {
        getStateEvents: (type: string, key?: string) => ofType(type, key),
        maySendStateEvent: () => true,
      },
    };
    const client = {
      on,
      off: () => client,
      removeAllListeners: () => listeners.clear(),
      emit,
      getEventMapper: () => (raw: Record<string, unknown>) => raw,
      getRooms: () => (live ? [room] : []),
      getRoom: (id: string) => (live && id === ROOM ? room : null),
      getAccountData: () => null,
      getUser: () => null,
      getAccessToken: () => 'placeholder',
      getProfileInfo: () => Promise.resolve({}),
      getCrypto: () => undefined,
      initRustCrypto: () => Promise.resolve(),
      startClient: () => {
        live = true;
        queueMicrotask(() => emit(ClientEvent.Sync, SyncState.Prepared));
      },
      stopClient: () => {},
      logout: () => Promise.resolve({}),
      clearStores: () => Promise.resolve(),
      setAccountData: () => Promise.resolve(),
      secretStorage: { getDefaultKeyId: () => Promise.resolve(null) },
      http: { authedRequest: () => Promise.resolve({ chunk: [] }) },
      getStateEvent: async (roomId: string, type: string, key: string) => {
        const ev = roomId === ROOM ? ofType(type, key) : null;
        if (!ev || Array.isArray(ev)) throw new MatrixError({ errcode: 'M_NOT_FOUND', error: 'not found' }, 404);
        return ev.getContent();
      },
      sendStateEvent: async (roomId: string, type: string, content: Record<string, unknown>, key = '') => {
        sent.events.push({ type, key, content });
        if (roomId === ROOM) {
          const next = { type, key, content, sender: ME };
          const at = state.findIndex((ev) => ev.type === type && ev.key === key);
          if (at >= 0) state[at] = next;
          else state.push(next);
        }
        queueMicrotask(() => emit(ClientEvent.Sync, SyncState.Syncing));
        return { event_id: '$written' };
      },
    };
    return new Proxy(client, {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        if (prop === 'then') return undefined;
        return () => Promise.resolve();
      },
    }) as unknown as MatrixClient;
  }

  return { ...actual, createClient };
});

import { createWorkspaceStore } from './store';

const stores: { signOut: () => Promise<void> }[] = [];

afterEach(async () => {
  sent.events.length = 0;
  await Promise.all(stores.splice(0).map((store) => store.signOut().catch(() => {})));
});

async function store() {
  const next = createWorkspaceStore({ baseUrl: 'https://pasodrum.test', userId: ME, deviceId: 'DEVICE', accessToken: 'placeholder' });
  stores.push(next);
  await vi.waitFor(() => {
    if (!next.getSnapshot().spaces.some((space) => space.kind === 'workspace')) throw new Error('workspace not in the snapshot yet');
  });
  return next;
}

describe('saveAccessRole colour', () => {
  it('writes a swatch', async () => {
    const saved = await (await store()).saveAccessRole({ name: 'Designers', colour: '#0f766e', channels: ['!a', '!a'], spaces: ['!s'] });
    const wrote = sent.events.filter((ev) => ev.type === 'work.pasodrum.access_role');
    expect(wrote.length).toBeGreaterThan(0);
    expect(isSwatch(String(wrote[0]!.content.colour))).toBe(true);
    expect(String(wrote[0]!.content.colour).toLowerCase()).toBe('#0f766e');
    expect(wrote[0]!.content.name).toBe('Designers');
    expect(wrote[0]!.key).toBe(saved.id);
  });

  it('does not write a CSS url() or any other non-swatch', async () => {
    const probes = [
      'url(http://127.0.0.1:9/probe)',
      'url("http://127.0.0.1:9/probe")',
      '#0F766E url(http://127.0.0.1:9/probe)',
      '#0F766E;background:url(http://127.0.0.1:9/probe)',
      'red',
      '  #0F766E  ',
    ];
    for (const colour of probes) {
      sent.events.length = 0;
      const result = await (await store())
        .saveAccessRole({ name: 'Probe', colour, channels: [], spaces: [] })
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
      if ('error' in result) expect((result.error as Error).message).not.toBe('not-allowed');
      const wrote = sent.events.filter((ev) => ev.type === 'work.pasodrum.access_role');
      for (const ev of wrote) {
        expect(isSwatch(String(ev.content.colour)), colour).toBe(true);
        expect(JSON.stringify(ev.content)).not.toContain('127.0.0.1');
        expect(JSON.stringify(ev.content)).not.toMatch(/url\s*\(/i);
      }
      if (!('error' in result)) expect(wrote.length).toBeGreaterThan(0);
    }
  });
});
