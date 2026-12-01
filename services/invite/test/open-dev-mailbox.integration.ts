// Fails while dev/docker-compose.yml publishes Mailpit on a non-loopback address without authentication.
// The invite service, device-confirmation mail, and homeserver SMTP all land in that inbox.
// Run: node --experimental-strip-types --test services/invite/test/open-dev-mailbox.integration.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import { mailer } from '../src/mail.ts';
import { matrixClient } from '../src/matrix.ts';
import { keyFrom } from '../src/secret.ts';
import { openStore } from '../src/store.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PROJECT = 'pasodrum-open-mailbox-test';
const COMPOSE = ['compose', '-f', 'dev/docker-compose.yml', '--env-file', 'dev/.env.example', '-p', PROJECT];
const SERVER = 'pasodrum.localhost';
const SPACE = `!ws:${SERVER}`;
const SOFIA = `@sofia:${SERVER}`;
const STAFF = 'staff-placeholder-token';
const CLIENT = 'client-placeholder-token';
const INVITE_EMAIL = 'invited.person@example.com';
const CHOSEN = 'placeholder-chosen-password';
const RESET_LINK = 'http://localhost:8008/_continuwuity/3pid/email/validate?session=placeholder-session&token=placeholder-token';

type Json = Record<string, unknown>;

function docker(...args: string[]): string {
  return execFileSync('docker', args, { cwd: ROOT, encoding: 'utf8', timeout: 60_000 }).trim();
}

function lanAddresses(): string[] {
  const ips: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address);
    }
  }
  return ips;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
}

/** The Matrix calls create(), claim(), and confirm() make, from services/invite/src/matrix.ts. */
function homeserver(passwordChange: { accepted: boolean }) {
  const passwords = new Map<string, string>();
  let invited = '';
  const state = [
    { type: 'm.room.name', state_key: '', content: { name: 'Pasodrum' } },
    { type: 'm.room.power_levels', state_key: '', content: { users: { [SOFIA]: 100 } } },
    { type: 'm.room.member', state_key: SOFIA, content: { membership: 'join', displayname: 'Sofia' } },
  ];
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://homeserver');
    const raw = await readBody(req);
    const body = (raw ? JSON.parse(raw) : {}) as Json;
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    const path = url.pathname;
    if (path === '/_matrix/client/v3/account/whoami') {
      if (token === STAFF) return sendJson(res, 200, { user_id: SOFIA, device_id: 'STAFF' });
      if (token === CLIENT && invited) return sendJson(res, 200, { user_id: invited, device_id: 'CLIENT' });
      return sendJson(res, 401, { errcode: 'M_UNKNOWN_TOKEN' });
    }
    if (path.endsWith('/state')) return sendJson(res, 200, state);
    if (path.includes('/directory/room/')) return sendJson(res, 200, { room_id: SPACE });
    if (path.endsWith('/register/available')) {
      const username = url.searchParams.get('username') ?? '';
      return sendJson(res, 200, { available: !passwords.has(username) });
    }
    if (path.endsWith('/register') && req.method === 'POST') {
      if (!body.auth) return sendJson(res, 401, { session: 'placeholder-registration-session' });
      const username = String(body.username);
      passwords.set(username, String(body.password));
      invited = `@${username}:${SERVER}`;
      return sendJson(res, 200, { access_token: 'fresh-placeholder-token', user_id: invited });
    }
    if (path.endsWith('/login') && req.method === 'POST') {
      const identifier = body.identifier as Json | undefined;
      const user = typeof identifier?.user === 'string' ? identifier.user : '';
      if (passwords.get(user) !== body.password) return sendJson(res, 403, { errcode: 'M_FORBIDDEN' });
      return sendJson(res, 200, { access_token: CLIENT, user_id: `@${user}:${SERVER}` });
    }
    if (path.endsWith('/account/password') && req.method === 'POST') {
      const auth = body.auth as Json | undefined;
      const identifier = auth?.identifier as Json | undefined;
      const user = typeof identifier?.user === 'string' ? identifier.user : '';
      if (passwords.get(user) !== auth?.password) return sendJson(res, 401, { errcode: 'M_FORBIDDEN' });
      passwords.set(user, String(body.new_password));
      passwordChange.accepted = body.new_password === CHOSEN;
      return sendJson(res, 200, {});
    }
    if (path.includes('/account_data/')) {
      if (req.method === 'GET') return sendJson(res, 404, { errcode: 'M_NOT_FOUND' });
      return sendJson(res, 200, {});
    }
    if (path.includes('/devices/')) return sendJson(res, 200, { display_name: 'Chrome on Mac' });
    if (path.includes('/state/m.room.member/')) return sendJson(res, 404, { errcode: 'M_NOT_FOUND' });
    if (req.method === 'PUT' || path.endsWith('/logout')) return sendJson(res, 200, {});
    console.error(`homeserver unhandled ${req.method} ${path}`);
    return sendJson(res, 500, { errcode: 'UNHANDLED' });
  });
}

