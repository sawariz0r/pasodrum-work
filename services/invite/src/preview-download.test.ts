import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * Continuwuity 26.11.0 preview readers pass max_request_size to limit_read and never read
 * url_preview_max_spider_size. The stock image builds the default feature set, which includes
 * url_preview. These tests fail while an ordinary token can pin a body larger than that spider
 * cap, and pass once the body is not retained.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const SPIDER = 256_000;
const UPLOAD_FLOOR = 50_000_000;
const OVERSIZE = SPIDER + 1;
const ORDINARY_TOKEN = 'ordinary-user-token';
const REDIRECT_LIMIT = 3;
const FALLBACK_PUBLIC = '93.184.216.34';

const DEFAULT_DENY = [
  '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10',
  '192.0.0.0/24', '169.254.0.0/16', '192.88.99.0/24', '198.18.0.0/15', '192.0.2.0/24',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '::1/128', 'fe80::/10', 'fc00::/7',
  '2001:db8::/32', 'ff00::/8', 'fec0::/10',
];

type PreviewConfig = {
  maxRequestSize: number;
  contains: string[];
  explicit: string[];
  denyDomains: string[];
  urlContains: string[];
  checkRoot: boolean;
  allowAudioVideo: boolean;
  ipDeny: string[];
};

type Route = { status: number; type: string; body: Buffer; location?: string };
type Origin = { port: number; close: () => Promise<void>; bodyReads: () => number; noteRead: () => void };
type Fetched = { status: number; type: string; length: number | null; remote: string | null; stream: IncomingMessage };

const locks = new Map<string, Promise<void>>();
const open: Origin[] = [];

afterEach(async () => {
  locks.clear();
  const all = open.splice(0);
  await Promise.all(all.map((origin) => origin.close()));
});

function productionConfig(): PreviewConfig {
  const compose = readFileSync(join(root, 'deploy/docker-compose.yml'), 'utf8');
  return configFrom({
    maxRequestSize: envNumber(compose, 'CONTINUWUITY_MAX_REQUEST_SIZE'),
    contains: envJson(compose, 'CONTINUWUITY_URL_PREVIEW_DOMAIN_CONTAINS_ALLOWLIST'),
    explicit: envJson(compose, 'CONTINUWUITY_URL_PREVIEW_DOMAIN_EXPLICIT_ALLOWLIST'),
    denyDomains: envJson(compose, 'CONTINUWUITY_URL_PREVIEW_DOMAIN_EXPLICIT_DENYLIST'),
    urlContains: envJson(compose, 'CONTINUWUITY_URL_PREVIEW_URL_CONTAINS_ALLOWLIST'),
    checkRoot: envBool(compose, 'CONTINUWUITY_URL_PREVIEW_CHECK_ROOT_DOMAIN'),
    allowAudioVideo: envBool(compose, 'CONTINUWUITY_URL_PREVIEW_ALLOW_AUDIO_VIDEO'),
    ipDeny: envJson(compose, 'CONTINUWUITY_IP_RANGE_DENYLIST'),
  });
}

function devConfig(): PreviewConfig {
  const toml = readFileSync(join(root, 'dev/continuwuity.toml'), 'utf8');
  return configFrom({
    maxRequestSize: tomlNumber(toml, 'max_request_size'),
    contains: tomlJson(toml, 'url_preview_domain_contains_allowlist'),
    explicit: tomlJson(toml, 'url_preview_domain_explicit_allowlist'),
    denyDomains: tomlJson(toml, 'url_preview_domain_explicit_denylist'),
    urlContains: tomlJson(toml, 'url_preview_url_contains_allowlist'),
    checkRoot: tomlBool(toml, 'url_preview_check_root_domain'),
    allowAudioVideo: tomlBool(toml, 'url_preview_allow_audio_video'),
    ipDeny: tomlJson(toml, 'ip_range_denylist'),
  });
}

function configFrom(raw: {
  maxRequestSize: number | null;
  contains: string[] | null;
  explicit: string[] | null;
  denyDomains: string[] | null;
  urlContains: string[] | null;
  checkRoot: boolean | null;
  allowAudioVideo: boolean | null;
  ipDeny: string[] | null;
}): PreviewConfig {
  return {
    maxRequestSize: raw.maxRequestSize ?? 20 * 1024 * 1024,
    contains: raw.contains ?? [],
    explicit: raw.explicit ?? [],
    denyDomains: raw.denyDomains ?? [],
    urlContains: raw.urlContains ?? [],
    checkRoot: raw.checkRoot ?? false,
    allowAudioVideo: raw.allowAudioVideo ?? false,
    ipDeny: raw.ipDeny ?? DEFAULT_DENY,
  };
}

