import { afterEach, expect, test } from 'vitest';
import type { HosEvent } from '../src/api/types.js';
import type { AgentScript } from '../src/fakes/scripted-agent-runtime.js';
import { cleanupAll, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

const script: AgentScript = (input) => {
  if (input === 'delegate the scouting') {
    return [{ bus: 'spawn', args: { role: 'scout', intent: 'Scout the tiers', prompt: 'Scout the tiers.', client_request_id: 'notice-1' } }, { delta: 'Spawned a scout.' }];
  }
  if (input.includes('Scout the tiers.')) return [{ bus: 'complete', args: { summary: 'three tiers found' } }, { delta: 'Done.' }];
  if (input === 'fan out') {
    return [{ bus: 'spawn', args: { role: 'scout', intent: 'Fan out the parts', prompt: 'Fan out the parts.', client_request_id: 'notice-2' } }, { delta: 'Spawned a scout.' }];
  }
  if (input.includes('Fan out the parts.')) {
    const tools = [{ afterMs: 5_000, tool: 'Write', input: { file_path: 'P2.md' }, output: 'written' }];
    return [
      { subagent: { description: 'part 2', prompt: 'Write P2.', tools, result: 'P2 written', background: true } },
      { bus: 'complete', args: { summary: 'part five only' } },
      { delta: 'Waiting for the parts.' },
    ];
  }
  if (input === 'all parts in') return [{ bus: 'complete', args: { summary: 'all parts merged' } }, { delta: 'Done.' }];
  if (input === 'subagent completes') {
    return [{ bus: 'complete', args: { summary: 'from a subagent' }, agentId: 'agent-p5' }, { delta: 'Carried on.' }];
  }
  return [{ delta: 'Noted.' }];
};

test('a child that completes wakes its parent with the done notice right away, and the notice timer does not deliver it again', async () => {
  const hos = await startTestDaemon({ script });
  const project = await hos.client.createProject(await tempGitRepo('main', await tempDir('hos-notices-')));
  const topic = await newTopic(hos.client, project.id, 'notices');
  const parent = await hos.client.createChat(topic.id);
  const stream = collect(hos.client);

  await hos.client.sendMessage(parent.id, 'delegate the scouting');
  const child = (es: HosEvent[]) => es.find((e) => e.type === 'chat.created' && e.chat.parentId === parent.id);
  const notices = (es: HosEvent[]) => es.filter((e) => e.type === 'message.user' && e.chatId === parent.id && e.from === 'hos' && e.text.includes('(scout) is done: three tiers found'));
  await stream.until((es) => !!child(es));
  const created = child(stream.events);
  const childId = created?.type === 'chat.created' ? created.chat.id : '';
  await stream.until((es) => es.some((e) => e.type === 'chat.state' && e.chatId === childId && e.state === 'done'));
  await stream.until((es) => notices(es).length > 0, 1_000);

  expect(notices(stream.events)[0]).toMatchObject({ text: expect.stringContaining(`chat ${childId.slice(0, 8)} (scout) is done: three tiers found`) });

  await hos.clock.advance(60_000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(notices(stream.events)).toHaveLength(1);
});

test('a turn that ends while its background subagents still run does not mark the chat done or tell its parent, even with a result recorded', async () => {
  const hos = await startTestDaemon({ script });
  const project = await hos.client.createProject(await tempGitRepo('main', await tempDir('hos-notices-')));
  const topic = await newTopic(hos.client, project.id, 'notices');
  const parent = await hos.client.createChat(topic.id);
  const stream = collect(hos.client);

  await hos.client.sendMessage(parent.id, 'fan out');
  const child = (es: HosEvent[]) => es.find((e) => e.type === 'chat.created' && e.chat.parentId === parent.id);
  await stream.until((es) => !!child(es));
  const created = child(stream.events);
  const childId = created?.type === 'chat.created' ? created.chat.id : '';
  const doneNotices = (es: HosEvent[]) =>
    es.filter((e) => e.type === 'message.user' && e.chatId === parent.id && e.from === 'hos' && e.text.includes(`chat ${childId.slice(0, 8)} (scout) is done`));
  await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === childId && e.text.includes('Waiting for the parts.')));
  await stream.until((es) => es.some((e) => e.type === 'chat.state' && e.chatId === childId && !['queued', 'starting', 'running'].includes(e.state)));
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect((await hos.client.snapshot()).state.chats[childId]!.state).toBe('idle');
  expect(doneNotices(stream.events)).toHaveLength(0);

  await hos.clock.advance(5_000);
  await stream.until((es) => es.some((e) => e.type === 'subagent.finished' && e.chatId === childId));
  await hos.client.sendMessage(childId, 'all parts in');
  await stream.until((es) => es.some((e) => e.type === 'chat.state' && e.chatId === childId && e.state === 'done'));
  await stream.until((es) => doneNotices(es).length > 0, 1_000);
  expect(doneNotices(stream.events)).toHaveLength(1);
  expect(doneNotices(stream.events)[0]).toMatchObject({ text: expect.stringContaining('is done: all parts merged') });
});

test('complete called from inside an Agent-tool subagent is refused and records no result', async () => {
  const hos = await startTestDaemon({ script });
  const project = await hos.client.createProject(await tempGitRepo('main', await tempDir('hos-notices-')));
  const topic = await newTopic(hos.client, project.id, 'notices');
  const chat = await hos.client.createChat(topic.id);
  const stream = collect(hos.client);

  await hos.client.sendMessage(chat.id, 'subagent completes');
  await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === chat.id && e.text.includes('Carried on.')));
  await stream.until((es) => es.some((e) => e.type === 'chat.state' && e.chatId === chat.id && e.state === 'idle'));

  const call = stream.events.find((e) => e.type === 'tool.completed' && e.chatId === chat.id && e.isError);
  expect(call).toMatchObject({ output: expect.stringContaining('Refused: an Agent-tool subagent cannot call complete') });
  expect(stream.events.some((e) => e.type === 'chat.result' && e.chatId === chat.id)).toBe(false);
});
