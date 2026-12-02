import { afterEach, expect, test } from 'vitest';
import { FakeClock } from '../src/fakes/fake-clock.js';
import { ScriptedAgentRuntime, type AgentScript } from '../src/fakes/scripted-agent-runtime.js';
import { CONTRACT_PROMPTS, contractModelScript, contractPrompts, eventGrammar, leakCheck, runContractScenario } from './contract.js';
import { startFakeAnthropic, type FakeAnthropic } from '../src/fakes/fake-anthropic.js';
import { randomBytes } from 'node:crypto';
import { cleanupAll, startTestDaemon, tempDir } from './harness.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

afterEach(cleanupAll);

const contractScript = (): AgentScript => {
  let file = 'hello.txt';
  return (input) => {
    if (input === CONTRACT_PROMPTS.recall) return [{ delta: 'hello.txt' }];
    file = /create a file at (\S+)/.exec(input)?.[1] ?? file;
    return [
      {
        tool: 'Write',
        input: { file_path: file, content: 'hi' },
        output: 'File created successfully',
        ask: true,
        writes: { path: file, content: 'hi' },
      },
      { delta: input.startsWith('Use the Write tool') ? 'DENIED' : 'Done.' },
    ];
  };
};

test('the scripted runtime plays the contract scenario that the live Claude test plays', async () => {
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  const agentRuntime = new ScriptedAgentRuntime(new FakeClock(), contractScript());

  const { events, chatId } = await runContractScenario((dataDir) => startTestDaemon({ agentRuntime, brainDir, ...(dataDir ? { dataDir } : {}) }), 5000);

  expect(eventGrammar(events, chatId)).toBe('CiurtavkdmxiurtavkdmxiCurdmxi');
});

test('the scenario takes a harness id and a fake-model script: one fake Anthropic server serves both daemon starts and stops after, and leakCheck finds a planted sentinel only where it is', async () => {
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  const agentRuntime = new ScriptedAgentRuntime(new FakeClock(), contractScript());
  const models: Array<FakeAnthropic | undefined> = [];
  const sentinel = 'sk-ant-' + 'hos-sentinel-' + randomBytes(10).toString('hex');

  const { events, chatId, dataDir, model } = await runContractScenario(
    (dir, fake) => (models.push(fake), startTestDaemon({ agentRuntime, brainDir, ...(dir ? { dataDir: dir } : {}) })),
    5000,
    { agent: 'scripted', model: contractModelScript() },
  );

  expect(eventGrammar(events, chatId)).toBe('CiurtavkdmxiurtavkdmxiCurdmxi');
  expect(models).toHaveLength(2);
  expect(models[0]).toBe(model);
  expect(models[1]).toBe(model);
  await expect(fetch(`${model!.baseUrl}/v1/messages`, { method: 'POST' })).rejects.toThrow();
  expect(leakCheck(dataDir, sentinel, ['{"state":"clean"}', 'PATH=/usr/bin'])).toEqual([]);
  await writeFile(join(dataDir, 'planted.log'), `x ${sentinel} y`);
  expect(leakCheck(dataDir, sentinel, ['clean', `KEY=${sentinel}`])).toEqual([join(dataDir, 'planted.log'), 'extra[1]']);
});

test('the contract model script plays write → DENIED → retried write → Done. → hello.txt with native tool names, and answers title calls', async () => {
  const fake = await startFakeAnthropic(contractModelScript({ tool: 'write', pathField: 'path' }));
  const prompts = contractPrompts('/repo/hello.txt');
  const tools = [{ name: 'write', input_schema: { type: 'object' } }];
  const turn = async (messages: unknown[], withTools = true) => {
    const res = await fetch(`${fake.baseUrl}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'm', stream: false, messages, ...(withTools ? { tools } : {}) }) });
    return (await res.json()).content as Array<Record<string, unknown>>;
  };
  try {
    const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
    const result = (id: string, isError: boolean) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x', is_error: isError }] });

    const first = await turn([user(prompts.write)]);
    expect(first).toEqual([{ type: 'tool_use', id: 'toolu_contract_0', name: 'write', input: { path: '/repo/hello.txt', content: 'hi' } }]);
    expect(await turn([user(prompts.write), { role: 'assistant', content: first }, result('toolu_contract_0', true)])).toEqual([{ type: 'text', text: 'DENIED' }]);
    const retry = await turn([user(prompts.write), user(prompts.retry)]);
    expect(retry[0]).toMatchObject({ type: 'tool_use', name: 'write', input: { path: '/repo/hello.txt' } });
    expect(await turn([user(prompts.retry), result(String(retry[0]!.id), false)])).toEqual([{ type: 'text', text: 'Done.' }]);
    expect(await turn([user('hos context first\n' + prompts.recall)])).toEqual([{ type: 'text', text: 'hello.txt' }]);
    expect(await turn([user('name this chat')], false)).toEqual([{ type: 'text', text: 'Contract' }]);
  } finally {
    await fake.stop();
  }
});

test('the contract model script ignores a trailing system entry, as Pi 1.7 sends one after the last user message or tool result', async () => {
  const script = contractModelScript();
  const system = { role: 'system', content: 'patched prompt sections' };
  const tools = [{ name: 'write' }];
  const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
  const prompts = contractPrompts('/repo/hello.txt');
  expect(script({ tools, messages: [user(prompts.write), system] }, 0)).toEqual({ toolUse: [{ id: 'toolu_contract_0', name: 'write', input: { path: '/repo/hello.txt', content: 'hi' } }] });
  expect(script({ tools, messages: [user(prompts.write), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_contract_0', is_error: true }] }, system] }, 1)).toEqual({ text: 'DENIED' });
  expect(script({ tools, messages: [user(prompts.recall), system] }, 2)).toEqual({ text: 'hello.txt' });
});