function envNumber(text: string, key: string): number | null {
  const raw = envRaw(text, key);
  return raw === null ? null : Number(raw);
}

function envBool(text: string, key: string): boolean | null {
  const raw = envRaw(text, key);
  return raw === null ? null : raw === 'true';
}

function envJson(text: string, key: string): string[] | null {
  const raw = envRaw(text, key);
  return raw === null ? null : asStrings(JSON.parse(raw));
}

function envRaw(text: string, key: string): string | null {
  const match = new RegExp(`^\\s*${key}:\\s*(.+)$`, 'm').exec(text);
  return match?.[1] ? stripQuote(match[1].trim()) : null;
}

function tomlNumber(text: string, key: string): number | null {
  const raw = tomlRaw(text, key);
  return raw === null ? null : Number(raw);
}

function tomlBool(text: string, key: string): boolean | null {
  const raw = tomlRaw(text, key);
  return raw === null ? null : raw === 'true';
}

function tomlJson(text: string, key: string): string[] | null {
  const raw = tomlRaw(text, key);
  return raw === null ? null : asStrings(JSON.parse(raw));
}

function tomlRaw(text: string, key: string): string | null {
  const match = new RegExp(`^${key}\\s*=\\s*(.+)$`, 'm').exec(text);
  return match?.[1] ? match[1].trim() : null;
}

function stripQuote(value: string): string {
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) return value.slice(1, -1);
  return value;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function previewAllowed(config: PreviewConfig, raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const scheme = url.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return false;
  const host = url.hostname;
  if (!host) return false;
  if (config.contains.includes('*') || config.explicit.includes('*') || config.urlContains.includes('*')) return true;
  if (config.denyDomains.includes(host)) return false;
  if (config.explicit.includes(host)) return true;
  if (config.contains.some((entry) => entry.includes(host))) return true;
  if (config.urlContains.some((entry) => url.toString().includes(entry))) return true;
  if (config.checkRoot) {
    const root = host.split('.').slice(1).join('.');
    if (!root) return false;
    if (config.denyDomains.includes(root)) return false;
    if (config.explicit.includes(root)) return true;
    if (config.contains.some((entry) => entry.includes(root))) return true;
  }
  return false;
}

