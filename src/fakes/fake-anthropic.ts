import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface FakeTurn {
  text?: string;
  thinking?: string;
  toolUse?: FakeToolUse[];
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  error?: { status: number; type?: string; message?: string };
}

export interface FakeRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

export type FakeScript = (body: Record<string, unknown>, index: number) => FakeTurn;

export interface FakeAnthropic {
  baseUrl: string;
  seenKeys: string[];
  requests: FakeRequest[];
  stop(): Promise<void>;
}

type Block = { start: Record<string, unknown>; deltas: Array<Record<string, unknown>> };

function usageOf(turn: FakeTurn, output: number) {
  return {
    input_tokens: turn.usage?.input ?? 120,
    output_tokens: output,
    cache_creation_input_tokens: turn.usage?.cacheWrite ?? 40,
    cache_read_input_tokens: turn.usage?.cacheRead ?? 300,
  };
}

function blocksOf(turn: FakeTurn): Block[] {
  const blocks: Block[] = [];
  if (turn.thinking) blocks.push({ start: { type: 'thinking', thinking: '' }, deltas: [{ type: 'thinking_delta', thinking: turn.thinking }, { type: 'signature_delta', signature: 'sig-fake' }] });
  if (turn.text) blocks.push({ start: { type: 'text', text: '' }, deltas: (turn.text.match(/.{1,12}/gs) ?? ['']).map((text) => ({ type: 'text_delta', text })) });
  for (const tool of turn.toolUse ?? []) blocks.push({ start: { type: 'tool_use', id: tool.id, name: tool.name, input: {} }, deltas: [{ type: 'input_json_delta', partial_json: JSON.stringify(tool.input) }] });
  return blocks;
}

function stopReason(turn: FakeTurn): string {
  return turn.toolUse?.length ? 'tool_use' : 'end_turn';
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function stream(res: ServerResponse, turn: FakeTurn, model: string, n: number): void {
  const event = (name: string, data: Record<string, unknown>) => res.write(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  event('message_start', { message: { id: `msg_fake_${n}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: usageOf(turn, 1) } });
  blocksOf(turn).forEach((block, index) => {
    event('content_block_start', { index, content_block: block.start });
    for (const delta of block.deltas) event('content_block_delta', { index, delta });
    event('content_block_stop', { index });
  });
  event('message_delta', { delta: { stop_reason: stopReason(turn), stop_sequence: null }, usage: usageOf(turn, turn.usage?.output ?? 25) });
  event('message_stop', {});
  res.end();
}

function message(turn: FakeTurn, model: string, n: number) {
  const content = [
    ...(turn.thinking ? [{ type: 'thinking', thinking: turn.thinking, signature: 'sig-fake' }] : []),
    ...(turn.text ? [{ type: 'text', text: turn.text }] : []),
    ...(turn.toolUse ?? []).map((tool) => ({ type: 'tool_use', ...tool })),
  ];
  return { id: `msg_fake_${n}`, type: 'message', role: 'assistant', model, content, stop_reason: stopReason(turn), stop_sequence: null, usage: usageOf(turn, turn.usage?.output ?? 25) };
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += String(chunk)));
    req.on('end', () => {
      try {
        resolve(JSON.parse(text || '{}') as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
  });
}

export async function startFakeAnthropic(script: FakeTurn[] | FakeScript): Promise<FakeAnthropic> {
  const seenKeys: string[] = [];
  const requests: FakeRequest[] = [];
  let index = 0;
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const path = new URL(req.url ?? '/', 'http://fake').pathname;
    const key = req.headers['x-api-key'];
    seenKeys.push(typeof key === 'string' ? key : '');
    requests.push({ method: req.method ?? 'GET', path, body });
    if (req.method !== 'POST' || !path.endsWith('/messages')) return sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: path } });
    const n = index++;
    const turn = typeof script === 'function' ? script(body, n) : (script[n] ?? { text: 'done' });
    if (turn.error) return sendJson(res, turn.error.status, { type: 'error', error: { type: turn.error.type ?? 'api_error', message: turn.error.message ?? 'fake failure' } });
    const model = typeof body.model === 'string' ? body.model : 'fake';
    if (body.stream === false) return sendJson(res, 200, message(turn, model, n));
    stream(res, turn, model, n);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seenKeys,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
