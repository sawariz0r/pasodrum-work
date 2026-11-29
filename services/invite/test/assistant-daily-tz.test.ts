// Daily Assistant budget is one server day. Caller tz on hello and on GET /status must not open another one.
// The clock is 11:00 UTC: offsets -720, 0 and 840 then fall on three calendar dates (spec §6.3).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { createAssistant, type Assistant, type AssistantConfig } from '../src/assistant/index.ts';
import { costMicros, type Price } from '../src/assistant/usage.ts';
import type { Step, StepResult } from '../src/assistant/provider.ts';
import { CAPS } from '../src/assistant/wire.ts';

const TOKEN = 'team-member-token';
const USER = '@team:pasodrum.test';
const CLIENT = '@client:pasodrum.test';
const ROOM = '!workspace:pasodrum.test';
const ALIAS = '#workspace:pasodrum.test';
const SERVER_NAME = 'pasodrum.test';

/** 2026-11-29 11:00 UTC. -12h, 0 and +14h are 28, 29 and 30 November. */
const FIXED = Date.UTC(2026, 10, 29, 11, 0, 0);
/** The next UTC day, same time of day, used only after a budget read. */
const LATER = Date.UTC(2026, 10, 30, 11, 0, 0);

const price: Price = { in: 2, cached: 0.1, write: 2.5, out: 10 };
const dayUsd = CAPS.quick.setAsideMicros / 1_000_000;
const fullDay = { input: CAPS.quick.setAsideMicros / price.in, cached: 0, written: 0, output: 0, reasoning: 0 };
const shiftedDay = (at: number, tz: number) => new Date(at + tz * 60_000).toISOString().slice(0, 10);
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

const clock = { at: FIXED, arm: false, inserts: 0 };
const origPrepare = DatabaseSync.prototype.prepare;

before(() => {
  DatabaseSync.prototype.prepare = function (sql: string) {
    const stmt = origPrepare.call(this, sql);
    const text = String(sql);
    if (text.includes('assistant_usage') && text.includes('WHERE day = ?')) {
      const origGet = stmt.get as (...args: unknown[]) => unknown;
      stmt.get = ((...args: unknown[]) => {
        const row = origGet.apply(stmt, args);
        if (clock.arm) clock.at = FIXED;
        return row;
      }) as typeof stmt.get;
    }
    if (text.includes('assistant_usage') && /^\s*INSERT\b/i.test(text)) {
      const origRun = stmt.run as (...args: unknown[]) => unknown;
      stmt.run = ((...args: unknown[]) => {
        clock.inserts++;
        return origRun.apply(stmt, args);
      }) as typeof stmt.run;
    }
    return stmt;
  };
});

after(() => {
  DatabaseSync.prototype.prepare = origPrepare;
});

type Outcome = 'answer' | 'day-limit' | 'month-limit' | 'other';

function homeserver(userId: string) {
  const paths: string[] = [];
  const state = [
    { type: 'm.room.create', state_key: '', sender: USER, content: { room_version: '10' } },
    { type: 'm.room.member', state_key: userId, sender: userId, content: { membership: 'join' } },
    { type: 'm.room.power_levels', state_key: '', content: { users: { [userId]: 0 }, users_default: 0 } },
  ];
  const get = async (token: string, path: string) => {
    paths.push(path);
    if (token !== TOKEN) return { status: 401, body: {} };
    if (path === '/_matrix/client/v3/account/whoami') return { status: 200, body: { user_id: userId } };
    if (path === `/_matrix/client/v3/directory/room/${encodeURIComponent(ALIAS)}`) return { status: 200, body: { room_id: ROOM } };
    if (path === `/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/state`) return { status: 200, body: state };
    return { status: 404, body: {} };
  };
  return { get, paths };
}

function answerStep(): Step & { calls: number } {
  const step = async () => {
    step.calls++;
    const result: StepResult = {
      items: [{ type: 'function_call', name: 'answer', call_id: `call_${step.calls}`, arguments: JSON.stringify({ outcome: 'nothing', say: 'Nothing found.', parts: [] }) }],
      usage: fullDay,
    };
    return result;
  };
  step.calls = 0;
  return step;
}