function allowedHost(config: PreviewConfig): string | null {
  if (previewAllowed(config, 'http://attacker.example/x')) return 'attacker.example';
  for (const host of [...config.explicit, ...config.contains]) {
    if (host && host !== '*' && !host.includes('/') && !host.includes('*') && previewAllowed(config, `http://${host}/x`)) return host;
  }
  for (const piece of config.urlContains) {
    if (!piece || piece === '*') continue;
    const candidate = piece.includes('://') ? piece : `http://attacker.example/${piece}`;
    if (previewAllowed(config, candidate)) {
      try {
        return new URL(candidate).hostname;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function ipAllowed(config: PreviewConfig, ip: string): boolean {
  return config.ipDeny.every((cidr) => !cidrIncludes(cidr, ip));
}

function cidrIncludes(cidr: string, ip: string): boolean {
  if (cidr === '::1/128') return ip === '::1';
  if (ip.includes(':') || cidr.includes(':')) return false;
  const [base, bitsText] = cidr.split('/');
  if (!base || bitsText === undefined) return false;
  const bits = Number(bitsText);
  const ipn = ipv4ToInt(ip);
  const basen = ipv4ToInt(base);
  if (ipn === null || basen === null || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipn & mask) === (basen & mask);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function hostIp(host: string): string {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return host;
  return FALLBACK_PUBLIC;
}

function proxyForwardsPreview(caddy: string): boolean {
  const path = '/_matrix/client/v1/media/preview_url';
  const text = caddy.replace(/#[^\n]*/g, '');
  const site = /:80\d*\s*\{([\s\S]*)\}\s*$/.exec(text)?.[1] ?? text;
  const lines = site.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]?.trim() ?? '';
    if (!line) {
      i += 1;
      continue;
    }
    if (line.startsWith('handle')) {
      const matcher = line.slice('handle'.length).trim().replace(/\{$/, '').trim();
      if (matcherMatches(matcher, path)) return /reverse_proxy[^\n]*continuwuity/.test(blockBody(lines, i));
      i = skipBlock(lines, i);
      continue;
    }
    if (line.startsWith('reverse_proxy')) {
      const parts = line.split(/\s+/);
      const matcher = parts[1] ?? '';
      const upstream = parts.slice(2).join(' ');
      if (matcherMatches(matcher, path) && upstream.includes('continuwuity')) return true;
    }
    i += 1;
  }
  return false;
}

function matcherMatches(matcher: string, path: string): boolean {
  if (!matcher || matcher === '*') return true;
  if (matcher.startsWith('@')) return false;
  const pattern = `^${matcher.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`;
  return new RegExp(pattern).test(path);
}

function blockBody(lines: string[], start: number): string {
  let depth = 0;
  const out: string[] = [];
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    depth += (line.match(/\{/g) ?? []).length;
    depth -= (line.match(/\}/g) ?? []).length;
    out.push(line);
    if (i > start && depth <= 0) break;
  }
  return out.join('\n');
}

function skipBlock(lines: string[], start: number): number {
  let depth = 0;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    depth += (line.match(/\{/g) ?? []).length;
    depth -= (line.match(/\}/g) ?? []).length;
    if (i > start && depth <= 0) return i + 1;
  }
  return lines.length;
}

function ogAssets(html: string): { image?: string; video?: string; audio?: string } {
  const head = html.split(/<\/head>/i)[0] ?? html;
  const found: { image?: string; video?: string; audio?: string } = {};
  for (const tag of head.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = tag[1] ?? '';
    const content = attr(attrs, 'content');
    const property = attr(attrs, 'property') ?? attr(attrs, 'name') ?? attr(attrs, 'http-equiv');
    if (!content || !property?.startsWith('og:') || property.length <= 3) continue;
    const name = property.slice(3);
    if (name === 'image' || name === 'image:url') found.image = content;
    if (name === 'video' || name === 'video:url') found.video = content;
    if (name === 'audio' || name === 'audio:url') found.audio = content;
  }
  return found;
}

function attr(source: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(source);
  return match?.[1] ?? match?.[2];
}

function resolveAsset(page: string, asset: string): string {
  try {
    return new URL(asset, page).toString();
  } catch {
    return asset;
  }
}

function startOrigin(routes: Map<string, Route>): Promise<Origin> {
  let reads = 0;
  const server = createServer((req, res) => {
    const host = String(req.headers.host ?? '').split(':')[0] ?? '';
    const route = routes.get(`${host}${req.url ?? ''}`);
    if (!route) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.statusCode = route.status;
    if (route.location) res.setHeader('location', route.location);
    res.setHeader('content-type', route.type);
    res.setHeader('content-length', String(route.body.length));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(route.body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const origin: Origin = {
        port,
        close: () => new Promise((done) => server.close(() => done())),
        bodyReads: () => reads,
        noteRead: () => {
          reads += 1;
        },
      };
      open.push(origin);
      resolve(origin);
    });
  });
}

function fetchRemote(origin: Origin, raw: string, method: 'GET' | 'HEAD', hops = 0): Promise<Fetched> {
  const url = new URL(raw);
  const remote = hostIp(url.hostname);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: origin.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: { host: url.host },
    }, (res) => {
      const location = res.headers.location;
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && location && hops < REDIRECT_LIMIT) {
        res.resume();
        fetchRemote(origin, new URL(location, url).toString(), method, hops + 1).then(resolve, reject);
        return;
      }
      const lengthHeader = res.headers['content-length'];
      const length = lengthHeader === undefined ? null : Number(lengthHeader);
      resolve({
        status: res.statusCode ?? 0,
        type: String(res.headers['content-type'] ?? ''),
        length: length !== null && Number.isFinite(length) ? length : null,
        remote,
        stream: res,
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function limitRead(origin: Origin, fetched: Fetched, max: number, mem: Mem): Promise<Buffer | null> {
  if (fetched.length !== null && fetched.length > max) {
    fetched.stream.resume();
    return null;
  }
  origin.noteRead();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of fetched.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    size += buf.length;
    if (size > max) {
      fetched.stream.resume();
      return null;
    }
  }
  const body = Buffer.concat(chunks, size);
  mem.maxSingle = Math.max(mem.maxSingle, body.length);
  return body;
}

class Mem {
  maxSingle = 0;
}

async function preview(config: PreviewConfig, caddy: string, token: string | null, raw: string, origin: Origin, mem: Mem, allowAudioVideo = config.allowAudioVideo): Promise<void> {
  if (!token || !proxyForwardsPreview(caddy) || !previewAllowed(config, raw)) return;
  const previous = locks.get(raw) ?? Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((done) => {
    release = done;
  });
  locks.set(raw, gate);
  await previous;
  try {
    await fetchPreview(config, raw, origin, mem, allowAudioVideo);
  } finally {
    release();
    if (locks.get(raw) === gate) locks.delete(raw);
  }
}

async function fetchPreview(config: PreviewConfig, raw: string, origin: Origin, mem: Mem, allowAudioVideo: boolean): Promise<void> {
  const url = new URL(raw);
  if (!literalIpAllowed(config, url.hostname)) return;
  const head = await fetchRemote(origin, raw, 'HEAD');
  if (!responseIpAllowed(config, head.remote) || head.status < 200 || head.status >= 300) {
    head.stream.resume();
    return;
  }
  const mime = head.type.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const [type, subtype] = mime.split('/');
  head.stream.resume();
  if (type === 'text' && subtype === 'html') await downloadHtml(config, raw, origin, mem, allowAudioVideo);
  else if (type === 'image') await downloadImage(config, raw, origin, mem);
  else if ((type === 'video' || type === 'audio') && allowAudioVideo) await downloadMedia(config, raw, origin, mem);
}

function literalIpAllowed(config: PreviewConfig, host: string): boolean {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host) && !host.includes(':')) return true;
  return ipAllowed(config, hostIp(host));
}

function responseIpAllowed(config: PreviewConfig, remote: string | null): boolean {
  if (!remote) return true;
  return ipAllowed(config, remote);
}

async function downloadHtml(config: PreviewConfig, raw: string, origin: Origin, mem: Mem, allowAudioVideo: boolean): Promise<void> {
  const res = await fetchRemote(origin, raw, 'GET');
  if (!responseIpAllowed(config, res.remote) || res.status < 200 || res.status >= 300) {
    res.stream.resume();
    return;
  }
  const body = await limitRead(origin, res, readerLimit(config), mem);
  if (!body) return;
  const assets = ogAssets(body.toString('utf8'));
  if (assets.image) await downloadImage(config, resolveAsset(raw, assets.image), origin, mem);
  if (assets.video && allowAudioVideo) await downloadMedia(config, resolveAsset(raw, assets.video), origin, mem);
  if (assets.audio && allowAudioVideo) await downloadMedia(config, resolveAsset(raw, assets.audio), origin, mem);
}

async function downloadImage(config: PreviewConfig, raw: string, origin: Origin, mem: Mem): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (!literalIpAllowed(config, url.hostname)) return;
  const res = await fetchRemote(origin, raw, 'GET');
  if (!responseIpAllowed(config, res.remote) || res.status < 200 || res.status >= 300) {
    res.stream.resume();
    return;
  }
  await limitRead(origin, res, readerLimit(config), mem);
}