function smtp(host: string, port: number, payload: string): Promise<void> {
  const commands = [
    'EHLO pasodrum.localhost\r\n',
    'MAIL FROM:<noreply@pasodrum.localhost>\r\n',
    'RCPT TO:<reset.person@example.com>\r\n',
    'DATA\r\n',
    payload,
    'QUIT\r\n',
  ];
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let buf = '';
    let i = 0;
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(5_000, () => fail(new Error('smtp timeout')));
    socket.on('error', fail);
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!/^\d{3} /.test(line)) continue;
        if (Number(line.slice(0, 3)) >= 400) return fail(new Error(line));
        if (i >= commands.length) {
          socket.end();
          resolve();
          return;
        }
        socket.write(commands[i++]!);
      }
    });
  });
}

type Binding = { HostIp: string; HostPort: string };

function strangerTargets(bindings: Binding[], lan: string[]): { host: string; port: string }[] {
  const targets: { host: string; port: string }[] = [];
  for (const binding of bindings) {
    const ip = binding.HostIp;
    if (ip === '' || ip === '0.0.0.0' || ip === '::') {
      for (const host of lan) targets.push({ host, port: binding.HostPort });
    } else if (ip !== '127.0.0.1' && ip !== '::1') {
      targets.push({ host: ip, port: binding.HostPort });
    }
  }
  return targets;
}

async function readPublished(targets: { host: string; port: string }[]): Promise<string> {
  const chunks: string[] = [];
  for (const target of targets) {
    const base = `http://${target.host}:${target.port}`;
    let list: Response;
    try {
      list = await fetch(`${base}/api/v1/messages`);
    } catch {
      continue;
    }
    const text = await list.text();
    chunks.push(text);
    if (!list.ok) continue;
    let ids: string[] = [];
    try {
      const body = JSON.parse(text) as { messages?: { ID?: string }[] };
      ids = (body.messages ?? []).flatMap((message) => (message.ID ? [message.ID] : []));
    } catch {
      continue;
    }
    for (const id of ids) {
      for (const path of [`/api/v1/message/${id}`, `/api/v1/message/${id}/raw`, `/view/${id}.txt`, `/view/${id}.html`]) {
        chunks.push(await fetch(base + path).then((res) => res.text()));
      }
    }
    chunks.push(await fetch(`${base}/api/v1/search?query=${encodeURIComponent('placeholder-token')}`).then((res) => res.text()));
  }
  return chunks.join('\n');
}

