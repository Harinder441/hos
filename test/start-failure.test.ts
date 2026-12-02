import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { AgentChatSpec, AgentRuntime, AgentSession, AgentSink } from '../src/adapters/agent-runtime.js';
import { HosError } from '../src/core.js';
import { callBus } from '../src/fakes/bus-client.js';
import { FakeProviderKeys } from '../src/fakes/fake-provider-keys.js';
import { NO_FEATURES, type Harness } from '../src/harnesses/harness.js';
import { openCodeHarness } from '../src/harnesses/opencode/index.js';
import { piHarness } from '../src/harnesses/pi/index.js';
import { serversUnder } from './opencode-helpers.js';
import { cleanupAll, collect, startTestDaemon, tempDir } from './harness.js';

afterEach(cleanupAll);

const KEY_MISSING = 'set the Anthropic key in Settings → Provider keys';

class BrokenRuntime implements AgentRuntime {
  readonly agent = 'broken';
  starts = 0;
  async start(_spec: AgentChatSpec, _sink: AgentSink): Promise<AgentSession> {
    this.starts += 1;
    throw new HosError(409, KEY_MISSING);
  }
  async transcript() {
    return [];
  }
  async terminalCommand(): Promise<string[]> {
    throw new Error('no terminal');
  }
}

function brokenHarness(runtime: BrokenRuntime): Harness {
  return { id: 'broken', label: 'Broken', pool: 'broken', runtime, models: () => ({ default: 'm', effort: 'high', list: [{ id: 'm', label: 'M' }] }), slots: 1, features: NO_FEATURES };
}

async function daemon() {
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  const runtime = new BrokenRuntime();
  const hos = await startTestDaemon({ brainDir, extraHarnesses: [brokenHarness(runtime)] });
  const topic = await hos.client.createTopic({ title: 'Start failure' });
  return { hos, runtime, topic };
}

const chats = async (hos: Awaited<ReturnType<typeof startTestDaemon>>) => Object.values((await hos.client.snapshot()).state.chats);
const stateOf = async (hos: Awaited<ReturnType<typeof startTestDaemon>>, chatId: string) => (await chats(hos)).find((c) => c.id === chatId)?.state;

test('a chat created over HTTP whose harness fails to start ends failed with the start error, not starting', async () => {
  const { hos, runtime, topic } = await daemon();
  const stream = collect(hos.client);
  await expect(hos.client.addTopicChat(topic.id, { agent: 'broken' })).rejects.toMatchObject({ status: 409, message: KEY_MISSING });
  expect(runtime.starts).toBe(1);
  const chat = (await chats(hos)).find((c) => c.agent === 'broken')!;
  expect(chat.state).toBe('failed');
  const events = await stream.until((es) => es.some((e) => e.type === 'chat.error' && e.chatId === chat.id));
  expect(events.find((e) => e.type === 'chat.error' && e.chatId === chat.id)).toMatchObject({ message: expect.stringContaining(KEY_MISSING) });
});

test('a spawned chat whose harness fails to start ends failed with the start error, frees its slot, and wait returns failed', async () => {
  const { hos, runtime, topic } = await daemon();
  const parent = await hos.client.addTopicChat(topic.id);
  const bus = hos.agentRuntime.started.filter((s) => s.chatId === parent.id).at(-1)!.bus;
  const spawned = await callBus(bus, 'spawn', { role: 'scout', intent: 'broken start', prompt: 'look', client_request_id: 'broken-1', agent: 'broken' });
  expect(spawned.output).toContain(KEY_MISSING);
  const child = (await chats(hos)).find((c) => c.agent === 'broken')!;
  expect(await stateOf(hos, child.id)).toBe('failed');
  const waited = await callBus(bus, 'wait', { chat: child.id, timeout_s: 5 });
  expect(waited.output).toContain('is failed');

  const again = await callBus(bus, 'spawn', { role: 'scout', intent: 'broken start again', prompt: 'look', client_request_id: 'broken-2', agent: 'broken' });
  expect(again.output).toContain(KEY_MISSING);
  expect(runtime.starts).toBe(2);
  const states = (await chats(hos)).filter((c) => c.agent === 'broken').map((c) => c.state);
  expect(states).toEqual(['failed', 'failed']);
});

test.each(['pi', 'opencode'])('a %s chat with no Anthropic key set fails at start with where to set it, over HTTP and spawn, and leaves no zombie or server', async (agent) => {
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  const dataDir = await tempDir('hos-data-');
  const keys = new FakeProviderKeys();
  const hos = await startTestDaemon({ brainDir, dataDir, extraHarnesses: [piHarness({ keys, dataDir, baseUrl: 'http://127.0.0.1:9' }), openCodeHarness({ keys, dataDir, upstream: 'http://127.0.0.1:9' })] });
  const topic = await hos.client.createTopic({ title: `${agent} without a key` });
  const stream = collect(hos.client);

  await expect(hos.client.addTopicChat(topic.id, { agent })).rejects.toMatchObject({ status: 409, message: KEY_MISSING });
  const parent = await hos.client.addTopicChat(topic.id);
  const bus = hos.agentRuntime.started.filter((s) => s.chatId === parent.id).at(-1)!.bus;
  const spawned = await callBus(bus, 'spawn', { role: 'scout', intent: `${agent} no key`, prompt: 'look', client_request_id: `${agent}-nokey`, agent });
  expect(spawned).toMatchObject({ isError: true, output: KEY_MISSING });

  const ours = (await chats(hos)).filter((c) => c.agent === agent);
  expect(ours.map((c) => c.state)).toEqual(['failed', 'failed']);
  const events = await stream.until((es) => ours.every((c) => es.some((e) => e.type === 'chat.error' && e.chatId === c.id)));
  for (const chat of ours) expect(events.find((e) => e.type === 'chat.error' && e.chatId === chat.id)).toMatchObject({ message: KEY_MISSING });
  expect(serversUnder(dataDir)).toEqual([]);
  expect(keys.calls.filter((c) => c.startsWith('get') || c === 'status').length).toBeGreaterThan(0);
}, 30_000);