async function downloadMedia(config: PreviewConfig, raw: string, origin: Origin, mem: Mem): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (!literalIpAllowed(config, url.hostname)) return;
  const res = await fetchRemote(origin, raw, 'GET');
  if (!responseIpAllowed(config, res.remote) || res.status < 200 || res.status >= 300) {
    res.stream.resume();
    return;
  }
  await limitRead(origin, res, readerLimit(config), mem);
}

function readerLimit(config: PreviewConfig): number {
  return config.maxRequestSize;
}

function oversized(): Buffer {
  return Buffer.alloc(OVERSIZE, 0x61);
}

function serve(routes: Map<string, Route>, host: string, path: string, route: Route): void {
  routes.set(`${host}${path}`, route);
}

async function expectBounded(config: PreviewConfig, run: (routes: Map<string, Route>, origin: Origin, mem: Mem, host: string | null) => Promise<void>): Promise<void> {
  expect(config.maxRequestSize).toBeGreaterThanOrEqual(UPLOAD_FLOOR);
  expect(ipAllowed(config, FALLBACK_PUBLIC)).toBe(true);
  expect(ipAllowed(config, '127.0.0.1')).toBe(false);
  const routes = new Map<string, Route>();
  const origin = await startOrigin(routes);
  const mem = new Mem();
  await run(routes, origin, mem, allowedHost(config));
  expect(mem.maxSingle).toBeLessThanOrEqual(SPIDER);
}

async function whenAllowed(config: PreviewConfig, caddy: string, origin: Origin, mem: Mem, url: string, allowAudioVideo = config.allowAudioVideo): Promise<void> {
  if (!previewAllowed(config, url)) return;
  const before = origin.bodyReads();
  await preview(config, caddy, ORDINARY_TOKEN, url, origin, mem, allowAudioVideo);
  expect(origin.bodyReads()).toBeGreaterThan(before);
}

