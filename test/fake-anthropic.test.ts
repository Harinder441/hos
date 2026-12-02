import { randomBytes } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import { startFakeAnthropic, type FakeAnthropic } from '../src/fakes/fake-anthropic.js';

const open: FakeAnthropic[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((fake) => fake.stop()));
});

const sentinel = () => 'sk-ant-' + 'hos-sentinel-' + randomBytes(10).toString('hex');

async function fake(...args: Parameters<typeof startFakeAnthropic>) {
  const started = await startFakeAnthropic(...args);
  open.push(started);
  return started;
}

function post(base: string, key: string, body: Record<string, unknown>) {
  return fetch(`${base}/v1/messages?beta=true`, { method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body) });
}

function sse(text: string): Array<{ event: string; data: Record<string, any> }> {
  return text
    .trim()
    .split('\n\n')
    .map((frame) => {
      const [event, data] = frame.split('\n');
      return { event: event!.slice('event: '.length), data: JSON.parse(data!.slice('data: '.length)) };
    });
}

test('it streams thinking, text and tool_use turns as Anthropic Messages SSE with cache usage, and records keys and bodies', async () => {
  const key = sentinel();
  const server = await fake([{ thinking: 'Considering.', text: 'Hello from the fake.' }, { toolUse: [{ id: 'toolu_1', name: 'write', input: { path: 'a.txt', content: 'hi' } }], usage: { cacheRead: 7, cacheWrite: 3 } }]);

  const first = sse(await (await post(server.baseUrl, key, { model: 'claude-haiku-5-5', stream: true, messages: [{ role: 'user', content: 'hi' }] })).text());
  expect(first.map((f) => f.event)).toEqual([
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);
  expect(first[0]!.data.message).toMatchObject({ model: 'claude-haiku-5-5', usage: { input_tokens: 120, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 } });
  expect(first[2]!.data.delta).toEqual({ type: 'thinking_delta', thinking: 'Considering.' });
  expect(first.filter((f) => f.data.delta?.type === 'text_delta').map((f) => f.data.delta.text).join('')).toBe('Hello from the fake.');
  expect(first.at(-2)!.data).toMatchObject({ delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } });

  const second = sse(await (await post(server.baseUrl, key, { model: 'claude-haiku-5-5', stream: true, messages: [] })).text());
  expect(second[1]!.data.content_block).toEqual({ type: 'tool_use', id: 'toolu_1', name: 'write', input: {} });
  expect(JSON.parse(second[2]!.data.delta.partial_json)).toEqual({ path: 'a.txt', content: 'hi' });
  expect(second.at(-2)!.data).toMatchObject({ delta: { stop_reason: 'tool_use' }, usage: { cache_read_input_tokens: 7, cache_creation_input_tokens: 3 } });

  expect(server.seenKeys).toEqual([key, key]);
  expect(server.requests.map((r) => [r.method, r.path, r.body.model])).toEqual([
    ['POST', '/v1/messages', 'claude-haiku-5-5'],
    ['POST', '/v1/messages', 'claude-haiku-5-5'],
  ]);
});

test('a script function sees each body, an error turn answers with its status, a non-stream request gets one JSON message, and other paths 404', async () => {
  const server = await fake((body, index) => (index === 0 ? { error: { status: 429, type: 'rate_limit_error', message: 'slow down' } } : { text: `echo ${String((body.messages as Array<{ content: string }>)[0]!.content)}` }));

  const limited = await post(server.baseUrl, 'k', { messages: [{ role: 'user', content: 'a' }] });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } });

  const plain = await post(server.baseUrl, 'k', { model: 'm', stream: false, messages: [{ role: 'user', content: 'b' }] });
  expect(await plain.json()).toMatchObject({ type: 'message', model: 'm', content: [{ type: 'text', text: 'echo b' }], stop_reason: 'end_turn', usage: { cache_read_input_tokens: 300 } });

  expect((await fetch(`${server.baseUrl}/v1/models`)).status).toBe(404);
  expect(server.seenKeys).toEqual(['k', 'k', '']);
});
