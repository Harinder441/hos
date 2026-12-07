import { randomBytes } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import type { AgentEvent, AgentSession, AgentSink } from '../src/adapters/agent-runtime.js';
import { startFakeAnthropic, type FakeScript } from '../src/fakes/fake-anthropic.js';
import { GOOGLE_KEY_MISSING } from '../src/adapters/provider-keys.js';
import { FakeProviderKeys } from '../src/fakes/fake-provider-keys.js';
import { KeyProxy } from '../src/harnesses/key-proxy.js';
import { OpenCodeAgentRuntime } from '../src/harnesses/opencode/runtime.js';
import { tempDir } from './harness.js';
import { serversUnder } from './opencode-helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

function recordingSink(beforeStop: () => string | undefined = () => undefined): { sink: AgentSink; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  const sink: AgentSink = {
    event: (event) => void events.push(event),
    refuse: () => undefined,
    beforeTool: async () => undefined,
    needsDecision: () => false,
    permission: async () => 'approve',
    beforeTurn: () => undefined,
    beforeStop,
    beforeCompact: () => undefined,
  };
  return { sink, events };
}

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function setup(script: FakeScript) {
  const fake = await startFakeAnthropic(script);
  const keys = new FakeProviderKeys({ anthropic: 'sk-ant-' + 'hos-sentinel-' + randomBytes(8).toString('hex') });
  const proxy = new KeyProxy({ keys, upstream: fake.baseUrl });
  const dataDir = await tempDir('hos-oc-runtime-');
  const runtime = new OpenCodeAgentRuntime({ keys, dataDir, proxy });
  cleanups.push(() => fake.stop(), () => proxy.close());
  return { fake, runtime, dataDir };
}

const spec = (chatId: string, cwd: string) => ({ chatId, cwd, extraDirs: [], env: { HOS_CHAT: chatId }, compactAt: 0.8 });
const lastUserText = (body: Record<string, unknown>) => JSON.stringify((body.messages as unknown[] | undefined)?.at(-1) ?? '');

test('O5: when a turn ends and hos has a stop-block, OpenCode gets it as a follow-up prompt before the turn completes', async () => {
  const { fake, runtime } = await setup((body) => (!Array.isArray(body.tools) || !body.tools.length ? { text: 'title' } : { text: lastUserText(body).includes('HOS_STOP_BLOCK') ? 'Progress updated.' : 'First answer.' }));
  let blocks = 0;
  const { sink, events } = recordingSink(() => (blocks++ === 0 ? 'HOS_STOP_BLOCK: update PROGRESS.md before you stop.' : undefined));
  const session: AgentSession = await runtime.start(spec('chat-o5', await tempDir('hos-oc-cwd-')), sink);
  cleanups.push(() => session.stop());
  session.send('Hello');
  await until(() => events.some((e) => e.type === 'turn.completed'));

  const replies = events.filter((e) => e.type === 'message.completed').map((e) => (e as { text: string }).text);
  expect(replies).toEqual(['First answer.', 'Progress updated.']);
  expect(fake.requests.filter((r) => Array.isArray(r.body.tools) && r.body.tools.length).map((r) => lastUserText(r.body).includes('HOS_STOP_BLOCK'))).toEqual([false, true]);
  expect(events.filter((e) => e.type === 'turn.started' || e.type === 'turn.completed').map((e) => e.type)).toEqual(['turn.started', 'turn.completed']);
  expect(events.filter((e) => e.type === 'tokens.used')).toHaveLength(2);
  expect(events.find((e) => e.type === 'tokens.used')).toMatchObject({ model: 'claude-sonnet-5-5', input: 120, output: 25, cacheRead: 300, cacheCreation: 40 });
  expect(events.filter((e) => e.type === 'context.usage')).toEqual([{ type: 'context.usage', tokens: 485 }]);
}, 60_000);

