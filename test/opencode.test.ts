import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { startFakeAnthropic, type FakeAnthropic } from '../src/fakes/fake-anthropic.js';
import { FakeProviderKeys } from '../src/fakes/fake-provider-keys.js';
import { openCodeHarness } from '../src/harnesses/opencode/index.js';
import { contractModelScript, leakCheck, runContractScenario } from './contract.js';
import { cleanupAll, cleanupLater, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

const sentinel = () => 'sk-ant-' + 'hos-sentinel-' + randomBytes(12).toString('hex');

export function serversUnder(dir: string): string[] {
  const out = execFileSync('ps', ['eww', '-ax', '-o', 'pid=,command='], { encoding: 'utf8' });
  return out
    .split('\n')
    .filter((line) => line.includes(join(dir, 'opencode')) && /opencode/.test(line))
    .map((line) => line.trim().split(/\s+/)[0]!);
}

function homeSnapshot(): string {
  const home = process.env.HOME!;
  try {
    return execFileSync('find', [join(home, '.local/share/opencode'), join(home, '.local/state/opencode'), '-exec', 'stat', '-f', '%m %z %N', '{}', ';'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    return String((error as { stdout?: string }).stdout ?? '');
  }
}

function toolResults(fake: FakeAnthropic): Map<string, { text: string; isError: boolean }> {
  const found = new Map<string, { text: string; isError: boolean }>();
  for (const request of fake.requests) {
    for (const message of (request.body.messages ?? []) as Array<{ content?: unknown }>) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content as Array<Record<string, any>>) {
        if (block.type !== 'tool_result') continue;
        const text = Array.isArray(block.content) ? block.content.map((c: { text?: string }) => c.text ?? '').join('') : String(block.content);
        found.set(block.tool_use_id, { text, isError: !!block.is_error });
      }
    }
  }
  return found;
}

function firstToolRequest(fake: FakeAnthropic) {
  return fake.requests.find((r) => Array.isArray(r.body.tools) && r.body.tools.length)!.body;
}

test('OpenCode plays the contract scenario through hos: write denied by the gate, retry approved, daemon restart, recall; the key reaches only the fake upstream', async () => {
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  const dataDir = await tempDir('hos-data-');
  const key = sentinel();
  const keys = new FakeProviderKeys({ anthropic: key });

  const { model } = await runContractScenario(
    (dir, fake) => startTestDaemon({ brainDir, dataDir: dir ?? dataDir, extraHarnesses: [openCodeHarness({ keys, dataDir: dir ?? dataDir, upstream: fake!.baseUrl })] }),
    30_000,
    { agent: 'opencode', model: contractModelScript({ tool: 'write', pathField: 'path' }) },
  );

  expect(new Set(model!.seenKeys)).toEqual(new Set([key]));
  expect(model!.requests.some((r) => JSON.stringify(r.body).includes('hos-sentinel'))).toBe(false);
  expect(leakCheck(dataDir, key)).toEqual([]);
  expect(serversUnder(dataDir)).toEqual([]);
}, 120_000);

const KEY_ITEM = 'hos.' + 'provider-key';

test('an OpenCode chat leaks the key nowhere: not the data dirs, the server env, the chat shell, the snapshot, settings or ~; the keychain rule and the Code Mode deny hold', async () => {
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  const dataDir = await tempDir('hos-data-');
  const key = sentinel();
  const steps = [
    { id: 'toolu_env', name: 'shell', input: { command: 'env' } },
    { id: 'toolu_key', name: 'shell', input: { command: `security find-generic-password -s ${KEY_ITEM} -a anthropic -w` } },
    { id: 'toolu_exec', name: 'execute', input: { code: 'return 1' } },
  ];
  const fake = await startFakeAnthropic((body) => {
    if (!Array.isArray(body.tools) || !body.tools.length) return { text: 'Leak check' };
    const done = JSON.stringify(body.messages).split('"tool_result"').length - 1;
    const step = steps[done];
    return step ? { toolUse: [step] } : { text: 'All checks done.' };
  });
  cleanupLater(() => fake.stop());
  const before = homeSnapshot();
  const hos = await startTestDaemon({ brainDir, dataDir, extraHarnesses: [openCodeHarness({ keys: new FakeProviderKeys({ anthropic: key }), dataDir, upstream: fake.baseUrl })] });
  const approve = hos.client.subscribe((event) => {
    if (event.type === 'approval.requested') void hos.client.decideApproval(event.approvalId, 'approve').catch(() => {});
  });
  cleanupLater(async () => approve.close());
  const project = await hos.client.createProject(await tempGitRepo());
  const topic = await newTopic(hos.client, project.id, 'leak');
  const chat = await hos.client.createChat(topic.id, { agent: 'opencode' });
  const stream = collect(hos.client);
  await hos.client.sendMessage(chat.id, 'Run the leak checks.');
  const events = await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === chat.id && e.text.includes('All checks done.')), 30_000);

  const processes = serversUnder(dataDir).map((pid) => execFileSync('ps', ['eww', '-o', 'command=', '-p', pid], { encoding: 'utf8' }));
  expect(processes.filter((command) => command.includes(' serve '))).toHaveLength(1);
  const serverEnv = processes.join('\n');
  const results = toolResults(fake);
  const envOut = results.get('toolu_env')!.text;
  const snapshot = JSON.stringify(await hos.client.snapshot());
  const settings = JSON.stringify(await hos.client.settings());

  expect(new Set(fake.seenKeys)).toEqual(new Set([key]));
  expect(serverEnv).toContain('OPENCODE_SERVER_PASSWORD');
  expect(envOut).toContain('PATH=');
  expect(leakCheck(dataDir, key, [serverEnv, envOut, snapshot, settings, JSON.stringify(events)])).toEqual([]);
  expect(envOut).not.toContain('OPENCODE_SERVER_PASSWORD');
  expect(envOut).not.toContain('OPENCODE_CONFIG_CONTENT');
  expect(results.get('toolu_key')).toEqual({ text: expect.stringContaining('Denied by hos: hos keeps provider keys out of chats.'), isError: true });
  expect(results.get('toolu_exec')!.isError).toBe(true);
  const request = firstToolRequest(fake);
  const declared = (request.tools as Array<{ name: string }>).map((t) => t.name);
  const system = JSON.stringify(request.system ?? '');
  console.info(`opencode prompt size: system ${system.length} chars, tools ${JSON.stringify(request.tools).length} chars; declared ${declared.join(',')}`);
  expect(declared.filter((name) => /^(execute|generate_image|generate_video|automation_|opencode_worktree_|opencode_session_move)/.test(name))).toEqual(['opencode_worktree_remove']);
  expect(system.length).toBeLessThan(10_000);

  const rows = (await hos.client.doctorChecks()).filter((row) => row.id.startsWith('harness:opencode:'));
  expect(rows.map((r) => [r.label, r.status])).toEqual([
    ['OpenCode key', 'ok'],
    ['OpenCode version', 'ok'],
    ['OpenCode handoff stop', 'ok'],
  ]);

  await hos.stop();
  expect(serversUnder(dataDir)).toEqual([]);
  expect(homeSnapshot()).toBe(before);
}, 90_000);
