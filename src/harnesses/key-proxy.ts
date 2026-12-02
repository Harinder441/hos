import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ProviderKeys } from '../adapters/provider-keys.js';

export const ANTHROPIC_UPSTREAM = 'https://api.anthropic.com';
const PREFIX = '/anthropic/';
const DROPPED = new Set(['host', 'connection', 'content-length', 'x-api-key', 'authorization', 'transfer-encoding', 'keep-alive', 'proxy-authorization']);
const DROPPED_BACK = new Set(['connection', 'content-length', 'transfer-encoding', 'content-encoding', 'keep-alive']);
export const PROXY_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['POST', '/v1/messages'],
  ['POST', '/v1/messages/count_tokens'],
];

export interface ProxyLease {
  baseUrl: string;
  revoke(): void;
}

export interface KeyProxyOptions {
  keys: ProviderKeys;
  upstream?: string | (() => Promise<string>);
}

export class KeyProxy {
  private readonly tokens = new Map<string, { chatId: string; key?: string }>();
  private server: Server | undefined;
  private listening: Promise<number> | undefined;
  private readonly keys: ProviderKeys;
  private readonly upstream: () => Promise<string>;

  constructor(options: KeyProxyOptions) {
    this.keys = options.keys;
    const upstream = options.upstream ?? ANTHROPIC_UPSTREAM;
    this.upstream = typeof upstream === 'string' ? async () => upstream : upstream;
  }

  async register(chatId: string): Promise<ProxyLease> {
    const port = await this.listen();
    const token = randomBytes(24).toString('hex');
    this.tokens.set(token, { chatId });
    return { baseUrl: `http://127.0.0.1:${port}${PREFIX}${token}`, revoke: () => void this.tokens.delete(token) };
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
    const rest = url.startsWith(PREFIX) ? url.slice(PREFIX.length) : '';
    const slash = rest.indexOf('/');
    const token = slash < 0 ? rest : rest.slice(0, slash);
    const lease = token ? this.tokens.get(token) : undefined;
    if (!lease) return refuse(res, 401, 'unknown or revoked hos proxy token');
    const target = new URL(slash < 0 ? '/' : rest.slice(slash), 'http://proxy.invalid');
    if (!PROXY_ROUTES.some(([method, path]) => method === req.method && path === target.pathname)) return refuse(res, 403, 'hos forwards only the Anthropic Messages API');
    if (!lease.key) {
      let key: string | null;
      try {
        key = await this.keys.get('anthropic');
      } catch {
        return refuse(res, 502, 'hos could not read the Anthropic key');
      }
      if (!key) return refuse(res, 401, 'no Anthropic key is set in hos (Settings > Provider keys)');
      if (this.tokens.get(token) !== lease) return refuse(res, 401, 'unknown or revoked hos proxy token');
      lease.key = key;
    }
    const key = lease.key;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (DROPPED.has(name) || value === undefined) continue;
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    headers.set('x-api-key', key);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    let answer: Response;
    try {
      const base = (await this.upstream()).replace(/\/$/, '');
      answer = await fetch(`${base}${target.pathname}${target.search}`, {
        method: req.method ?? 'GET',
        headers,
        signal: controller.signal,
        ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {}),
      } as RequestInit);
    } catch {
      return refuse(res, 502, 'hos could not reach the Anthropic API');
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

function refuse(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : 'api_error', message } }));
}