test("a crashed OpenCode server becomes an error for that chat only, and the next message ends its turn with an error instead of hanging", async () => {
  const { runtime, dataDir } = await setup(() => ({ text: 'ok' }));
  const { sink, events } = recordingSink();
  const session = await runtime.start(spec('chat-crash', await tempDir('hos-oc-cwd-')), sink);
  cleanups.push(() => session.stop());
  const [pid] = serversUnder(dataDir);
  process.kill(Number(pid), 'SIGKILL');
  await until(() => events.some((e) => e.type === 'error'));
  expect(events.find((e) => e.type === 'error')).toMatchObject({ message: expect.stringContaining('OpenCode server exited') });

  session.send('are you there?');
  await until(() => events.some((e) => e.type === 'turn.completed'));
  expect(events.filter((e) => e.type === 'error')).toHaveLength(2);
}, 60_000);

test('a daemon that died without stopping its chats leaves servers that the next runtime on that data dir kills on start', async () => {
  const { runtime, dataDir } = await setup(() => ({ text: 'ok' }));
  const cwd = await tempDir('hos-oc-cwd-');
  await runtime.start(spec('chat-a', cwd), recordingSink().sink);
  await runtime.start(spec('chat-b', cwd), recordingSink().sink);
  expect(serversUnder(dataDir).length).toBeGreaterThanOrEqual(2);

  const next = new OpenCodeAgentRuntime({ keys: new FakeProviderKeys(), dataDir, proxy: new KeyProxy({ keys: new FakeProviderKeys() }) });
  await until(() => serversUnder(dataDir).length === 0, 5_000);
  next.dispose();
}, 60_000);

test('an unknown model is refused at start, and Take over is off in v1', async () => {
  const { runtime } = await setup(() => ({ text: 'ok' }));
  await expect(runtime.start({ ...spec('chat-m', await tempDir('hos-oc-cwd-')), model: 'claude-bogus-9-9' }, recordingSink().sink)).rejects.toThrow('OpenCode has no model claude-bogus-9-9');
  await expect(runtime.terminalCommand()).rejects.toThrow('Take over is off for OpenCode in v1');
});

test('a Gemini model needs the Google key: with only the Anthropic key set it is refused at start and no OpenCode server is spawned', async () => {
  const { runtime, dataDir } = await setup(() => ({ text: 'ok' }));
  await expect(runtime.start({ ...spec('chat-g', await tempDir('hos-oc-cwd-')), model: 'gemini-4-neon' }, recordingSink().sink)).rejects.toThrow(GOOGLE_KEY_MISSING);
  expect(serversUnder(dataDir)).toEqual([]);
});

test('a subagent child session becomes subagent.started and subagent.finished on the parent tool call, and its own events stay out of the chat', async () => {
  const { runtime } = await setup((body) => {
    if (!Array.isArray(body.tools) || !body.tools.length) return { text: 'title' };
    const text = JSON.stringify(body.messages);
    if (JSON.stringify((body.messages as unknown[])[0]).includes('child task please')) return { text: 'child finished the task' };
    return text.includes('tool_result') ? { text: 'parent done' } : { toolUse: [{ id: 'toolu_sub', name: 'subagent', input: { agent: 'general', description: 'child job', prompt: 'child task please' } }] };
  });
  const { sink, events } = recordingSink();
  const session = await runtime.start(spec('chat-sub', await tempDir('hos-oc-cwd-')), sink);
  cleanups.push(() => session.stop());
  session.send('delegate');
  await until(() => events.some((e) => e.type === 'subagent.finished'), 20_000);

  expect(events.find((e) => e.type === 'tool.started')).toMatchObject({ toolUseId: 'toolu_sub', name: 'Agent', input: { subagent_type: 'general', description: 'child job' } });
  expect(events.find((e) => e.type === 'subagent.started')).toMatchObject({ toolUseId: 'toolu_sub', description: 'child job', agentType: 'general', depth: 1, prompt: 'child task please' });
  expect(events.find((e) => e.type === 'subagent.finished')).toMatchObject({ toolUseId: 'toolu_sub', status: 'completed' });
  expect(events.filter((e) => e.type === 'message.completed').map((e) => (e as { text: string }).text)).not.toContain('child finished the task');
}, 60_000);
