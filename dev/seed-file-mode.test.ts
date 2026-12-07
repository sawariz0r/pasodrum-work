// Fails while `pnpm dev:seed` stores a non-local homeserver's password and access
// tokens in a file other accounts can read. Passes once that file and dev/data
// are created so only the owner can read them.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const dataDir = fileURLToPath(new URL('./data/', import.meta.url));
const serverName = 'perm.invalid';
const seedPath = fileURLToPath(new URL(`./data/seed-${serverName}.json`, import.meta.url));
const reader = 'pdseedprobe';
const people = ['sofia', 'ingrid', 'jonas', 'tanaka', 'henrik_nordlys.no', 'lea_freelance.dev'] as const;

type SeedFile = { password: string; tokens: Record<string, string> };

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: repo, env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('expected a TCP port');
      resolve(address.port);
    });
  });
}

test('non-local seed credentials are not readable by another account', async () => {
  const registered = new Set<string>();
  let registeredPassword = '';
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url ?? '';
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && url === '/_matrix/client/v3/register') {
      const body = JSON.parse(raw) as { username?: string; password?: string; auth?: { session?: string } };
      if (!body.auth) return send(401, { session: 'placeholder-session' });
      if (typeof body.username === 'string') registered.add(body.username);
      if (registeredPassword === '') registeredPassword = body.password ?? '';
      return send(200, { access_token: `placeholder-token-${body.username}`, user_id: `@${body.username}:${serverName}` });
    }
    if (req.method === 'POST' && url === '/_matrix/client/v3/createRoom') {
      return send(200, { room_id: `!room${registered.size}:${serverName}` });
    }
    if (url.startsWith('/_matrix/client/v3/register/available')) return send(400, { errcode: 'M_USER_IN_USE' });
    if (url.includes('/account/whoami')) {
      const owner = req.headers.authorization === 'Bearer placeholder-token-sofia';
      return send(owner ? 200 : 401, owner ? { user_id: `@sofia:${serverName}` } : { errcode: 'M_UNKNOWN_TOKEN' });
    }
    if (url.includes('/messages')) {
      return send(200, {
        chunk: [
          { event_id: '$reply', sender: `@pasodrum:${serverName}`, type: 'm.room.message', content: { body: 'ok' } },
          { event_id: '$seed-event', sender: `@sofia:${serverName}`, type: 'm.room.message', content: { body: 'admin' } },
        ],
      });
    }
    if (url.includes('/send/')) return send(200, { event_id: '$seed-event' });
    return send(200, {});
  });

  const aside = `${dataDir.replace(/\/$/, '')}.aside-${process.pid}`;
  const tracePath = `${tmpdir()}/seed-file-mode-${process.pid}.trace`;
  let moved = false;
  const previousUmask = process.umask(0o022);
  spawnSync('sudo', ['-n', 'userdel', '--force', reader], { encoding: 'utf8' });
  const added = spawnSync('sudo', ['-n', 'useradd', '--no-create-home', '--user-group', reader], { encoding: 'utf8' });
  assert.equal(added.status, 0, added.stderr);

  try {
    if (existsSync(dataDir)) {
      renameSync(dataDir, aside);
      moved = true;
    }
    const port = await listen(server);
    const base = `http://127.0.0.1:${port}`;
    assert.equal(base.startsWith('http://localhost'), false);
    const seeded = await run('strace', [
      '-f', '-o', tracePath, '-s', '256', '-e', 'trace=openat,mkdir,mkdirat,chmod,fchmod',
      process.execPath, 'dev/seed.ts',
    ], {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      LANG: process.env.LANG ?? 'C',
      TMPDIR: tmpdir(),
      MATRIX_BASE: base,
      MATRIX_SERVER: serverName,
      REGISTRATION_TOKEN: 'placeholder-registration-token',
    });
    const scrub = (text: string) => (registeredPassword ? text.replaceAll(registeredPassword, '[password]') : text);
    const detail = `${scrub(seeded.stdout)}\n${scrub(seeded.stderr)}`;
    assert.equal(seeded.status, 0, detail);
    assert.equal(existsSync(seedPath), true);

    const stored = JSON.parse(readFileSync(seedPath, 'utf8')) as SeedFile;
    assert.equal(registeredPassword !== '' && stored.password === registeredPassword, true);
    const localPassword = await run(process.execPath, ['--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { PASSWORD } from './dev/lib.ts';
      const storedPassword = JSON.parse(readFileSync(process.argv[1], 'utf8')).password;
      process.exit(storedPassword === PASSWORD ? 0 : 2);
    `, seedPath], {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      LANG: process.env.LANG ?? 'C',
      MATRIX_BASE: 'http://localhost:9',
      MATRIX_SERVER: 'unused.invalid',
    });
    assert.equal(localPassword.status, 2);
    for (const who of people) assert.equal(stored.tokens[who] === `placeholder-token-${who}`, true);
    assert.deepEqual([...registered].sort(), [...people].sort());

    const whoami = await fetch(`${base}/_matrix/client/v3/account/whoami`, {
      headers: { authorization: `Bearer ${stored.tokens.sofia}` },
    });
    assert.equal(whoami.status, 200);
    assert.equal(((await whoami.json()) as { user_id: string }).user_id, `@sofia:${serverName}`);

    const trace = readFileSync(tracePath, 'utf8');
    const fileCreateModes = trace.split('\n')
      .filter((line) => line.includes(`seed-${serverName}.json`) && line.includes('O_CREAT'))
      .map((line) => /, (0[0-7]+)\)\s*=/.exec(line)?.[1])
      .filter((mode): mode is string => mode !== undefined)
      .map((mode) => Number.parseInt(mode, 8));
    const dirCreateModes = trace.split('\n')
      .filter((line) => /mkdir(at)?\(/.test(line) && line.includes('/dev/data'))
      .map((line) => /, (0[0-7]+)\)\s*=/.exec(line)?.[1])
      .filter((mode): mode is string => mode !== undefined)
      .map((mode) => Number.parseInt(mode, 8));
    const fileMode = statSync(seedPath).mode & 0o777;
    const dirMode = statSync(dataDir).mode & 0o777;
    const probe = spawnSync('sudo', ['-n', '-u', reader, 'cat', seedPath], { encoding: 'utf8' });
    const readCredentials = probe.status === 0 && probe.stdout.includes('"password"') && probe.stdout.includes('"tokens"');

    const problems: string[] = [];
    if (fileCreateModes.length === 0) problems.push('seed file was not created by open');
    if (fileCreateModes.some((mode) => (mode & 0o077) !== 0)) problems.push(`open mode ${fileCreateModes.map((mode) => mode.toString(8)).join(',')}`);
    if (dirCreateModes.length === 0) problems.push('data directory was not created by mkdir');
    if (dirCreateModes.some((mode) => (mode & 0o077) !== 0)) problems.push(`mkdir mode ${dirCreateModes.map((mode) => mode.toString(8)).join(',')}`);
    if ((fileMode & 0o077) !== 0) problems.push(`file mode ${fileMode.toString(8)}`);
    if ((dirMode & 0o077) !== 0) problems.push(`directory mode ${dirMode.toString(8)}`);
    if (readCredentials) problems.push('another account read the seed file');
    else if (probe.status !== 0 && !probe.stderr.includes('Permission denied')) problems.push(`reader exited ${probe.status}: ${probe.stderr.trim()}`);
    assert.deepEqual(problems, []);
  } finally {
    process.umask(previousUmask);
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
    if (moved) renameSync(aside, dataDir);
    rmSync(tracePath, { force: true });
    spawnSync('sudo', ['-n', 'userdel', '--force', reader], { encoding: 'utf8' });
  }
});
