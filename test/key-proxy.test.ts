import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { startFakeAnthropic, type FakeAnthropic } from '../src/fakes/fake-anthropic.js';
import { FakeProviderKeys } from '../src/fakes/fake-provider-keys.js';
import { KeyProxy } from '../src/harnesses/key-proxy.js';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const sentinel = () => 'sk-ant-' + 'hos-sentinel-' + randomBytes(10).toString('hex');

async function setup(script: Parameters<typeof startFakeAnthropic>[0], key: string | undefined) {
  const fake: FakeAnthropic = await startFakeAnthropic(script);
  const proxy = new KeyProxy({ keys: new FakeProviderKeys(key ? { anthropic: key } : {}), upstream: fake.baseUrl });
  closers.push(() => fake.stop(), () => proxy.close());
  return { fake, proxy };
}

const ask = (baseUrl: string, body: Record<string, unknown> = { model: 'claude-haiku-5-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }) =>
  fetch(`${baseUrl}/v1/messages?beta=true`, {
    method: 'POST',
    headers: { 'x-api-key': 'hos-proxy-dummy', authorization: 'Bearer hos-proxy-dummy', 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });

test('the proxy swaps the dummy key for the stored key, so the upstream sees only the real key while the client only ever held a dummy and the token', async () => {
  const key = sentinel();
  const { fake, proxy } = await setup([{ text: 'hello' }], key);
  const lease = await proxy.register('chat-1');
  expect(lease.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/anthropic\/[0-9a-f]{48}$/);
  expect(lease.baseUrl).not.toContain(key);

  const answer = await ask(lease.baseUrl);
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('hello');
  expect(fake.seenKeys).toEqual([key]);
  expect(fake.requests[0]).toMatchObject({ method: 'POST', path: '/v1/messages', body: { model: 'claude-haiku-5-5' } });
});

test('a streamed answer arrives whole and in order', async () => {
  const text = Array.from({ length: 40 }, (_, i) => `part${i};`).join('');
  const { proxy } = await setup([{ thinking: 'think', text }], sentinel());
  const lease = await proxy.register('chat-1');
  const body = await (await ask(lease.baseUrl)).text();
  const deltas = [...body.matchAll(/"text_delta","text":"([^"]*)"/g)].map((m) => m[1]).join('');
  expect(deltas).toBe(text);
  expect(body.indexOf('message_start')).toBeLessThan(body.indexOf('content_block_start'));
  expect(body.trim().endsWith('data: {"type":"message_stop"}')).toBe(true);
});

test('an unknown or revoked token gets 401 and never reaches upstream, and so does a chat with no key set', async () => {
  const { fake, proxy } = await setup([{ text: 'x' }], sentinel());
  const lease = await proxy.register('chat-1');
  const unknown = lease.baseUrl.replace(/[0-9a-f]{48}$/, 'f'.repeat(48));
  expect((await ask(unknown)).status).toBe(401);
  lease.revoke();
  const revoked = await ask(lease.baseUrl);
  expect(revoked.status).toBe(401);
  expect(await revoked.json()).toMatchObject({ error: { type: 'authentication_error' } });
  expect(fake.requests).toEqual([]);

  const empty = await setup([{ text: 'x' }], undefined);
  const noKey = await ask((await empty.proxy.register('chat-2')).baseUrl);
  expect(noKey.status).toBe(401);
  expect(empty.fake.requests).toEqual([]);
});

test('the proxy writes nothing to the console, so the key and bodies never reach a log', async () => {
  const key = sentinel();
  const { proxy } = await setup([{ text: 'ok' }, { error: { status: 500, message: 'boom' } }], key);
  const logged: unknown[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of ['log', 'error', 'warn', 'info'] as const) console[name] = (...args: unknown[]) => void logged.push(args);
  try {
    const lease = await proxy.register('chat-1');
    await (await ask(lease.baseUrl)).text();
    expect((await ask(lease.baseUrl)).status).toBe(500);
    lease.revoke();
    await ask(lease.baseUrl);
  } finally {
    Object.assign(console, saved);
  }
  expect(logged).toEqual([]);
});

test('only POST /v1/messages and /v1/messages/count_tokens are forwarded; any other method, path or dot-segment trick gets 403 and never reaches upstream', async () => {
  const { fake, proxy } = await setup(() => ({ text: 'ok' }), sentinel());
  const lease = await proxy.register('chat-1');
  const call = (method: string, path: string) => fetch(`${lease.baseUrl}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) });
  const refused: Array<[string, string]> = [
    ['GET', '/v1/models'],
    ['GET', '/v1/messages'],
    ['POST', '/v1/files'],
    ['GET', '/v1/files/file_1/content'],
    ['POST', '/v1/messages/batches'],
    ['POST', '/v1/messages/../files'],
    ['POST', '/v1/messages/%2e%2e/files'],
    ['POST', '/v1/messages/%2E%2E/organizations'],
    ['DELETE', '/v1/messages'],
    ['POST', '/'],
  ];
  for (const [method, path] of refused) {
    const answer = await call(method, path);
    expect([method, path, answer.status]).toEqual([method, path, 403]);
  }
  expect(fake.requests).toEqual([]);

  expect((await call('POST', '/v1/messages/count_tokens')).status).not.toBe(403);
  expect((await call('POST', '/v1/messages?beta=true')).status).toBe(200);
  expect(fake.requests.map((r) => [r.method, r.path])).toEqual([
    ['POST', '/v1/messages/count_tokens'],
    ['POST', '/v1/messages'],
  ]);
});

async function fakeGoogle() {
  const seen: Array<{ method: string; url: string; key: string | undefined; auth: string | undefined }> = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', key: req.headers['x-goog-api-key'] as string | undefined, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"candidates":[{"content":{"parts":[{"text":"gemini ok"}]}}]}\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('the Google route swaps the dummy key for the stored Google key, drops a ?key= param, and forwards only generateContent calls', async () => {
  const google = 'AIza' + 'hos-sentinel-' + randomBytes(10).toString('hex');
  const upstream = await fakeGoogle();
  const keys = new FakeProviderKeys({ anthropic: sentinel(), google });
  const proxy = new KeyProxy({ keys, upstream: 'http://127.0.0.1:9', googleUpstream: upstream.url });
  closers.push(() => proxy.close());
  const lease = await proxy.register('chat-g');
  expect(lease.googleUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/google\/[0-9a-f]{48}$/);
  expect(lease.googleUrl.split('/').at(-1)).toBe(lease.baseUrl.split('/').at(-1));
  const call = (method: string, path: string) =>
    fetch(`${lease.googleUrl}${path}`, { method, headers: { 'x-goog-api-key': 'hos-proxy-dummy', 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) });

  const answer = await call('POST', '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&key=leaked');
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('gemini ok');
  expect(upstream.seen).toEqual([{ method: 'POST', url: '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', key: google, auth: undefined }]);

  for (const [method, path] of [
    ['GET', '/v1beta/models'],
    ['POST', '/v1beta/files'],
    ['POST', '/v1beta/models/gemini-4-neon:batchGenerateContent'],
    ['POST', '/v1beta/models/../files:generateContent'],
    ['POST', '/v1beta/tunedModels/x:generateContent'],
  ] as const) {
    const refused = await call(method, path);
    expect([method, path, refused.status]).toEqual([method, path, 403]);
  }
  expect(upstream.seen).toHaveLength(1);
  expect((await call('POST', '/v1beta/models/gemini-4-neon:countTokens')).status).toBe(200);
  expect(keys.calls.filter((c) => c.startsWith('get'))).toEqual(['get google']);

  lease.revoke();
  expect((await call('POST', '/v1beta/models/gemini-4-neon:generateContent')).status).toBe(401);
});

test('a chat with no Google key gets 401 on the Google route and nothing reaches Google', async () => {
  const upstream = await fakeGoogle();
  const proxy = new KeyProxy({ keys: new FakeProviderKeys({ anthropic: sentinel() }), googleUpstream: upstream.url });
  closers.push(() => proxy.close());
  const lease = await proxy.register('chat-g');
  const answer = await fetch(`${lease.googleUrl}/v1beta/models/gemini-4-neon:generateContent`, { method: 'POST', body: '{}' });
  expect(answer.status).toBe(401);
  expect(await answer.json()).toMatchObject({ error: { code: 401, status: 'UNAUTHENTICATED', message: expect.stringContaining('no Google key') } });
  expect(upstream.seen).toEqual([]);
});

test('the key is read from the store once per lease and dropped on revoke, so a new lease reads it again', async () => {
  const key = sentinel();
  const fake = await startFakeAnthropic(() => ({ text: 'ok' }));
  const keys = new FakeProviderKeys({ anthropic: key });
  const proxy = new KeyProxy({ keys, upstream: fake.baseUrl });
  closers.push(() => fake.stop(), () => proxy.close());
  const gets = () => keys.calls.filter((c) => c === 'get anthropic').length;

  const first = await proxy.register('chat-1');
  for (let i = 0; i < 3; i++) await (await ask(first.baseUrl)).text();
  expect(gets()).toBe(1);
  first.revoke();
  expect((await ask(first.baseUrl)).status).toBe(401);
  expect(gets()).toBe(1);

  const second = await proxy.register('chat-1');
  await (await ask(second.baseUrl)).text();
  expect(gets()).toBe(2);
  expect(fake.seenKeys).toEqual([key, key, key, key]);
});
