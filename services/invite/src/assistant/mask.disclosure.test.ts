// Spec for assistant redaction: fullwidth and internationalized addresses in text the
// provider receives must already be placeholders. These fail until mask.ts normalizes
// before matching.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { startAsk, type AskDeps, type Hello } from './ask.ts';
import { masker } from './mask.ts';
import { createStep } from './provider.ts';
import { openReader, type HomeserverGet } from './reader.ts';
import { openUsage } from './usage.ts';

const SERVER = 'pasodrum.localhost';
const ALIAS = `#workspace:${SERVER}`;
const WS = `!ws:${SERVER}`;
const SPACE = `!space:${SERVER}`;
const ROOM = `!chan:${SERVER}`;
const ME = `@jonas:${SERVER}`;
const CLIENT = `@client:${SERVER}`;
const EVENT_A = `$a:${SERVER}`;
const EVENT_B = `$b:${SERVER}`;
const EVENT_EDIT = `$e:${SERVER}`;

const fullwidthUrl = 'ｈｔｔｐｓ：／／ｅｘａｍｐｌｅ．ｃｏｍ／ｓｅｃｒｅｔ';
const unicodeEmail = 'user@例え.jp';
const bareIdnUrl = 'notes.例え.jp/doc';
const zwEmail = 'billing@exam\u200bple.com';
const asciiUrl = 'https://ascii.example/a';
const asciiEmail = 'plain@ascii.example';
const schemeIdnUrl = 'https://例え.jp/kept';
const wwwIdnUrl = 'www.例え.jp/x';
const displayName = 'ｕｓｅｒ＠ｅｘａｍｐｌｅ．ｃｏｍ';
const roomTitle = 'ｈｔｔｐｓ：／／ｆｉｌｅｓ．ｅｘａｍｐｌｅ／ｒｅｐｏｒｔ';
const fullwidthMatrixId = `@ｃｌｉｅｎｔ:${SERVER}`;
const fullwidthLocalpart = '@ｃｌｉｅｎｔ';
const askEmail = 'ask@例え.jp';
const historyAskEmail = 'hist-ask@例え.jp';
const historySayEmail = 'hist-say@例え.jp';
const historyZwEmail = 'reach@exam\u200bple.com';
const editEmail = 'edited@例え.jp';

const postedBody = [
  'customer file',
  fullwidthUrl,
  'mail',
  unicodeEmail,
  'bare',
  bareIdnUrl,
  'zw',
  zwEmail,
  'ascii',
  asciiUrl,
  'and',
  asciiEmail,
  'scheme',
  schemeIdnUrl,
  wwwIdnUrl,
  `mailto:${unicodeEmail}`,
  'id',
  fullwidthMatrixId,
].join(' ');

const absent = [
  fullwidthUrl,
  fullwidthUrl.normalize('NFKC'),
  unicodeEmail,
  bareIdnUrl,
  zwEmail,
  zwEmail.replaceAll('\u200b', ''),
  asciiUrl,
  asciiEmail,
  schemeIdnUrl,
  wwwIdnUrl,
  displayName,
  displayName.normalize('NFKC'),
  roomTitle,
  roomTitle.normalize('NFKC'),
  fullwidthMatrixId,
  fullwidthMatrixId.normalize('NFKC'),
  fullwidthLocalpart,
  askEmail,
  historyAskEmail,
  historySayEmail,
  historyZwEmail,
  historyZwEmail.replaceAll('\u200b', ''),
];

type StateEvent = { type: string; state_key: string; sender: string; content: Record<string, unknown> };
const state = (type: string, stateKey: string, content: Record<string, unknown>, sender = ME): StateEvent =>
  ({ type, state_key: stateKey, sender, content });
const member = (id: string, name?: string): StateEvent =>
  state('m.room.member', id, { membership: 'join', ...(name ? { displayname: name } : {}) }, id);

