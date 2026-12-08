import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { FakeProviderKeys } from '../src/fakes/fake-provider-keys.js';
import { startFakeAnthropic, type FakeScript } from '../src/fakes/fake-anthropic.js';
import { piHarness } from '../src/harnesses/pi/index.js';
import { cleanupAll, cleanupLater, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

const SAYS = ['A CDN keeps copies close to you.', 'Here is what a hit and a miss cost.', 'Ask me if that is unclear.'];
const CANVASES = [
  { title: 'The idea', blocks: [{ kind: 'callout', text: 'Like a corner shop that stocks the popular items.' }] },
  { title: 'Hit or miss', blocks: [{ kind: 'compare', columns: ['Hit', 'Miss'], rows: [['~20 ms', '~200 ms']] }] },
];

const inlineReply: FakeScript = (body) => {
  const tools = (body.tools ?? []) as Array<{ name: string }>;
  if (!tools.length) return { text: 'title' };
  const create = tools.find((t) => t.name.endsWith('canvas_create'))!.name;
  const done = (JSON.stringify(body.messages).match(/"tool_result"/g) ?? []).length;
  const canvas = CANVASES[done];
  return canvas ? { text: SAYS[done], toolUse: [{ id: `toolu_${randomBytes(4).toString('hex')}`, name: create, input: canvas }] } : { text: SAYS[done] };
};

test('a Pi reply with text, a canvas, text, a canvas, text keeps that order in the chat timeline, each text its own message', async () => {
  const model = await startFakeAnthropic(inlineReply);
  cleanupLater(() => model.stop());
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  const dataDir = await tempDir('hos-data-');
  const keys = new FakeProviderKeys({ anthropic: 'sk-ant-test-' + randomBytes(8).toString('hex') });
  const hos = await startTestDaemon({ brainDir, dataDir, extraHarnesses: [piHarness({ keys, dataDir, baseUrl: model.baseUrl })] });
  hos.client.subscribe((event) => {
    if (event.type === 'approval.requested') void hos.client.decideApproval(event.approvalId, 'approve').catch(() => {});
  });
  const project = await hos.client.createProject(await tempGitRepo());
  const topic = await newTopic(hos.client, project.id, 'pi canvases');
  const chat = await hos.client.createChat(topic.id, { agent: 'pi' });
  await hos.client.sendMessage(chat.id, 'explain a CDN');

  const reply = async () =>
    (await hos.client.chatTimeline(chat.id)).flatMap((item) => {
      if (item.kind === 'message' && item.role === 'assistant' && item.done) return [item.text];
      if (item.kind === 'tool' && item.name.endsWith('canvas_create') && item.output) return [item.output];
      return [];
    });
  await expect.poll(reply, { timeout: 20_000 }).toEqual([SAYS[0], 'C1 v1', SAYS[1], 'C2 v1', SAYS[2]]);
}, 40_000);
