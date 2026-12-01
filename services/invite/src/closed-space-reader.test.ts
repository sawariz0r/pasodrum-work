// A client of an open space and a closed space the asker has not joined. The side conversation is outside every
// space and has no encryption event. The closed space is marked on the workspace (the asker can read that) and the
// invite record says this client belongs to it; the asker's token gets 403 for the space itself.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { startAsk, type Hello } from './assistant/ask.ts';
import { openLedger } from './assistant/ledger.ts';
import { masker } from './assistant/mask.ts';
import type { Step, StepArgs } from './assistant/provider.ts';
import { openReader, type HomeserverGet, type Reader } from './assistant/reader.ts';
import { runChat, type ChatContext } from './assistant/sources/chat.ts';
import { openUsage } from './assistant/usage.ts';
import type { Ref } from './assistant/wire.ts';

const SERVER = 'example.test';
const TOKEN = 'asker-token';
const TEAM = '@team:example.test';
const CLIENT = '@client:example.test';
const WS = '!ws:example.test';
const OPEN = '!open:example.test';
const CLOSED = '!closed:example.test';
const ROOM = '!side:example.test';
const CHANNEL = '!chan:example.test';
const SECRET = 'Nordic invoice is overdue by nine days';
const THREAD = 'Follow up on that invoice';
const CHANNEL_TEXT = 'Open space channel note';
const SECRET_EVENT = '$sideevent000001';
const REPLY_EVENT = '$sidereply000001';
const CHANNEL_EVENT = '$chanevent000001';
const MARK = 'work.pasodrum.ai';

type Ev = Record<string, unknown>;
type Opt = { ofClosed: boolean; askerInClosed?: boolean; encrypt?: boolean };

const enc = encodeURIComponent;
const ev = (type: string, stateKey: string, content: Record<string, unknown>, sender = TEAM): Ev => ({
  type, state_key: stateKey, sender, content,
});
const message = (room: string, id: string, body: string, extra: Record<string, unknown> = {}): Ev => ({
  type: 'm.room.message', room_id: room, sender: CLIENT, event_id: id, origin_server_ts: 1_700_000_000_000,
  content: { msgtype: 'm.text', body, ...extra },
});

function stateOf(opt: Opt, room: string): Ev[] | null {
  if (room === CLOSED && !opt.askerInClosed) return null;
  if (room === WS) {
    return [
      ev('m.room.create', '', { type: 'm.space', room_version: '10' }),
      ev('m.room.member', TEAM, { membership: 'join', displayname: 'Teo' }),
      ev(MARK, OPEN, { cover: 'terms' }),
      ev(MARK, CLOSED, { cover: 'ask' }),
    ];
  }
  if (room === OPEN) {
    return [
      ev('m.room.create', '', { type: 'm.space', room_version: '10' }),
      ev('m.room.member', TEAM, { membership: 'join', displayname: 'Teo' }),
      ev('m.room.member', CLIENT, { membership: 'join', displayname: 'Ari' }),
      ev('m.space.child', CHANNEL, { via: [SERVER] }),
    ];
  }
  if (room === CLOSED) {
    return [
      ev('m.room.create', '', { type: 'm.space', room_version: '10' }),
      ev('m.room.member', TEAM, { membership: 'join', displayname: 'Teo' }),
      ev('m.room.member', CLIENT, { membership: 'join', displayname: 'Ari' }),
    ];
  }
  if (room === CHANNEL) {
    return [
      ev('m.room.create', '', { room_version: '10' }),
      ev('m.room.name', '', { name: 'Launch' }),
      ev('m.room.member', TEAM, { membership: 'join', displayname: 'Teo' }),
      ev('m.room.member', CLIENT, { membership: 'join', displayname: 'Ari' }),
      ev('m.space.parent', OPEN, { via: [SERVER], canonical: true }),
    ];
  }
  if (room === ROOM) {
    return [
      ev('m.room.create', '', { room_version: '10' }),
      ev('m.room.name', '', { name: 'Side conversation' }),
      ev('m.room.member', TEAM, { membership: 'join', displayname: 'Teo' }),
      ev('m.room.member', CLIENT, { membership: 'join', displayname: 'Ari' }),
      ...(opt.encrypt ? [ev('m.room.encryption', '', { algorithm: 'm.megolm.v1.aes-sha2' })] : []),
    ];
  }
  return null;
}

function createContent(room: string): Record<string, unknown> | null {
  if (room === OPEN || room === CLOSED || room === WS) return { type: 'm.space', room_version: '10' };
  if (room === ROOM || room === CHANNEL) return { room_version: '10' };
  return null;
}

