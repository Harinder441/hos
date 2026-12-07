import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { Provider, ProviderKeys } from '../adapters/provider-keys.js';

export const ANTHROPIC_UPSTREAM = 'https://api.anthropic.com';
export const GOOGLE_UPSTREAM = 'https://generativelanguage.googleapis.com';
const DROPPED = new Set(['host', 'connection', 'content-length', 'x-api-key', 'x-goog-api-key', 'authorization', 'transfer-encoding', 'keep-alive', 'proxy-authorization']);
const DROPPED_BACK = new Set(['connection', 'content-length', 'transfer-encoding', 'content-encoding', 'keep-alive']);
export const PROXY_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['POST', '/v1/messages'],
  ['POST', '/v1/messages/count_tokens'],
];
export const GOOGLE_ROUTE = /^\/v1beta\/models\/[A-Za-z0-9.-]+:(generateContent|streamGenerateContent|countTokens)$/;

interface Route {
  name: string;
  header: string;
  allows(method: string | undefined, path: string): boolean;
  refused: string;
}

const ROUTES: Record<Provider, Route> = {
  anthropic: {
    name: 'Anthropic',
    header: 'x-api-key',
    allows: (method, path) => PROXY_ROUTES.some(([m, p]) => m === method && p === path),
    refused: 'hos forwards only the Anthropic Messages API',
  },
  google: {
    name: 'Google',
    header: 'x-goog-api-key',
    allows: (method, path) => method === 'POST' && GOOGLE_ROUTE.test(path),
    refused: 'hos forwards only the Gemini generateContent API',
  },
};

export interface ProxyLease {
  baseUrl: string;
  googleUrl: string;
  revoke(): void;
}

type Upstream = string | (() => Promise<string>);

export interface KeyProxyOptions {
  keys: ProviderKeys;
  upstream?: Upstream;
  googleUpstream?: Upstream;
}

export class KeyProxy {
  private readonly tokens = new Map<string, { chatId: string; keys: Partial<Record<Provider, string>> }>();
  private server: Server | undefined;
  private listening: Promise<number> | undefined;
  private readonly keys: ProviderKeys;
  private readonly upstreams: Record<Provider, () => Promise<string>>;

  constructor(options: KeyProxyOptions) {
    this.keys = options.keys;
    const lazy = (upstream: Upstream) => (typeof upstream === 'string' ? async () => upstream : upstream);
    this.upstreams = { anthropic: lazy(options.upstream ?? ANTHROPIC_UPSTREAM), google: lazy(options.googleUpstream ?? GOOGLE_UPSTREAM) };
  }

  async register(chatId: string): Promise<ProxyLease> {
    const port = await this.listen();
    const token = randomBytes(24).toString('hex');
    this.tokens.set(token, { chatId, keys: {} });
    const base = `http://127.0.0.1:${port}`;
    return { baseUrl: `${base}/anthropic/${token}`, googleUrl: `${base}/google/${token}`, revoke: () => void this.tokens.delete(token) };
  }

  async close(): Promise<void> {
    this.tokens.clear();
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => void this.forward(req, res));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
      this.server = server;
    });
    return this.listening;
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/';
    const provider = (Object.keys(ROUTES) as Provider[]).find((p) => url.startsWith(`/${p}/`)) ?? 'anthropic';
    const route = ROUTES[provider];
    const prefix = `/${provider}/`;
    const rest = url.startsWith(prefix) ? url.slice(prefix.length) : '';
    const slash = rest.indexOf('/');
    const token = slash < 0 ? rest : rest.slice(0, slash);
    const lease = token ? this.tokens.get(token) : undefined;
    if (!lease) return refuse(res, provider, 401, 'unknown or revoked hos proxy token');
    const target = new URL(slash < 0 ? '/' : rest.slice(slash), 'http://proxy.invalid');
    if (!route.allows(req.method, target.pathname)) return refuse(res, provider, 403, route.refused);
    target.searchParams.delete('key');
    if (!lease.keys[provider]) {
      let key: string | null;
      try {
        key = await this.keys.get(provider);
      } catch {
        return refuse(res, provider, 502, `hos could not read the ${route.name} key`);
      }
      if (!key) return refuse(res, provider, 401, `no ${route.name} key is set in hos (Settings > Provider keys)`);
      if (this.tokens.get(token) !== lease) return refuse(res, provider, 401, 'unknown or revoked hos proxy token');
      lease.keys[provider] = key;
    }
    const key = lease.keys[provider]!;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (DROPPED.has(name) || value === undefined) continue;
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    headers.set(route.header, key);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    let answer: Response;
    try {
      const base = (await this.upstreams[provider]()).replace(/\/$/, '');
      answer = await fetch(`${base}${target.pathname}${target.search}`, {
        method: req.method ?? 'GET',
        headers,
        signal: controller.signal,
        ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {}),
      } as RequestInit);
    } catch {
      return refuse(res, provider, 502, `hos could not reach the ${route.name} API`);
    }
    const back: Record<string, string> = {};
    answer.headers.forEach((value, name) => {
      if (!DROPPED_BACK.has(name)) back[name] = value;
    });
    res.writeHead(answer.status, back);
    res.flushHeaders();
    if (!answer.body) return void res.end();
    try {
      for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
    } catch {}
    res.end();
  }
}

function refuse(res: ServerResponse, provider: Provider, status: number, message: string): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { 'content-type': 'application/json' });
  if (provider === 'google') {
    res.end(JSON.stringify({ error: { code: status, message, status: status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'PERMISSION_DENIED' : 'UNAVAILABLE' } }));
    return;
  }
  res.end(JSON.stringify({ type: 'error', error: { type: status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : 'api_error', message } }));
}