async function serve(userId: string, now: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-tz-'));
  const dbPath = join(dir, 'assistant.db');
  const hs = homeserver(userId);
  const step = answerStep();
  const config: AssistantConfig = {
    apiKey: 'not-a-key', quick: 'q-model:low', thorough: 't-model:medium',
    prices: { 'q-model': price, 't-model': price }, dayUsd, monthUsd: 100,
    dbPath, workspaceAlias: ALIAS, serverName: SERVER_NAME,
  };
  const assistant: Assistant = createAssistant({
    get: hs.get, config, isClientAccount: (id) => id === CLIENT, isClientOf: () => false, allowIp: () => true, step, now,
  });
  const server: Server = createServer(async (req, res) => {
    const parts = new URL(req.url ?? '/', 'http://invite').pathname.split('/').slice(3);
    const r = await assistant.route(req, parts, { name: '?' });
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(r.body === undefined ? undefined : JSON.stringify(r.body));
  });
  server.on('upgrade', (req, socket, head) => {
    if (!assistant.upgrade(req, socket, head)) socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const rows = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare('SELECT at, day, tz, userId, costMicros, outcome FROM assistant_usage ORDER BY id').all() as {
        at: number; day: string; tz: number; userId: string; costMicros: number; outcome: string;
      }[];
    } finally {
      db.close();
    }
  };
  async function ask(tz: number): Promise<{ outcome: Outcome; code: number; inserts: number; calls: number }> {
    const before = clock.inserts;
    const callsBefore = step.calls;
    const seenAt = hs.paths.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/assistant/ask`);
    const seen: { t?: string; reason?: string }[] = [];
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (e) => resolve(e.code);
    });
    ws.onmessage = (e) => seen.push(JSON.parse(String(e.data)) as { t?: string; reason?: string });
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`socket failed before open; paths ${hs.paths.join(' ')}`));
    });
    ws.send(JSON.stringify({ t: 'auth', token: TOKEN, v: 1 }));
    const code = await Promise.race([
      closed,
      (async () => {
        for (let i = 0; i < 50 && !hs.paths.slice(seenAt).some((p) => p.endsWith('/state')); i++) await new Promise((r) => setImmediate(r));
        await new Promise((r) => setTimeout(r, 20));
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            t: 'hello', ask: 'What is the plan?', lang: 'en', tz, depth: 'quick', context: null, history: [],
            can: { parts: ['message', 'open'], proposals: [], views: [] },
          }));
        }
        return closed;
      })(),
    ]);
    const msg = seen.find((m) => m.t === 'error' || m.t === 'answer');
    const outcome: Outcome = msg?.t === 'answer' ? 'answer' : msg?.reason === 'day-limit' || msg?.reason === 'month-limit' ? msg.reason : 'other';
    return { outcome, code, inserts: clock.inserts - before, calls: step.calls - callsBefore };
  }
  async function status(tz: number) {
    const r = await fetch(`http://127.0.0.1:${port}/api/assistant/status?tz=${tz}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    return { status: r.status, body: await r.json() as { ask?: string; error?: string } };
  }
  return {
    ask, status, rows, paths: hs.paths, step,
    stop() {
      assistant.close();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('assistant daily budget and caller timezone', { concurrency: false }, () => {
  it('the frozen clock puts the three allowed offsets on three dates', () => {
    assert.equal(costMicros(price, fullDay), CAPS.quick.setAsideMicros);
    assert.deepEqual([-720, 0, 840].map((tz) => shiftedDay(FIXED, tz)), ['2026-11-28', '2026-11-29', '2026-11-30']);
  });

  it('a team member cannot buy a second or third daily budget by changing tz', async () => {
    clock.at = FIXED;
    clock.arm = false;
    const s = await serve(USER, () => clock.at);
    try {
      const first = await s.ask(-720);
      const statuses = [await s.status(-720), await s.status(0), await s.status(840)];
      const ran = [first, await s.ask(-720), await s.ask(0), await s.ask(840)];
      const recorded = s.rows();
      const onServerDay = recorded.filter((r) => utcDay(r.at) === utcDay(FIXED)).reduce((n, r) => n + r.costMicros, 0);
      assert.deepEqual({
        outcomes: ran.map((r) => r.outcome),
        codes: ran.map((r) => r.code),
        inserts: ran.map((r) => r.inserts),
        providerCalls: ran.map((r) => r.calls),
        statuses: statuses.map((r) => r.body.ask),
        onServerDay,
        rows: recorded.map((r) => ({ tz: r.tz, cost: r.costMicros, outcome: r.outcome })),
      }, {
        outcomes: ['answer', 'day-limit', 'day-limit', 'day-limit'],
        codes: [1000, 1000, 1000, 1000],
        inserts: [1, 0, 0, 0],
        providerCalls: [1, 0, 0, 0],
        statuses: ['day', 'day', 'day'],
        onServerDay: CAPS.quick.setAsideMicros,
        rows: [{ tz: -720, cost: CAPS.quick.setAsideMicros, outcome: 'nothing' }],
      });
    } finally {
      s.stop();
    }
  });

  it('reading the day budget again between the check and the insert cannot charge an exhausted server day', async () => {
    clock.at = FIXED;
    clock.arm = false;
    const s = await serve(USER, () => clock.at);
    try {
      const first = await s.ask(-720);
      assert.equal(first.outcome, 'answer');
      clock.at = LATER;
      clock.arm = true;
      const second = await s.ask(-720);
      const recorded = s.rows();
      const onFirstServerDay = recorded.filter((r) => utcDay(r.at) === utcDay(FIXED)).reduce((n, r) => n + r.costMicros, 0);
      assert.equal(onFirstServerDay, CAPS.quick.setAsideMicros, JSON.stringify({ second, rows: recorded }));
      if (second.outcome === 'answer') {
        assert.equal(utcDay(recorded.at(-1)!.at), utcDay(LATER));
        assert.equal(second.inserts, 1);
      } else {
        assert.equal(second.outcome, 'day-limit');
        assert.equal(second.inserts, 0);
        assert.equal(second.calls, 0);
      }
    } finally {
      clock.arm = false;
      s.stop();
    }
  });

  it('a client account is refused before a usage row is written', async () => {
    clock.at = FIXED;
    clock.arm = false;
    const s = await serve(CLIENT, () => clock.at);
    try {
      const ran = await s.ask(0);
      assert.equal(ran.code, 4403);
      assert.equal(ran.inserts, 0);
      assert.equal(ran.calls, 0);
      assert.deepEqual(s.rows(), []);
    } finally {
      s.stop();
    }
  });
});
