import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { foldChatTimeline } from '../src/api/state.js';
import type { HosEvent } from '../src/api/types.js';
import { FakeProviderKeys } from '../src/fakes/fake-provider-keys.js';
import { startFakeAnthropic, type FakeAnthropic, type FakeScript } from '../src/fakes/fake-anthropic.js';
import { GOOGLE_KEY_MISSING, UnavailableProviderKeys } from '../src/adapters/provider-keys.js';
import { piDoctor, piHarness, PI_VERSION } from '../src/harnesses/pi/index.js';
import { PI_KEY_MISSING } from '../src/harnesses/pi/runtime.js';
import { contractModelScript, leakCheck, runContractScenario } from './contract.js';
import { cleanupAll, cleanupLater, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);
afterEach(() => vi.unstubAllEnvs());

const TIMEOUT = 20_000;
const sentinel = () => 'sk-ant-' + 'hos-sentinel-' + randomBytes(16).toString('hex');

async function brain(): Promise<string> {
  const dir = await tempDir('hos-brain-');
  await writeFile(join(dir, 'CLAUDE.md'), '# brain\n');
  return dir;
}

async function piDaemon(script: FakeScript, key: string | null = sentinel()) {
  const model = await startFakeAnthropic(script);
  cleanupLater(() => model.stop());
  const dataDir = await tempDir('hos-data-');
  const keys = new FakeProviderKeys(key ? { anthropic: key } : {});
  const hos = await startTestDaemon({ brainDir: await brain(), dataDir, extraHarnesses: [piHarness({ keys, dataDir, baseUrl: model.baseUrl })] });
  hos.client.subscribe((event) => {
    if (event.type === 'approval.requested') void hos.client.decideApproval(event.approvalId, 'approve').catch(() => {});
  });
  const project = await hos.client.createProject(await tempGitRepo());
  const topic = await newTopic(hos.client, project.id, 'pi');
  const chat = await hos.client.createChat(topic.id, { agent: 'pi' });
  return { hos, model, keys, chat, stream: collect(hos.client) };
}

// Pi 1.7 ends every request's messages with a role:'system' entry carrying output_config, so the scripts read the turn before it.
const turns = (body: Record<string, unknown>) => ((body.messages ?? []) as Array<{ role?: string; content?: unknown }>).filter((m) => m.role !== 'system');
const settled = (chatId: string, n: number) => (es: HosEvent[]) => es.filter((e) => e.type === 'chat.state' && e.chatId === chatId && e.state === 'idle').length >= n + 1;
const lastUserText = (model: FakeAnthropic, i: number): string => {
  const content = turns(model.requests[i]?.body ?? {}).at(-1)?.content;
  return typeof content === 'string' ? content : JSON.stringify(content ?? '');
};
const bashThen = (command: string): FakeScript => (body) => {
  const last = JSON.stringify(turns(body).at(-1)?.content ?? '');
  if (!Array.isArray(body.tools) || !body.tools.length) return { text: 'title' };
  return last.includes('tool_result') ? { text: 'Ran it.' } : { toolUse: [{ id: `toolu_${randomBytes(4).toString('hex')}`, name: 'bash', input: { command } }] };
};

test('the contract scenario runs on the Pi harness: a write denied by hos, the retry approved, a daemon restart, then recall from the resumed Pi session', async () => {
  const brainDir = await brain();
  const key = sentinel();
  let dir: string | undefined;
  const { events, chatId, model } = await runContractScenario(
    async (dataDir, fake) => {
      dir = dataDir ?? (await tempDir('hos-data-'));
      const keys = new FakeProviderKeys({ anthropic: key });
      return startTestDaemon({ brainDir, dataDir: dir, extraHarnesses: [piHarness({ keys, dataDir: dir, baseUrl: fake!.baseUrl })] });
    },
    TIMEOUT,
    { agent: 'pi', model: contractModelScript() },
  );

  expect(events.filter((e) => e.type === 'tool.started' && e.chatId === chatId).map((e) => 'name' in e && e.name)).toEqual(['Write', 'Write']);
  expect(new Set(model!.seenKeys)).toEqual(new Set([key]));
  expect(leakCheck(dir!, key)).toEqual([]);
}, 60_000);

