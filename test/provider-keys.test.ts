import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { addCommand, providerKeysFor, readsProviderKeys, securityQuote, UnavailableProviderKeys, KeychainProviderKeys } from '../src/adapters/provider-keys.js';
import { HosClient } from '../src/api/client.js';
import { FakeProviderKeys } from '../src/fakes/fake-provider-keys.js';
import { pair } from './computers-net.js';
import { cleanupAll, cleanupLater, collect, startTestDaemon, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

const sentinel = () => 'sk-ant-' + 'hos-sentinel-' + randomBytes(16).toString('hex');

async function put(hos: Awaited<ReturnType<typeof startTestDaemon>>, provider: string, body: unknown) {
  const response = await fetch(`${hos.daemon.url}/api/provider-keys/${provider}`, {
    method: 'PUT',
    headers: { ...hos.transportIdentity.headers(), authorization: `Bearer ${hos.client.sessionToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => join(dir, name))
    .filter((path) => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
}

test('the Anthropic key goes from not set to set and back after a clear, and the Settings section follows it without ever showing the value', async () => {
  const keys = new FakeProviderKeys();
  const hos = await startTestDaemon({ providerKeys: keys });
  const value = sentinel();
  const row = async () => (await hos.client.settings()).sections.find((s) => s.id === 'keys')!.settings.find((s) => s.key === 'Anthropic API key')!.value;

  expect(await hos.client.providerKeys()).toEqual({ anthropic: 'not set', google: 'not set' });
  expect(await row()).toBe('not set');

  const saved = await put(hos, 'anthropic', { value });
  expect(saved).toEqual({ status: 201, text: JSON.stringify({ anthropic: 'set', google: 'not set' }) });
  expect(await keys.get('anthropic')).toBe(value);
  expect(await hos.client.providerKeys()).toEqual({ anthropic: 'set', google: 'not set' });
  expect(await row()).toBe('set');

  expect(await hos.client.clearProviderKey('anthropic')).toEqual({ anthropic: 'not set', google: 'not set' });
  expect(await row()).toBe('not set');
  expect(keys.calls.filter((c) => c !== 'status')).toEqual(['set anthropic', 'get anthropic', 'clear anthropic']);
  expect(keys.calls.join(' ')).not.toContain(value);
});

test('the key routes need a passkey session: without one each gets 401 and the store is never touched', async () => {
  const keys = new FakeProviderKeys();
  const hos = await startTestDaemon({ providerKeys: keys });
  const visitor = new HosClient(hos.daemon.url, { headers: hos.transportIdentity.headers() });

  await expect(visitor.providerKeys()).rejects.toMatchObject({ status: 401 });
  await expect(visitor.setProviderKey('anthropic', sentinel())).rejects.toMatchObject({ status: 401 });
  await expect(visitor.clearProviderKey('anthropic')).rejects.toMatchObject({ status: 401 });
  expect(keys.calls).toEqual([]);
});

test('a paired computer’s token is refused on every key route', async () => {
  const keys = new FakeProviderKeys();
  const mac = await startTestDaemon({ providerKeys: keys, computerName: 'Mac' });
  const server = await startTestDaemon({ computerName: 'Server' });
  const { serve, token } = await pair(mac, server);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const call = (method: string, path: string, body?: unknown) => fetch(`${serve.url}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }).then((r) => r.status);

  expect(await call('GET', '/api/provider-keys')).toBe(403);
  expect(await call('PUT', '/api/provider-keys/anthropic', { value: sentinel() })).toBe(403);
  expect(await call('DELETE', '/api/provider-keys/anthropic')).toBe(403);
  expect(keys.calls).toEqual([]);
}, 30_000);

test('a value that isn’t an Anthropic key shape gets 400 without the value in the answer, and an unknown provider gets 404', async () => {
  const keys = new FakeProviderKeys();
  const hos = await startTestDaemon({ providerKeys: keys });
  const odd = 'not-a-key-' + randomBytes(12).toString('hex');
  const short = 'sk-ant-' + 'abc';

  for (const value of [odd, short, 42]) {
    const answer = await put(hos, 'anthropic', { value });
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.text)).toEqual({ error: "that doesn't look like an Anthropic API key" });
  }
  expect((await put(hos, 'bedrock', { value: sentinel() })).status).toBe(404);
  expect(keys.calls).toEqual([]);
});

test('the Google key has its own row and shape check: a short value or an Anthropic key is refused, a Gemini key is saved next to the Anthropic one', async () => {
  const keys = new FakeProviderKeys();
  const hos = await startTestDaemon({ providerKeys: keys });
  const google = 'AIza' + randomBytes(18).toString('hex');
  const row = async () => (await hos.client.settings()).sections.find((s) => s.id === 'keys')!.settings.find((s) => s.key === 'Google API key')!;

  for (const value of ['AIza' + 'short', sentinel()]) {
    const answer = await put(hos, 'google', { value });
    expect([answer.status, JSON.parse(answer.text)]).toEqual([400, { error: "that doesn't look like a Google API key" }]);
  }
  expect(await row()).toMatchObject({ value: 'not set', description: 'for Gemini models on the Pi and OpenCode harnesses' });
  expect(await put(hos, 'google', { value: google })).toEqual({ status: 201, text: JSON.stringify({ anthropic: 'not set', google: 'set' }) });
  expect(await keys.get('google')).toBe(google);
  expect((await row()).value).toBe('set');
  expect(JSON.stringify(await hos.client.settings())).not.toContain(google);
});