describe('development mailbox', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pasodrum-mailbox-'));
  const passwordChange = { accepted: false };
  const mxServer = homeserver(passwordChange);
  let inviteServer: Server;
  let inviteBase = '';
  let mailpitIp = '';
  let targets: { host: string; port: string }[] = [];

  before(async () => {
    docker(...COMPOSE, 'up', '-d', 'mailpit');
    const id = docker('compose', '-p', PROJECT, 'ps', '-q', 'mailpit');
    mailpitIp = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', id);
    const ports = JSON.parse(docker('inspect', '-f', '{{json .NetworkSettings.Ports}}', id)) as { '8025/tcp': Binding[] | null };
    targets = strangerTargets(ports['8025/tcp'] ?? [], lanAddresses());
    const deadline = Date.now() + 15_000;
    let last = 'not started';
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://${mailpitIp}:8025/livez`);
        if (res.ok) break;
        last = String(res.status);
      } catch (error) {
        last = (error as Error).message;
      }
      if (Date.now() >= deadline) throw new Error(`mailpit not ready: ${last}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const mxPort = await listen(mxServer);
    const store = openStore(join(dir, 'invites.db'));
    const app = createApp({
      cfg: {
        serverName: SERVER,
        publicUrl: 'http://localhost:5173',
        registrationToken: 'placeholder-registration-token',
        workspaceAlias: `#workspace:${SERVER}`,
        translate: null,
        translateDailyLimit: 0,
      },
      store,
      mx: matrixClient(`http://127.0.0.1:${mxPort}`),
      sendMail: mailer({ from: `Pasodrum work <invites@${SERVER}>`, mailpitUrl: `http://${mailpitIp}:8025` }),
      key: keyFrom('placeholder-invite-secret-not-a-real-key'),
      confirmKey: keyFrom('placeholder-confirm-secret-not-a-real-key', 'pasodrum-confirm-keys/v1', 'CONFIRM_KEY_SECRET'),
    });
    inviteServer = createServer(app);
    inviteBase = `http://127.0.0.1:${await listen(inviteServer)}`;
  });

  after(() => {
    inviteServer?.close();
    mxServer.close();
    rmSync(dir, { recursive: true, force: true });
    docker(...COMPOSE, 'down', '-t', '1');
  });

  it('does not let another machine read a join link, a confirm link, or homeserver mail', async () => {
    assert.ok(lanAddresses().length > 0, 'this host has no non-loopback address to test the published port');
    // Nothing published beyond loopback: another machine cannot open the inbox.
    if (targets.length === 0) return;
    const created = await api(inviteBase, STAFF, 'POST', '/api/invites', {
      email: INVITE_EMAIL,
      role: 'staff',
      spaceId: SPACE,
      locale: 'en',
      name: 'Invited Person',
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.emailed, true, created.text);
    const code = String(created.body.code);
    const resent = await api(inviteBase, STAFF, 'POST', `/api/invites/${code}/resend`);
    assert.equal(resent.status, 204, resent.text);

    const claimedId = String(created.body.userId);
    const handed = await api(inviteBase, CLIENT, 'POST', '/api/invites/confirm/key', {
      key: 'placeholder-recovery-key',
      keyId: 'placeholder-key-id',
    });
    assert.equal(handed.status, 204, handed.text);
    const started = await api(inviteBase, CLIENT, 'POST', '/api/invites/confirm/start', { locale: 'en', tz: 'UTC' });
    assert.equal(started.status, 200, started.text);

    const reset = [
      `From: Pasodrum work <noreply@${SERVER}>`,
      'To: reset.person@example.com',
      'Subject: Password reset',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Somebody, probably you, tried to reset your Matrix account\'s password.',
      RESET_LINK,
      '.',
      '',
    ].join('\r\n');
    await smtp(mailpitIp, 1025, reset);

    const inbox = await readPublished(targets);
    const problems: string[] = [];
    const join = inbox.match(/\/join\/([A-Za-z0-9_-]{24})/);
    if (join) {
      const claim = await api(inviteBase, null, 'POST', `/api/invites/${join[1]}/claim`, {
        name: 'Taken Over',
        password: CHOSEN,
        language: 'en',
      });
      problems.push(`join link was readable on a non-loopback interface; claim ${claim.status} ${claim.text}; homeserver accepted the chosen password: ${passwordChange.accepted}; invited account ${claimedId}`);
    }
    const confirm = inbox.match(/\/confirm\/([A-Za-z0-9_-]{24})/);
    if (confirm) {
      const tap = await api(inviteBase, null, 'POST', `/api/invites/confirm/${confirm[1]}`);
      problems.push(`confirm link was readable on a non-loopback interface; unauthenticated tap ${tap.status} ${tap.text}`);
    }
    if (inbox.includes(RESET_LINK)) problems.push('homeserver validation link delivered over SMTP was readable on a non-loopback interface');
    assert.deepEqual(problems, []);
  });
});

async function api(base: string, token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Json = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Json;
    } catch {
      parsed = {};
    }
  }
  return { status: res.status, text, body: parsed };
}