const workspaceState = [
  state('m.room.create', '', { room_version: '11' }),
  state('m.room.name', '', { name: 'Pasodrum' }),
  member(ME, 'Jonas'),
  state('m.space.child', SPACE, { via: [SERVER] }),
  state('work.pasodrum.ai', SPACE, { cover: 'terms' }),
];
const spaceState = [
  state('m.room.create', '', { type: 'm.space', room_version: '11' }),
  member(ME, 'Jonas'),
  member(CLIENT, displayName),
  state('m.space.child', ROOM, { via: [SERVER] }),
];
const roomState = [
  state('m.room.create', '', { room_version: '11' }),
  state('m.room.name', '', { name: roomTitle }),
  member(ME, 'Jonas'),
  member(CLIENT, displayName),
  state('m.space.parent', SPACE, { via: [SERVER] }),
];

const message = (id: string, body: string, extra: Record<string, unknown> = {}) => ({
  type: 'm.room.message',
  room_id: ROOM,
  sender: CLIENT,
  event_id: id,
  origin_server_ts: 1,
  content: { msgtype: 'm.text', body, ...extra },
});

const edit = message(EVENT_EDIT, `* ${editEmail}`, {
  'm.new_content': { msgtype: 'm.text', body: `updated ${editEmail}` },
  'm.relates_to': { rel_type: 'm.replace', event_id: EVENT_B },
});

function homeserver(): { get: HomeserverGet; misses: string[] } {
  const misses: string[] = [];
  const byPath = new Map<string, unknown>([
    ['/_matrix/client/v3/account/whoami', { user_id: ME }],
    [`/_matrix/client/v3/directory/room/${encodeURIComponent(ALIAS)}`, { room_id: WS }],
    [`/_matrix/client/v3/directory/room/${encodeURIComponent(`#admins:${SERVER}`)}`, { room_id: `!admins:${SERVER}` }],
    [`/_matrix/client/v3/rooms/${encodeURIComponent(WS)}/state`, workspaceState],
    [`/_matrix/client/v3/rooms/${encodeURIComponent(SPACE)}/state`, spaceState],
    [`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/state`, roomState],
    [`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/event/${encodeURIComponent(EVENT_A)}`, message(EVENT_A, postedBody)],
    [`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/messages`, {
      chunk: [edit, message(EVENT_A, postedBody), message(EVENT_B, 'hello')],
    }],
    [`/_matrix/client/v1/rooms/${encodeURIComponent(ROOM)}/relations/${encodeURIComponent(EVENT_A)}/m.replace`, { chunk: [] }],
  ]);
  const get: HomeserverGet = (_token, path) => {
    const key = path.split('?')[0]!;
    const body = byPath.get(key);
    if (body === undefined) {
      misses.push(path);
      return Promise.resolve({ status: 404, body: {} });
    }
    return Promise.resolve({ status: 200, body });
  };
  return { get, misses };
}

const answerReply = {
  status: 'completed',
  output: [{ type: 'function_call', call_id: 'c1', name: 'answer', arguments: JSON.stringify({ outcome: 'nothing', say: 'No.', parts: [] }) }],
  usage: { input_tokens: 10, output_tokens: 5 },
};

function provider(onBody: (body: string) => Response) {
  const sent: string[] = [];
  const step = createStep('placeholder-key', (async (url: string, init?: RequestInit) => {
    expect(url).toBe('https://api.openai.com/v1/responses');
    const body = String(init?.body);
    sent.push(body);
    return onBody(body);
  }) as typeof fetch);
  return { step, sent };
}

const hello = (context: Hello['context']): Hello => ({
  ask: `Where is the note for ${askEmail}`,
  lang: 'en',
  tz: 0,
  depth: 'quick',
  closer: false,
  context,
  history: [{ ask: `earlier ${historyAskEmail}`, say: `said ${historySayEmail} and ${historyZwEmail}`, sources: [] }],
  can: { parts: ['message'], proposals: [], views: [] },
});

const sockets: { end: () => void }[] = [];
const databases: DatabaseSync[] = [];

function ask(get: HomeserverGet, step: AskDeps['step'], context: Hello['context']) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  const now = () => 1_700_000_000_000;
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => { finish = resolve; });
  const ws = {
    readyState: 1,
    OPEN: 1,
    send() {},
    close() { finish(); },
  };
  const running = startAsk({
    ws: ws as unknown as WebSocket,
    reader: openReader({
      get,
      workspaceAlias: ALIAS,
      serverName: SERVER,
      mask: masker(SERVER),
      isClientAccount: (id) => id === CLIENT,
      isClientOf: () => false,
      kinds: new Map(),
    }, 'caller-token'),
    step,
    book: openUsage(db, { dayUsd: 10, monthUsd: 10 }, now),
    admitted: { userId: ME, workspaceId: WS, level: 10 },
    hello: hello(context),
    model: { model: 'test-model', effort: 'low', price: { in: 1, cached: 1, write: 1, out: 1 } },
    mask: masker(SERVER),
    now,
    onEnd() {},
  });
  if (typeof running === 'string') throw new Error(running);
  sockets.push({ end: () => running.end('stopped') });
  return closed;
}