test('a store failure answers 500 with a fixed message and logs nothing from the request', async () => {
  const value = sentinel();
  const keys = new FakeProviderKeys();
  keys.set = async () => {
    throw new Error(`boom ${value}`);
  };
  const hos = await startTestDaemon({ providerKeys: keys });
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    const answer = await put(hos, 'anthropic', { value });
    expect(answer).toEqual({ status: 500, text: JSON.stringify({ error: 'the provider key store failed' }) });
  } finally {
    console.error = original;
  }
  expect(JSON.stringify(logged.map(String))).not.toContain(value);
});

test('a saved key never reaches the UI snapshot, doctor checks, the settings page JSON or any file in the data dir', async () => {
  const hos = await startTestDaemon({ providerKeys: new FakeProviderKeys() });
  const value = sentinel();
  expect((await put(hos, 'anthropic', { value })).status).toBe(201);

  const read = (path: string) => fetch(`${hos.daemon.url}${path}`, { headers: { ...hos.transportIdentity.headers(), authorization: `Bearer ${hos.client.sessionToken}` } });
  for (const path of ['/api/snapshot', '/api/doctor/checks', '/api/provider-keys']) {
    const answer = await read(path);
    expect(answer.status).toBe(200);
    expect(await answer.text()).not.toContain(value);
  }
  expect(JSON.stringify(await hos.client.settings())).not.toContain(value);
  await hos.stop();
  const hits = filesUnder(hos.dataDir).filter((file) => readFileSync(file).includes(value));
  expect(hits).toEqual([]);
});

test('on a computer without a key store the section says not available, saving is refused with 409, and status is all not set', async () => {
  const hos = await startTestDaemon({ providerKeys: new UnavailableProviderKeys() });

  expect(await hos.client.providerKeys()).toEqual({ anthropic: 'not set', google: 'not set' });
  const row = (await hos.client.settings()).sections.find((s) => s.id === 'keys')!.settings[0]!;
  expect(row).toMatchObject({ key: 'Anthropic API key', value: 'not available on this computer' });
  expect(await put(hos, 'anthropic', { value: sentinel() })).toEqual({ status: 409, text: JSON.stringify({ error: 'provider keys are stored on the Mac only for now' }) });
});

test('security -i gets one line that quotes the value so spaces, quotes and backslashes survive, and the store picks Keychain only on macOS', () => {
  expect(securityQuote(`a b "q" 'x' \\z`)).toBe(`"a b \\"q\\" 'x' \\\\z"`);
  expect(addCommand('hos.provider-key', 'anthropic', 'k e"y')).toBe('add-generic-password -U -s "hos.provider-key" -a "anthropic" -w "k e\\"y"\n');
  expect(() => addCommand('hos.provider-key', 'anthropic', 'two\nlines')).toThrow('printable ASCII on one line');
  expect(providerKeysFor('darwin')).toBeInstanceOf(KeychainProviderKeys);
  expect(providerKeysFor('linux')).toBeInstanceOf(UnavailableProviderKeys);
});

const REFUSED = [
  'security find-generic-password -s hos.provider-key -a anthropic -w',
  'cat <<<"$(/usr/bin/security find-generic-password -a anthropic -s hos.provider-key -w)"',
  'security dump-keychain -d',
  '/usr/bin/security dump-keychain -a -d login.keychain-db',
  'security find-generic-password -a anthropic -w',
];
const ALLOWED = ['security find-generic-password -s some-other-service -a me -w', 'security find-generic-password -s my-brain -a "$name" -w 2>/dev/null', 'security dump-keychain', 'bash scripts/secret.sh GITHUB_TOKEN'];

test('a chat’s Bash call that names the provider key item, looks one up with no service or dumps keychain secrets is refused by hos on every harness; other keychain reads still run', async () => {
  const hos = await startTestDaemon({ script: (input) => [{ tool: 'Bash', input: { command: input }, output: `ran ${input}` }, { delta: 'Done.' }] });
  const approve = hos.client.subscribe((event) => {
    if (event.type === 'approval.requested') void hos.client.decideApproval(event.approvalId, 'approve').catch(() => {});
  });
  cleanupLater(async () => approve.close());
  const project = await hos.client.createProject(await tempGitRepo());
  const workspace = await newTopic(hos.client, project.id, 'keys');
  const chat = await hos.client.createChat(workspace.id, { role: 'worker' });
  const stream = collect(hos.client);
  const results = [];
  for (const command of [...REFUSED, ...ALLOWED]) {
    await hos.client.sendMessage(chat.id, command);
    const events = await stream.until((es) => es.filter((e) => e.type === 'tool.completed' && e.chatId === chat.id).length === results.length + 1);
    results.push(events.filter((e) => e.type === 'tool.completed' && e.chatId === chat.id).at(-1));
    await stream.until((es) => es.filter((e) => e.type === 'message.completed' && e.chatId === chat.id).length >= results.length);
  }

  for (const result of results.slice(0, REFUSED.length)) expect(result).toMatchObject({ isError: true, output: 'Denied by hos: hos keeps provider keys out of chats.' });
  for (const [i, result] of results.slice(REFUSED.length).entries()) expect(result).toMatchObject({ isError: false, output: `ran ${ALLOWED[i]}` });
}, 30_000);

test('the provider key rule matches the item name anywhere, a find-generic-password with no service, and security dump-keychain only with -d', () => {
  for (const command of REFUSED) expect(readsProviderKeys(command)).toBe(true);
  for (const command of ALLOWED) expect(readsProviderKeys(command)).toBe(false);
  expect(readsProviderKeys('security dump-keychain -ad')).toBe(true);
  expect(readsProviderKeys('git log --oneline -d && echo dump-keychain')).toBe(false);
  expect(readsProviderKeys('security find-generic-password -gs svc -a me')).toBe(false);
  expect(readsProviderKeys('security find-generic-password -ssvc -w; security find-generic-password -a anthropic -w')).toBe(true);
});