test('the provider key reaches the fake provider and nowhere else: not the data dir, the snapshot, settings, the doctor or env in Pi’s bash, and nothing is written under ~/.pi', async () => {
  const home = await tempDir('hos-home-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('HOS_TEST_DAEMON_ONLY', 'daemon-only-canary');
  const key = sentinel();
  const { hos, model, chat, stream } = await piDaemon(bashThen('env'), key);
  const hosts: string[] = [];
  const connect = net.Socket.prototype.connect;
  const lookup = dns.lookup;
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    const first = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { host?: string; path?: string } | number;
    if (typeof first === 'object' && first && !first.path) hosts.push(first.host ?? 'localhost');
    if (typeof first === 'number') hosts.push(typeof args[1] === 'string' ? args[1] : 'localhost');
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  });
  vi.spyOn(dns, 'lookup').mockImplementation(((hostname: string, ...rest: unknown[]) => {
    hosts.push(`dns:${hostname}`);
    return (lookup as (...a: unknown[]) => unknown)(hostname, ...rest);
  }) as typeof dns.lookup);

  await hos.client.sendMessage(chat.id, 'show the env');
  const events = await stream.until(settled(chat.id, 1), TIMEOUT);
  vi.restoreAllMocks();

  const env = events.find((e) => e.type === 'tool.completed' && e.chatId === chat.id);
  expect(env).toMatchObject({ isError: false });
  const output = (env as { output: string }).output;
  expect(output).toContain('PATH=');
  expect(output).not.toContain('daemon-only-canary');
  expect(output).not.toMatch(/^PI_/m);
  expect(new Set(model.seenKeys)).toEqual(new Set([key]));
  const read = async (path: string) => JSON.stringify(await hos.client.request('GET', path));
  const extra = [await read('/api/snapshot'), await read('/api/settings'), await read('/api/doctor/checks'), output, JSON.stringify(events)];
  await hos.stop();
  expect(leakCheck(hos.dataDir, key, extra)).toEqual([]);
  expect(existsSync(join(home, '.pi'))).toBe(false);
  expect(hosts).toContain('127.0.0.1');
  expect(hosts.filter((host) => !['127.0.0.1', 'localhost', '::1', 'dns:localhost'].includes(host))).toEqual([]);
}, 60_000);

