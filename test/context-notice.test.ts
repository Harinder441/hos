import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { HosEvent } from '../src/api/types.js';
import { callBus } from '../src/fakes/bus-client.js';
import type { AgentScript } from '../src/fakes/scripted-agent-runtime.js';
import { cleanupAll, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

const script: AgentScript = (input) => {
  const tokens = /^context (\d+)$/.exec(input)?.[1];
  return [...(tokens ? [{ tokens: Number(tokens) }] : []), { delta: 'ok' }];
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

test('a chat that nears the context limit tells the topic lead once, not again on the next turn or after a restart, and never for the lead itself or a chat below the line', async () => {
  const brainDir = await tempGitRepo();
  await mkdir(join(brainDir, 'profiles', 'lead'), { recursive: true });
  await writeFile(join(brainDir, 'profiles', 'lead', 'PROFILE.md'), '---\ndescription: leads\n---\nLead.\n');
  const policyFile = join(await tempDir('hos-policy-'), 'policy.yaml');
  await writeFile(policyFile, 'context:\n  handoff: 300000\n');
  const first = await startTestDaemon({ brainDir, policyFile, script });
  const project = await first.client.createProject(await tempGitRepo('main', await tempDir('hos-ctx-notice-')));
  const topic = await newTopic(first.client, project.id, 'context notice');
  const lead = await first.client.addTopicChat(topic.id, { profile: 'lead' });
  const worker = await first.client.createChat(topic.id);
  const small = await first.client.createChat(topic.id);
  const notices = (es: HosEvent[]) => es.filter((e) => e.type === 'message.user' && e.chatId === lead.id && e.from === 'hos' && e.text.includes('context limit'));
  const turn = async (stream: ReturnType<typeof collect>, chatId: string, text: string) => {
    const before = stream.events.filter((e) => e.type === 'message.completed' && e.chatId === chatId).length;
    await first.client.sendMessage(chatId, text).catch(() => {});
    await stream.until((es) => es.filter((e) => e.type === 'message.completed' && e.chatId === chatId).length > before);
  };

  const stream = collect(first.client);
  await turn(stream, lead.id, 'hello');
  await turn(stream, small.id, 'context 200000');
  await turn(stream, worker.id, 'context 290000');
  await stream.until((es) => notices(es).length > 0, 2_000);
  expect(notices(stream.events)[0]).toMatchObject({ text: expect.stringContaining(`chat ${worker.id.slice(0, 8)}`) });
  expect(notices(stream.events)[0]).toMatchObject({ text: expect.stringContaining('290k of the 300k context limit') });

  await turn(stream, worker.id, 'context 299000');
  await turn(stream, lead.id, 'context 296000');
  await settle();
  expect(notices(stream.events)).toHaveLength(1);
  const seen = Math.max(...stream.events.map((e) => e.seq));
  await first.stop();

  const second = await startTestDaemon({ brainDir, policyFile, script, dataDir: first.dataDir, passkeyOf: first.dataDir });
  const after = collect(second.client, seen);
  await second.client.sendMessage(worker.id, 'context 310000');
  await after.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === worker.id));
  await second.client.sendMessage(lead.id, 'hello again');
  await after.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === lead.id));
  await settle();
  expect(notices(after.events)).toHaveLength(0);
});

test("a spawned chat near the context limit tells only its live parent, once, even when that parent is a lead; the other leads hear nothing, and a topic with no lead hears nothing", async () => {
  const brainDir = await tempGitRepo();
  await mkdir(join(brainDir, 'profiles', 'lead'), { recursive: true });
  await writeFile(join(brainDir, 'profiles', 'lead', 'PROFILE.md'), '---\ndescription: leads\n---\nLead.\n');
  const policyFile = join(await tempDir('hos-policy-'), 'policy.yaml');
  await writeFile(policyFile, 'context:\n  handoff: 300000\n');
  const spawnScript: AgentScript = (input) => {
    const tokens = /ctx=(\d+)/.exec(input)?.[1];
    return [...(tokens ? [{ tokens: Number(tokens) }] : []), { delta: 'ok' }];
  };
  const hos = await startTestDaemon({ brainDir, policyFile, script: spawnScript });
  const project = await hos.client.createProject(await tempGitRepo('main', await tempDir('hos-ctx-parent-')));
  const topic = await newTopic(hos.client, project.id, 'context parent');
  const quiet = await newTopic(hos.client, project.id, 'no lead');
  const stream = collect(hos.client);
  const done = (chatId: string) => stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === chatId));
  const notices = (es: HosEvent[], to: string) => es.filter((e) => e.type === 'message.user' && e.chatId === to && e.from === 'hos' && e.text.includes('context limit'));
  const allNotices = (es: HosEvent[]) => es.filter((e) => e.type === 'message.user' && e.from === 'hos' && e.text.includes('context limit'));
  let requests = 0;
  const spawn = async (parentId: string, prompt: string, extra: Record<string, unknown> = {}) => {
    requests += 1;
    const bus = hos.agentRuntime.started.filter((s) => s.chatId === parentId).at(-1)!.bus;
    const { output } = await callBus(bus, 'spawn', { role: 'worker', intent: `child ${requests}`, prompt, client_request_id: `c-${requests}`, ...extra });
    const id = /chat ([0-9a-f-]{36})/.exec(output)?.[1];
    expect(id, output).toBeDefined();
    await done(id!);
    return id!;
  };

  const top = await hos.client.addTopicChat(topic.id, { profile: 'lead' });
  await hos.client.sendMessage(top.id, 'hello');
  await done(top.id);
  const sub = await spawn(top.id, 'lead this part', { profile: 'lead' });
  const helper = await hos.client.createChat(topic.id);
  await hos.client.sendMessage(helper.id, 'hello');
  await done(helper.id);

  const underLead = await spawn(sub, 'ctx=290000');
  await stream.until((es) => notices(es, sub).length > 0, 2_000);
  const underHelper = await spawn(helper.id, 'ctx=291000');
  await stream.until((es) => notices(es, helper.id).length > 0, 2_000);

  const loner = await hos.client.createChat(quiet.id);
  await hos.client.sendMessage(loner.id, 'hello');
  await done(loner.id);
  const lonely = await spawn(loner.id, 'ctx=292000');
  await settle();

  expect(notices(stream.events, sub)).toHaveLength(1);
  expect(notices(stream.events, sub)[0]).toMatchObject({ text: expect.stringContaining(`chat ${underLead.slice(0, 8)}`) });
  expect(notices(stream.events, helper.id)).toHaveLength(1);
  expect(notices(stream.events, helper.id)[0]).toMatchObject({ text: expect.stringContaining(`chat ${underHelper.slice(0, 8)}`) });
  expect(notices(stream.events, top.id)).toHaveLength(0);
  expect(allNotices(stream.events).filter((e) => e.type === 'message.user' && e.text.includes(lonely.slice(0, 8)))).toHaveLength(0);
  expect(allNotices(stream.events)).toHaveLength(2);
});
