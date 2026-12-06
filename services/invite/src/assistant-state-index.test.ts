// A client-space member may add one work.pasodrum.docs.page state event per state key (levels.ts powerLevels,
// users_default 0 and that event type at level 0). An Assistant read copies each type's list once per event on the
// invite service's only thread. These tests are the cap: a room past MAX_ROOM_STATE fails closed, and indexing
// under that cap stays linear, so the copy cannot stall join, device confirmation, or the live relay.
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openReader, type HomeserverGet, type Place } from './assistant/reader.ts';

const SERVER_NAME = 'pasodrum.test';
const TEAM = `@team:${SERVER_NAME}`;
const CLIENT = `@client:${SERVER_NAME}`;
const WS = `!ws:${SERVER_NAME}`;
const SPACE = `!space:${SERVER_NAME}`;
const DM = `!dm:${SERVER_NAME}`;
const CHANNEL = `!ch:${SERVER_NAME}`;
const ALIAS = `#workspace:${SERVER_NAME}`;
const PAGE = 'work.pasodrum.docs.page';

/** Events of one room the reader may still index. The cases below sit under and over this. */
const MAX_ROOM_STATE = 8_192;
const UNDER = 2_000;
const UNDER_LARGE = 8_000;
const OVER = 40_000;

type Which = 'dm' | 'channel' | 'space';
type Hold = { wait: Promise<void>; arm: () => void };

function ev(type: string, stateKey: string, content: Record<string, unknown>, sender = TEAM) {
  return { type, state_key: stateKey, sender, content };
}

function pageEvents(n: number) {
  const out = new Array<ReturnType<typeof ev>>(n);
  for (let i = 0; i < n; i++) out[i] = ev(PAGE, `!p${i}:${SERVER_NAME}`, { title: 'p', order: 'm' });
  return out;
}

function room(type: string | undefined, members: string[], extra: ReturnType<typeof ev>[] = []) {
  return [
    ev('m.room.create', '', type === undefined ? {} : { type }),
    ev('m.room.name', '', { name: 'n' }),
    ...members.map((id) => ev('m.room.member', id, { membership: 'join', displayname: 'n' }, id)),
    ...extra,
  ];
}

function world(pageCount: number) {
  const space = [
    ...room('m.space', [TEAM, CLIENT], [
      ev('m.room.power_levels', '', {
        users: { [TEAM]: 10 },
        users_default: 0,
        state_default: 50,
        events: { [PAGE]: 0, 'm.space.child': 10 },
      }),
      ev('m.space.child', CHANNEL, { via: [SERVER_NAME] }),
    ]),
    ...pageEvents(pageCount),
  ];
  const rooms = new Map<string, ReturnType<typeof ev>[]>([
    [WS, [...room('m.space', [TEAM]), ev('work.pasodrum.ai', SPACE, { cover: 'terms' })]],
    [SPACE, space],
    [DM, room(undefined, [TEAM])],
    [CHANNEL, room(undefined, [TEAM], [ev('m.space.parent', SPACE, { via: [SERVER_NAME], canonical: true })])],
  ]);
  return rooms;
}

function homeserver(pageCount: number, hold: Hold | null): HomeserverGet {
  const rooms = world(pageCount);
  return async (_token, path) => {
    const bare = path.split('?')[0] ?? path;
    if (bare.endsWith('/account/whoami')) return { status: 200, body: { user_id: TEAM } };
    if (bare.endsWith('/joined_rooms')) return { status: 200, body: { joined_rooms: [WS, SPACE, DM, CHANNEL] } };
    const alias = /\/directory\/room\/([^/]+)$/.exec(bare);
    if (alias) {
      return decodeURIComponent(alias[1]!) === ALIAS ? { status: 200, body: { room_id: WS } } : { status: 404, body: {} };
    }
    const create = /\/rooms\/([^/]+)\/state\/m\.room\.create\/?$/.exec(bare);
    if (create) {
      const events = rooms.get(decodeURIComponent(create[1]!));
      const found = events?.find((e) => e.type === 'm.room.create');
      return found ? { status: 200, body: found.content } : { status: 404, body: {} };
    }
    const state = /\/rooms\/([^/]+)\/state$/.exec(bare);
    if (state) {
      const id = decodeURIComponent(state[1]!);
      if (hold && id === SPACE) {
        hold.arm();
        await hold.wait;
      }
      const events = rooms.get(id);
      return events ? { status: 200, body: events } : { status: 404, body: {} };
    }
    return { status: 404, body: {} };
  };
}