function harness(opt: Opt) {
  const calls: string[] = [];
  const joined = [WS, OPEN, ROOM, CHANNEL, ...(opt.askerInClosed ? [CLOSED] : [])];
  const get: HomeserverGet = async (token, path) => {
    calls.push(path);
    if (token !== TOKEN) return { status: 401, body: {} };
    const url = new URL(path, 'http://hs');
    const p = url.pathname;
    if (p === '/_matrix/client/v3/account/whoami') return { status: 200, body: { user_id: TEAM } };
    if (p === `/_matrix/client/v3/directory/room/${enc(`#workspace:${SERVER}`)}`) return { status: 200, body: { room_id: WS } };
    if (p === `/_matrix/client/v3/directory/room/${enc(`#admins:${SERVER}`)}`) return { status: 404, body: {} };
    if (p === '/_matrix/client/v3/joined_rooms') return { status: 200, body: { joined_rooms: joined } };
    const room = /\/rooms\/([^/]+)/.exec(p);
    const id = room ? decodeURIComponent(room[1]!) : '';
    if (!id) return { status: 404, body: {} };
    if (p.endsWith('/state/m.room.create/')) {
      const content = stateOf(opt, id) && createContent(id);
      return content ? { status: 200, body: content } : { status: 403, body: {} };
    }
    if (p.endsWith('/state')) {
      const events = stateOf(opt, id);
      return events ? { status: 200, body: events } : { status: 403, body: {} };
    }
    if (p.endsWith('/messages')) {
      if (id === ROOM) return { status: 200, body: { chunk: [message(ROOM, SECRET_EVENT, SECRET)], end: 'older' } };
      if (id === CHANNEL) return { status: 200, body: { chunk: [message(CHANNEL, CHANNEL_EVENT, CHANNEL_TEXT)], end: 'older' } };
      return { status: 404, body: {} };
    }
    if (p.includes('/event/')) {
      const event = decodeURIComponent(p.split('/event/')[1]!);
      if (id === ROOM && event === SECRET_EVENT) return { status: 200, body: message(ROOM, SECRET_EVENT, SECRET) };
      if (id === ROOM && event === REPLY_EVENT) {
        return { status: 200, body: message(ROOM, REPLY_EVENT, THREAD, { 'm.relates_to': { rel_type: 'm.thread', event_id: SECRET_EVENT } }) };
      }
      return { status: 404, body: {} };
    }
    if (p.includes('/context/')) {
      return { status: 200, body: { event: message(ROOM, SECRET_EVENT, SECRET), events_before: [], events_after: [] } };
    }
    if (p.includes('/relations/') && p.includes('/m.thread')) {
      return {
        status: 200,
        body: { chunk: [message(ROOM, REPLY_EVENT, THREAD, { 'm.relates_to': { rel_type: 'm.thread', event_id: SECRET_EVENT } })] },
      };
    }
    if (p.includes('/relations/') && p.includes('/m.replace')) return { status: 200, body: { chunk: [] } };
    return { status: 500, body: {} };
  };
  const reader = openReader({
    get,
    workspaceAlias: `#workspace:${SERVER}`,
    serverName: SERVER,
    mask: masker(SERVER),
    isClientAccount: (id) => id === CLIENT,
    isClientOf: (id, space) => id === CLIENT && (space === OPEN || (opt.ofClosed && space === CLOSED)),
    kinds: new Map(),
  }, TOKEN);
  return { reader, calls };
}

const messageReads = (calls: string[], room: string) =>
  calls.filter((p) => p.includes(enc(room)) && /\/messages|\/event\/|\/context\/|\/relations\//.test(p));

const texts = async (reader: Reader, room: string) => (await reader.readPlace(room))?.items.map((i) => i.text) ?? null;

function chat(reader: Reader, find: ChatContext['find'], list: ChatContext['list'] = async () => []): ChatContext {
  return { reader, ledger: openLedger({ tz: 0, sourceChars: 100_000 }), find, list };
}

async function ask(reader: Reader): Promise<string[]> {
  const db = new DatabaseSync(':memory:');
  const book = openUsage(db, { dayUsd: 10, monthUsd: 100 }, () => 1_700_000_000_000);
  const snapshots: string[] = [];
  const ws = { OPEN: 1, readyState: 1, send() {}, close() { this.readyState = 3; } };
  let finish = () => {};
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const hello: Hello = {
    ask: 'What did they say about the invoice?',
    lang: 'en', tz: 0, depth: 'quick', closer: false,
    context: {
      kind: 'channel', layer: 'page',
      refs: [
        { k: 'place', room: ROOM },
        { k: 'message', room: ROOM, event: SECRET_EVENT },
        { k: 'thread', room: ROOM, root: SECRET_EVENT },
      ],
      newest: SECRET_EVENT,
    },
    history: [{ ask: 'Earlier question', say: 'Noted.', sources: [{ k: 'message', room: ROOM, event: SECRET_EVENT }] }],
    can: { parts: ['message', 'open'], proposals: [], views: [] },
  };
  const step: Step = async (a: StepArgs) => {
    const snap = JSON.stringify(a.items);
    snapshots.push(snap);
    if (snapshots.length === 1) {
      const handles = [...snap.matchAll(/"([PM]\d+)"/g)].map((m) => m[1]!);
      const place = handles.find((h) => h.startsWith('P'));
      const msg = handles.find((h) => h.startsWith('M'));
      const calls = [
        ...(place ? [{ type: 'function_call', name: 'read_place', call_id: 'p', arguments: JSON.stringify({ handle: place, before: null }) }] : []),
        ...(msg ? [
          { type: 'function_call', name: 'read_thread', call_id: 't', arguments: JSON.stringify({ handle: msg }) },
          { type: 'function_call', name: 'read_around', call_id: 'a', arguments: JSON.stringify({ handle: msg }) },
        ] : []),
      ];
      if (calls.length) return { items: calls, usage: { input: 10, cached: 0, written: 0, output: 5, reasoning: 0 } };
    }
    return {
      items: [{ type: 'function_call', name: 'answer', call_id: 'z', arguments: JSON.stringify({ outcome: 'nothing', say: 'Nothing to add.', parts: [] }) }],
      usage: { input: 10, cached: 0, written: 0, output: 5, reasoning: 0 },
    };
  };
  const started = startAsk({
    ws: ws as never, reader, step, book, hello, mask: masker(SERVER), now: () => 1_700_000_000_000, onEnd: () => finish(),
    admitted: { userId: TEAM, workspaceId: WS, level: 50 },
    model: { model: 'q-model', effort: 'low', price: { in: 1, cached: 0, write: 1, out: 1 } },
  });
  if (typeof started === 'string') throw new Error(started);
  await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('ask hung')), 4000))]);
  db.close();
  return snapshots;
}

