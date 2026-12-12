import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { callBus } from '../src/fakes/bus-client.js';
import { cleanupAll, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

type TestHos = Awaited<ReturnType<typeof startTestDaemon>>;

const bus = (hos: TestHos, chatId: string, tool: string, args: Record<string, unknown>) =>
  callBus(hos.agentRuntime.started.filter((spec) => spec.chatId === chatId).at(-1)?.bus, tool, args);

async function world() {
  const brainDir = await tempGitRepo('main');
  const hos = await startTestDaemon({ brainDir, script: () => [{ delta: 'ok' }] });
  const repo = await tempGitRepo('main', await tempDir('hos-parent-'));
  const project = await hos.client.createProject(repo);
  const topic = await newTopic(hos.client, project.id, 'orders');
  const chat = await hos.client.createChat(topic.id);
  const work = join(brainDir, topic.workDir!);
  await mkdir(join(work, 'review'), { recursive: true });
  await writeFile(join(work, 'PROGRESS.md'), '# Progress\n');
  await writeFile(join(work, 'review', 'REPORT.md'), '# Report\n\nA1 the cap.\n');
  await utimes(join(work, 'PROGRESS.md'), new Date(1_000_000), new Date(1_000_000));
  const scratch = join(brainDir, '.context', 'topics', topic.statusTopic, 'scratch');
  await mkdir(scratch, { recursive: true });
  await writeFile(join(scratch, 'notes.txt'), 'scratch notes\n');
  const outside = await tempDir('hos-outside-');
  await writeFile(join(outside, 'secret.md'), 'not for this topic\n');
  await symlink(join(outside, 'secret.md'), join(work, 'link.md'));
  await symlink(outside, join(work, 'linkdir'));
  await writeFile(join(brainDir, 'CLAUDE.md'), '# rules\n');
  return { hos, brainDir, repo, topic, chat, work, scratch, outside };
}

test('file_open opens a file in the topic for the owner, and the event names the resolved path', async () => {
  const { hos, chat, topic, work, scratch, repo } = await world();
  const stream = collect(hos.client);
  const relative = await bus(hos, chat.id, 'file_open', { path: 'review/REPORT.md' });
  expect(relative.isError).toBe(false);
  expect(relative.output).toContain(join(work, 'review', 'REPORT.md'));
  await stream.until((es) => es.some((e) => e.type === 'file.open'));
  expect(stream.events.find((e) => e.type === 'file.open')).toMatchObject({ topicId: topic.id, chatId: chat.id, path: join(work, 'review', 'REPORT.md') });

  expect((await bus(hos, chat.id, 'file_open', { path: `${topic.workDir}/PROGRESS.md` })).isError).toBe(false);
  expect((await bus(hos, chat.id, 'file_open', { path: join(scratch, 'notes.txt') })).isError).toBe(false);
  await writeFile(join(repo, 'src.ts'), 'export const x = 1;\n');
  expect((await bus(hos, chat.id, 'file_open', { path: join(repo, 'src.ts') })).isError).toBe(false);
});

test('file_open refuses paths outside the topic: traversal, absolute paths elsewhere, symlinks that point out, folders and missing files', async () => {
  const { hos, chat, brainDir, outside, work } = await world();
  const stream = collect(hos.client);
  for (const path of [
    '../../../CLAUDE.md',
    `review/../../../../CLAUDE.md`,
    join(work, '..', '..', '..', 'CLAUDE.md'),
    join(brainDir, 'CLAUDE.md'),
    join(outside, 'secret.md'),
    'link.md',
    'linkdir/secret.md',
    'review',
    'nope.md',
    '/etc/hostname',
  ]) {
    const reply = await bus(hos, chat.id, 'file_open', { path });
    expect(reply.isError, path).toBe(true);
    expect(reply.output, path).toContain("is not a file in this topic's work folder, scratch folder or workspaces");
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(stream.events.some((e) => e.type === 'file.open')).toBe(false);
});

test("a chat cannot open another topic's work folder or workspace files", async () => {
  const { hos, chat, brainDir } = await world();
  const otherRepo = await tempGitRepo('main', await tempDir('hos-other-'));
  const otherProject = await hos.client.createProject(otherRepo);
  const other = await newTopic(hos.client, otherProject.id, 'billing');
  const otherWork = join(brainDir, other.workDir!);
  await mkdir(otherWork, { recursive: true });
  await writeFile(join(otherWork, 'PLAN.md'), '# other topic\n');
  await writeFile(join(otherRepo, 'billing.ts'), 'export const b = 1;\n');
  const stream = collect(hos.client);
  for (const path of [join(otherWork, 'PLAN.md'), `${other.workDir}/PLAN.md`, join(otherRepo, 'billing.ts')]) {
    const reply = await bus(hos, chat.id, 'file_open', { path });
    expect(reply.isError, path).toBe(true);
    expect(reply.output, path).toContain('is not a file in this topic');
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(stream.events.some((e) => e.type === 'file.open')).toBe(false);
});

test('the Files list shows the work folder newest first, and a read returns the text only for files inside the topic', async () => {
  const { hos, topic, work, outside, repo } = await world();
  const list = await hos.client.topicFiles(topic.id);
  expect(list.workDir).toBe(topic.workDir);
  expect(list.root).toBe(work);
  expect(list.files.map((f) => f.path)).toEqual(['review/REPORT.md', 'PROGRESS.md']);
  expect(list.files.find((f) => f.path === 'review/REPORT.md')).toMatchObject({ kind: 'markdown' });

  const report = await hos.client.topicFile(topic.id, join(work, 'review', 'REPORT.md'));
  expect(report).toMatchObject({ name: 'REPORT.md', kind: 'markdown', text: '# Report\n\nA1 the cap.\n', note: null });
  await writeFile(join(repo, 'page.html'), '<p>hi</p>');
  expect(await hos.client.topicFile(topic.id, join(repo, 'page.html'))).toMatchObject({ kind: 'html', text: null });
  await writeFile(join(work, 'blob.bin'), Buffer.from([1, 0, 2]));
  expect(await hos.client.topicFile(topic.id, join(work, 'blob.bin'))).toMatchObject({ text: null, note: 'not a text file' });

  for (const path of [join(work, 'link.md'), join(outside, 'secret.md'), join(work, '..', '..', '..', 'CLAUDE.md'), 'review/REPORT.md']) {
    await expect(hos.client.topicFile(topic.id, path), path).rejects.toThrow(/not a file in this topic/);
  }
});
