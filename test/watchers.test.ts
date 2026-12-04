import { afterEach, expect, test } from 'vitest';
import type { AgentScript } from '../src/fakes/scripted-agent-runtime.js';
import { cleanupAll, collect, startTestDaemon, tempGitRepo } from './harness.js';

afterEach(cleanupAll);

const script: AgentScript = (input) => {
  if (input === 'watch the pipeline') {
    return [
      { shell: { taskId: 't1', description: 'Wait for the pipeline', finishMs: 1_000, status: 'completed' } },
      { delta: 'Watching. ' },
      { afterMs: 5_000, delta: 'Step done.' },
    ];
  }
  if (input === 'watch forever') return [{ shell: { taskId: 't2', description: 'Tail the deploy log' } }, { delta: 'Watching.' }];
  return [{ delta: 'Noted.' }];
};

async function chat() {
  const brainDir = await tempGitRepo();
  const hos = await startTestDaemon({ brainDir, script });
  const topic = await hos.client.createTopic({ title: 'Watchers' });
  const made = await hos.client.addTopicChat(topic.id);
  return { hos, brainDir, chatId: made.id };
}

test('a background shell shows while it runs, is flagged when it ends mid-turn, folds away once the turn ends, and leaves start and end markers', async () => {
  const { hos, chatId } = await chat();
  const stream = collect(hos.client);
  await hos.client.sendMessage(chatId, 'watch the pipeline');
  await stream.until((es) => es.some((e) => e.type === 'message.delta' && e.text === 'Watching. '));

  const started = (await hos.client.snapshot()).state.shells.t1;
  expect(started).toMatchObject({ chatId, description: 'Wait for the pipeline', status: 'running' });
  expect(started?.midTurn).toBeUndefined();

  await hos.clock.advance(1_000);
  await stream.until((es) => es.some((e) => e.type === 'shell.finished'));
  const ended = (await hos.client.snapshot()).state.shells.t1;
  expect(ended).toMatchObject({ status: 'completed', midTurn: true });
  expect(ended!.endedAt! - ended!.startedAt).toBe(1_000);

  await hos.clock.advance(4_000);
  await stream.until((es) => es.some((e) => e.type === 'chat.state' && e.chatId === chatId && e.state === 'idle'));
  expect((await hos.client.snapshot()).state.shells.t1).toBeUndefined();
  const marks = (await hos.client.chatTimeline(chatId)).filter((item) => item.kind === 'watch');
  expect(marks).toMatchObject([
    { kind: 'watch', description: 'Wait for the pipeline', status: 'running' },
    { kind: 'watch', description: 'Wait for the pipeline', status: 'completed', took: 1_000 },
  ]);
});

test('a background shell still running when hos restarts is recorded as killed by the restart, and stays marked until the chat has a turn', async () => {
  const { hos, brainDir, chatId } = await chat();
  const stream = collect(hos.client);
  await hos.client.sendMessage(chatId, 'watch forever');
  await stream.until((es) => es.some((e) => e.type === 'chat.state' && e.chatId === chatId && e.state === 'idle'));
  expect((await hos.client.snapshot()).state.shells.t2).toMatchObject({ status: 'running' });
  await hos.stop();

  const again = await startTestDaemon({ brainDir, script, dataDir: hos.dataDir, passkeyOf: hos.dataDir });
  expect((await again.client.snapshot()).state.shells.t2).toMatchObject({ status: 'killed', reason: 'restart' });
  expect((await again.client.chatTimeline(chatId)).filter((item) => item.kind === 'watch').at(-1)).toMatchObject({ status: 'killed', reason: 'restart' });

  const after = collect(again.client);
  await again.client.sendMessage(chatId, 'status');
  await after.until((es) => es.some((e) => e.type === 'chat.state' && e.chatId === chatId && e.state === 'idle'));
  expect((await again.client.snapshot()).state.shells.t2).toBeUndefined();
});

test('a background shell still running when its chat is stopped ends as killed', async () => {
  const { hos, chatId } = await chat();
  const stream = collect(hos.client);
  await hos.client.sendMessage(chatId, 'watch forever');
  await stream.until((es) => es.some((e) => e.type === 'chat.state' && e.chatId === chatId && e.state === 'idle'));
  await hos.client.stopChat(chatId);
  await stream.until((es) => es.some((e) => e.type === 'shell.finished'));
  expect(stream.events.find((e) => e.type === 'shell.finished')).toMatchObject({ taskId: 't2', status: 'killed' });
  expect((await hos.client.snapshot()).state.shells.t2).toMatchObject({ status: 'killed', midTurn: false });
});