test('a key-store read through Pi’s bash is refused by hos’s gate, the model gets the reason as a tool error, and loading Pi left Node’s fetch dispatcher in place', async () => {
  await fetch('data:,');
  const dispatcher = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')];
  const { hos, model, chat, stream } = await piDaemon(bashThen('security find-generic-password -s hos.provider-key -a anthropic -w'));

  await hos.client.sendMessage(chat.id, 'read the key');
  const events = await stream.until(settled(chat.id, 1), TIMEOUT);

  expect((globalThis as unknown as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')]).toBe(dispatcher);

  expect(events.find((e) => e.type === 'tool.completed' && e.chatId === chat.id)).toMatchObject({ isError: true, output: 'Denied by hos: hos keeps provider keys out of chats.' });
  const results = model.requests.map((_, i) => lastUserText(model, i)).filter((text) => text.includes('tool_result'));
  expect(results.at(-1)).toContain('hos keeps provider keys out of chats');
  expect(results.at(-1)).toContain('"is_error":true');
}, 60_000);

test('a Pi chat that ends its turn during a handoff gets hos’s stop-block as one more turn before it settles', async () => {
  const { hos, model, chat, stream } = await piDaemon((body) => (Array.isArray(body.tools) && body.tools.length ? { text: 'ok' } : { text: 'title' }));
  await hos.client.sendMessage(chat.id, 'start');
  await stream.until(settled(chat.id, 1), TIMEOUT);

  await hos.client.handOff(chat.id);
  await stream.until(() => model.requests.some((_, i) => lastUserText(model, i).includes('You cannot stop yet')), TIMEOUT);

  const asked = model.requests.findIndex((_, i) => lastUserText(model, i).includes('asked for a handoff'));
  const blocked = model.requests.findIndex((_, i) => lastUserText(model, i).includes('You cannot stop yet'));
  expect(asked).toBeGreaterThan(-1);
  expect(blocked).toBeGreaterThan(asked);
}, 60_000);

test('without a key a Pi chat is refused when it starts, with where to set the key, and no model call is made', async () => {
  const model = await startFakeAnthropic(() => ({ text: 'never' }));
  cleanupLater(() => model.stop());
  const dataDir = await tempDir('hos-data-');
  const hos = await startTestDaemon({ brainDir: await brain(), dataDir, extraHarnesses: [piHarness({ keys: new FakeProviderKeys(), dataDir, baseUrl: model.baseUrl })] });
  const project = await hos.client.createProject(await tempGitRepo());
  const topic = await newTopic(hos.client, project.id, 'pi');

  await expect(hos.client.createChat(topic.id, { agent: 'pi' })).rejects.toMatchObject({ status: 409, message: expect.stringContaining(PI_KEY_MISSING) });
  expect(model.requests).toEqual([]);
});

test('a Gemini model on Pi needs the Google key: with only the Anthropic key set it is refused at start with where to set the Google key', async () => {
  const model = await startFakeAnthropic(() => ({ text: 'never' }));
  cleanupLater(() => model.stop());
  const dataDir = await tempDir('hos-data-');
  const keys = new FakeProviderKeys({ anthropic: sentinel() });
  const hos = await startTestDaemon({ brainDir: await brain(), dataDir, extraHarnesses: [piHarness({ keys, dataDir, baseUrl: model.baseUrl })] });
  const project = await hos.client.createProject(await tempGitRepo());
  const topic = await newTopic(hos.client, project.id, 'pi');

  await expect(hos.client.createChat(topic.id, { agent: 'pi', model: 'gemini-4-neon' })).rejects.toMatchObject({ status: 409, message: expect.stringContaining(GOOGLE_KEY_MISSING) });
  expect(keys.calls).toContain('get google');
  expect(model.requests).toEqual([]);
});

test('the Pi doctor rows say whether the key is set from the store, never the value, and check the installed Pi version', async () => {
  const key = sentinel();
  const rows = await piDoctor(new FakeProviderKeys({ anthropic: key }), PI_VERSION);
  expect(rows).toEqual([
    { id: 'harness:pi:key', label: 'Pi key', status: 'ok', detail: 'Anthropic key set' },
    { id: 'harness:pi:version', label: 'Pi version', status: 'ok', detail: PI_VERSION },
  ]);
  expect(JSON.stringify(rows)).not.toContain(key);
  expect((await piDoctor(new FakeProviderKeys({ google: key }), PI_VERSION))[0]).toMatchObject({ status: 'ok', detail: 'Google key set' });
  expect((await piDoctor(new FakeProviderKeys(), '1.6.0')).map((row) => [row.status, row.detail])).toEqual([
    ['warn', 'not set'],
    ['warn', `installed 1.6.0, hos is built for ${PI_VERSION}`],
  ]);
  expect((await piDoctor(new UnavailableProviderKeys(), PI_VERSION))[0]).toMatchObject({ status: 'off', detail: expect.stringContaining('not available on this computer') });

  const hos = await startTestDaemon({ extraHarnesses: [piHarness({ keys: new FakeProviderKeys(), dataDir: await tempDir('hos-data-'), baseUrl: 'http://127.0.0.1:9' })] });
  const checks = await hos.client.doctorChecks();
  expect(checks.filter((row) => row.id.startsWith('harness:pi:')).map((row) => [row.label, row.detail])).toEqual([
    ['Pi key', 'not set'],
    ['Pi version', PI_VERSION],
  ]);
});

test('after a Pi turn settles no further request reaches the provider, so idle cache warming is off', async () => {
  const { hos, model, chat, stream } = await piDaemon((body) => (Array.isArray(body.tools) && body.tools.length ? { text: 'ok' } : { text: 'title' }));
  await hos.client.sendMessage(chat.id, 'hello');
  await stream.until(settled(chat.id, 1), TIMEOUT);
  const after = model.requests.length;

  await new Promise((resolve) => setTimeout(resolve, 2_000));

  expect(after).toBeGreaterThan(0);
  expect(model.requests.length).toBe(after);
}, 30_000);

test('a reply after a Pi chat restarts lands as a new message at the end of the thread, not over an earlier one', async () => {
  let replies = 0;
  const { hos, chat, stream } = await piDaemon((body) => (Array.isArray(body.tools) && body.tools.length ? { text: `reply ${++replies}` } : { text: 'title' }));
  await hos.client.sendMessage(chat.id, 'first');
  await stream.until(settled(chat.id, 1), TIMEOUT);
  await hos.client.restartChat(chat.id);
  await hos.client.sendMessage(chat.id, 'second');
  await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === chat.id && e.text === 'reply 2'), TIMEOUT);
  await stream.until((es) => es.filter((e) => e.type === 'chat.state' && e.chatId === chat.id && e.state === 'idle').length >= 4, TIMEOUT);

  const thread = foldChatTimeline(stream.events, chat.id).flatMap((item) => (item.kind === 'message' ? [`${item.role}: ${item.text}`] : []));
  expect(thread).toEqual(['user: first', 'assistant: reply 1', 'user: second', 'assistant: reply 2']);
}, 30_000);

test('a profile’s hide_tools with Claude names hides the matching Pi tools from the model', async () => {
  const model = await startFakeAnthropic(() => ({ text: 'ok' }));
  cleanupLater(() => model.stop());
  const brainDir = await brain();
  await mkdir(join(brainDir, 'profiles', 'lean'), { recursive: true });
  await writeFile(join(brainDir, 'profiles', 'lean', 'PROFILE.md'), '---\ndescription: fewer tools\nhide_tools: [Bash, Glob]\n---\nlean body.\n');
  const dataDir = await tempDir('hos-data-');
  const hos = await startTestDaemon({ brainDir, dataDir, extraHarnesses: [piHarness({ keys: new FakeProviderKeys({ anthropic: sentinel() }), dataDir, baseUrl: model.baseUrl })] });
  const project = await hos.client.createProject(await tempGitRepo());
  const topic = await newTopic(hos.client, project.id, 'pi');
  const chat = await hos.client.addTopicChat(topic.id, { profile: 'lean', agent: 'pi' });
  const stream = collect(hos.client);

  await hos.client.sendMessage(chat.id, 'hello');
  await stream.until(settled(chat.id, 1), TIMEOUT);

  const tools = ((model.requests.find((r) => Array.isArray(r.body.tools) && r.body.tools.length)?.body.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
  expect(tools).toContain('read');
  expect(tools).not.toContain('bash');
  expect(tools).not.toContain('find');
}, 30_000);