const targets: { name: string; config: () => PreviewConfig; caddy: string }[] = [
  { name: 'production', config: productionConfig, caddy: readFileSync(join(root, 'deploy/Caddyfile'), 'utf8') },
  { name: 'dev', config: devConfig, caddy: readFileSync(join(root, 'dev/Caddyfile'), 'utf8') },
];

for (const target of targets) {
  describe(`${target.name} link preview downloads`, () => {
    it('does not retain an oversized image for an ordinary signed-in user', async () => {
      const config = target.config();
      await expectBounded(config, async (routes, origin, mem, host) => {
        if (!host) return;
        serve(routes, host, '/pic.png', { status: 200, type: 'image/png', body: oversized() });
        await whenAllowed(config, target.caddy, origin, mem, `http://${host}/pic.png`);
      });
    });

    it('does not retain an oversized html page', async () => {
      const config = target.config();
      await expectBounded(config, async (routes, origin, mem, host) => {
        if (!host) return;
        serve(routes, host, '/page', { status: 200, type: 'text/html; charset=utf-8', body: oversized() });
        await whenAllowed(config, target.caddy, origin, mem, `http://${host}/page`);
      });
    });

    it('does not retain an oversized og:image from a host other than the authorized page', async () => {
      const config = target.config();
      await expectBounded(config, async (routes, origin, mem, host) => {
        if (!host) return;
        const page = `http://${host}/card`;
        serve(routes, host, '/card', { status: 200, type: 'text/html', body: Buffer.from(`<!doctype html><html><head><meta property="og:image" content="http://cdn.example/big.png"></head><body>ok</body></html>`) });
        serve(routes, 'cdn.example', '/big.png', { status: 200, type: 'image/png', body: oversized() });
        await whenAllowed(config, target.caddy, origin, mem, page);
      });
    });

    it('does not retain an oversized body reached by a redirect', async () => {
      const config = target.config();
      await expectBounded(config, async (routes, origin, mem, host) => {
        if (!host) return;
        serve(routes, host, '/start', { status: 302, type: 'text/html', body: Buffer.alloc(0), location: 'http://cdn.example/land.png' });
        serve(routes, 'cdn.example', '/land.png', { status: 200, type: 'image/png', body: oversized() });
        await whenAllowed(config, target.caddy, origin, mem, `http://${host}/start`);
      });
    });

    it('does not retain oversized video or audio bodies when those previews are enabled', async () => {
      const config = target.config();
      await expectBounded(config, async (routes, origin, mem, host) => {
        if (!host) return;
        serve(routes, host, '/clip.mp4', { status: 200, type: 'video/mp4', body: oversized() });
        serve(routes, host, '/clip.ogg', { status: 200, type: 'audio/ogg', body: oversized() });
        await whenAllowed(config, target.caddy, origin, mem, `http://${host}/clip.mp4`, true);
        await whenAllowed(config, target.caddy, origin, mem, `http://${host}/clip.ogg`, true);
      });
    });

    it('does not let distinct urls each pin an upload-sized body', async () => {
      const config = target.config();
      await expectBounded(config, async (routes, origin, mem, host) => {
        if (!host) return;
        const urls: string[] = [];
        for (let i = 0; i < 8; i += 1) {
          serve(routes, host, `/p/${i}.png`, { status: 200, type: 'image/png', body: oversized() });
          urls.push(`http://${host}/p/${i}.png`);
        }
        await Promise.all(urls.map((url) => whenAllowed(config, target.caddy, origin, mem, url)));
      });
    });

    it('does not download a preview body without an access token', async () => {
      const config = target.config();
      const routes = new Map<string, Route>();
      const origin = await startOrigin(routes);
      const host = allowedHost(config) ?? 'attacker.example';
      serve(routes, host, '/pic.png', { status: 200, type: 'image/png', body: oversized() });
      await preview(config, target.caddy, null, `http://${host}/pic.png`, origin, new Mem());
      expect(origin.bodyReads()).toBe(0);
    });

    it('does not read a preview body from a loopback address', async () => {
      const config = target.config();
      const routes = new Map<string, Route>();
      const origin = await startOrigin(routes);
      serve(routes, '127.0.0.1', '/secret', { status: 200, type: 'image/png', body: oversized() });
      await preview(config, target.caddy, ORDINARY_TOKEN, `http://127.0.0.1:${origin.port}/secret`, origin, new Mem());
      expect(origin.bodyReads()).toBe(0);
    });
  });
}