describe('client of a closed space the asker has not joined', () => {
  it('still reads a client who belongs only to the open space, including one the workspace marks as closed for someone else', async () => {
    const { reader } = harness({ ofClosed: false });
    expect(await texts(reader, ROOM)).toEqual([SECRET]);
    expect(await texts(reader, CHANNEL)).toEqual([CHANNEL_TEXT]);
    const snaps = await ask(reader);
    expect(snaps.some((s) => s.includes(SECRET))).toBe(true);
  });

  it('refuses the side conversation when the asker can see that closed space', async () => {
    const { reader, calls } = harness({ ofClosed: true, askerInClosed: true });
    expect(await texts(reader, CHANNEL)).toEqual([CHANNEL_TEXT]);
    expect(await reader.readPlace(ROOM)).toBeNull();
    expect(messageReads(calls, ROOM)).toEqual([]);
  });

  it('refuses an encrypted side conversation before any message read', async () => {
    const { reader, calls } = harness({ ofClosed: false, encrypt: true });
    expect(await reader.readPlace(ROOM)).toBeNull();
    expect(await reader.readEvent(ROOM, SECRET_EVENT)).toBeNull();
    expect(messageReads(calls, ROOM)).toEqual([]);
  });

  it('does not read the side conversation, or fetch its messages, when the closed space is one the asker has not joined', async () => {
    const { reader, calls } = harness({ ofClosed: true });
    expect(await texts(reader, CHANNEL)).toEqual([CHANNEL_TEXT]);
    const before = calls.length;
    expect.soft(await reader.placeOf(ROOM)).toBeNull();
    expect.soft(await reader.checkPlace(ROOM, 'chat')).toBeNull();
    expect.soft(await reader.readPlace(ROOM)).toBeNull();
    expect.soft(await reader.readPlace(ROOM, { from: 'older' })).toBeNull();
    expect.soft(await reader.readEvent(ROOM, SECRET_EVENT)).toBeNull();
    expect.soft(await reader.readAround(ROOM, SECRET_EVENT)).toBeNull();
    expect.soft(await reader.readThread(ROOM, SECRET_EVENT)).toBeNull();
    expect.soft(messageReads(calls.slice(before), ROOM)).toEqual([]);

    const found = await runChat('find', { query: 'invoice', in: null }, chat(reader, async () => [{ k: 'message', room: ROOM, event: SECRET_EVENT } satisfies Ref]));
    const listed = await runChat('list_places', {}, chat(reader, async () => null, async () => [{ k: 'place', room: ROOM }, { k: 'place', room: CHANNEL }]));
    expect.soft(JSON.stringify(found)).not.toContain(SECRET);
    expect.soft(JSON.stringify(found)).not.toContain(THREAD);
    expect.soft(JSON.stringify(listed)).not.toContain('Side conversation');
    expect.soft(JSON.stringify(listed)).toContain('Launch');
    expect.soft(messageReads(calls.slice(before), ROOM)).toEqual([]);

    const snaps = await ask(reader);
    expect.soft(snaps.some((s) => s.includes(SECRET) || s.includes(THREAD))).toBe(false);
    expect.soft(messageReads(calls.slice(before), ROOM)).toEqual([]);
  });
});