function readerFor(pageCount: number, hold: Hold | null) {
  return openReader(
    {
      get: homeserver(pageCount, hold),
      workspaceAlias: ALIAS,
      serverName: SERVER_NAME,
      mask: (s) => s,
      isClientAccount: () => false,
      isClientOf: () => false,
      kinds: new Map(),
    },
    'token',
  );
}

const target: Record<Which, { room: string; kind: 'chat' | 'space' }> = {
  dm: { room: DM, kind: 'chat' },
  channel: { room: CHANNEL, kind: 'chat' },
  space: { room: SPACE, kind: 'space' },
};

async function read(pageCount: number, which: Which): Promise<Place | null> {
  const { room, kind } = target[which];
  return readerFor(pageCount, null).checkPlace(room, kind);
}

/** How long the process cannot accept another request once the bloated /state body is in hand. */
async function block(pageCount: number, which: Which, port: number): Promise<{ ms: number; place: Place | null }> {
  let release!: () => void;
  let armed = false;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { room, kind } = target[which];
  const pending = readerFor(pageCount, { wait, arm: () => { armed = true; } }).checkPlace(room, kind);
  const failed = pending.then(
    () => false,
    () => true,
  );
  while (!armed) {
    if (await Promise.race([failed, new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))])) break;
  }
  if (!armed) return { ms: 0, place: await pending };
  const served = fetch(`http://127.0.0.1:${port}/`).then((res) => res.text());
  const started = performance.now();
  release();
  await served;
  return { ms: performance.now() - started, place: await pending };
}

async function medianBlock(pageCount: number, port: number): Promise<{ ms: number; place: Place | null }> {
  const samples: { ms: number; place: Place | null }[] = [];
  for (let i = 0; i < 5; i++) samples.push(await block(pageCount, 'dm', port));
  samples.sort((a, b) => a.ms - b.ms);
  return samples[2]!;
}

describe('assistant state indexing', () => {
  let server: Server;
  let port = 0;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    port = addr.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('still reads a direct message, a client channel, and the space when the page tree is small', async () => {
    expect(await read(3, 'dm')).toMatchObject({ id: DM, kind: 'chat', where: { in: 'none' } });
    expect(await read(3, 'channel')).toMatchObject({ id: CHANNEL, kind: 'chat', where: { in: 'client', space: SPACE } });
    expect(await read(3, 'space')).toMatchObject({ id: SPACE, kind: 'space', where: { in: 'client', space: SPACE } });
  });

  it('indexes a client space linearly while the page tree is under the cap', async () => {
    expect(world(UNDER_LARGE).get(SPACE)!.length).toBeLessThanOrEqual(MAX_ROOM_STATE);
    await block(UNDER_LARGE, 'dm', port);
    const small = await medianBlock(1_000, port);
    const large = await medianBlock(UNDER_LARGE, port);
    expect(small.place).toMatchObject({ id: DM, kind: 'chat' });
    expect(large.place).toMatchObject({ id: DM, kind: 'chat' });
    // Eight times the events. A linear pass stays near that; the per-event list copy is much steeper.
    const ratio = large.ms / small.ms;
    expect(ratio, `${large.ms}ms for ${UNDER_LARGE} vs ${small.ms}ms for 1000`).toBeLessThan(10);
  });

  it.each(['dm', 'channel', 'space'] as const)(
    'stops a %s read and does not block the process when the client space is over the cap',
    async (which) => {
      expect(world(OVER).get(SPACE)!.length).toBeGreaterThan(MAX_ROOM_STATE);
      const small = await block(UNDER, which, port);
      const huge = await block(OVER, which, port);
      expect(small.place, which).not.toBeNull();
      const linearBudget = small.ms * (OVER / UNDER) * 2;
      expect(huge.place, `${which} blocked the process for ${Math.round(huge.ms)}ms`).toBeNull();
      expect(huge.ms, `${which} blocked ${Math.round(huge.ms)}ms; a linear pass of this size stays under ${Math.round(linearBudget)}ms`).toBeLessThan(linearBudget);
    },
    30_000,
  );
});