afterEach(() => {
  for (const s of sockets) s.end();
  sockets.length = 0;
  for (const db of databases) db.close();
  databases.length = 0;
});

function expectRedacted(payload: string, extraAbsent: string[] = []) {
  expect(payload).toContain('customer');
  expect(payload).toContain('[link]');
  expect(payload).toContain('[email]');
  expect(payload).toContain('\\"role\\":\\"client\\"');
  expect([...absent, ...extraAbsent].filter((s) => payload.includes(s))).toEqual([]);
}

describe('assistant masking before the provider request', () => {
  it('turns a fullwidth URL and a Unicode-domain email into placeholders', () => {
    const mask = masker(SERVER);
    const masked = mask(postedBody);
    expect(masked).toContain('customer');
    expect(masked).toContain('[link]');
    expect(masked).toContain('[email]');
    expect([
      fullwidthUrl,
      fullwidthUrl.normalize('NFKC'),
      unicodeEmail,
      bareIdnUrl,
      zwEmail,
      zwEmail.replaceAll('\u200b', ''),
      asciiUrl,
      asciiEmail,
      schemeIdnUrl,
      wwwIdnUrl,
      fullwidthMatrixId,
      fullwidthMatrixId.normalize('NFKC'),
      fullwidthLocalpart,
    ].filter((s) => masked.includes(s))).toEqual([]);
    expect(mask(displayName)).toBe('[email]');
    expect(mask(roomTitle)).toBe('[link]');
    expect(mask(`updated ${editEmail}`)).toBe('updated [email]');
    expect(mask(`Where is the note for ${askEmail}`)).toBe('Where is the note for [email]');
    expect(mask(`said ${historySayEmail} and ${historyZwEmail}`)).toBe('said [email] and [email]');
  });

  it('sends the client message on screen to the provider with those addresses still redacted', async () => {
    const hs = homeserver();
    const { step, sent } = provider(() => Response.json(answerReply));
    await ask(hs.get, step, { kind: 'channel', layer: 'page', refs: [{ k: 'message', room: ROOM, event: EVENT_A }] });
    expect(hs.misses, hs.misses.join('\n')).toEqual([]);
    expect(sent).toHaveLength(1);
    expectRedacted(sent[0]!);
  });

  it('redacts the same addresses when the model reads the place, including the edited body', async () => {
    const hs = homeserver();
    let n = 0;
    const { step, sent } = provider((body) => {
      n += 1;
      if (n > 1) return Response.json(answerReply);
      const input = JSON.parse(body).input as { role?: string; content?: { text?: string }[] }[];
      const user = input.find((item) => item.role === 'user');
      const data = JSON.parse(user?.content?.[0]?.text ?? '{}') as { screen?: { handle?: string }[] };
      const handle = data.screen?.[0]?.handle;
      return Response.json({
        status: 'completed',
        output: [{ type: 'function_call', call_id: 'c1', name: 'read_place', arguments: JSON.stringify({ handle, before: null }) }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    });
    await ask(hs.get, step, { kind: 'channel', layer: 'page', refs: [{ k: 'place', room: ROOM }] });
    expect(hs.misses, hs.misses.join('\n')).toEqual([]);
    expect(sent.length).toBeGreaterThan(1);
    expectRedacted(sent.join('\n'), [editEmail, `updated ${editEmail}`]);
  });
});
