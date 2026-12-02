import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import type { HosEvent } from '../src/api/types.js';
import { cleanupAll, collect, git, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { deadlineMs } from './helpers.js';

afterEach(cleanupAll);

const POLICY = fileURLToPath(new URL('./fixtures/policy.yaml', import.meta.url));

const fakeToken = () => ['gh', 'p_', 'Q'.repeat(36)].join('');
const committedBy = (chatId: string | null, file: string) => (es: HosEvent[]) => es.some((e) => e.type === 'brain.committed' && e.chatId === chatId && e.files.includes(file));

test('a file with secret-like content is left out of the brain commit, the rest commits, and it is surfaced once', async () => {
  const brainDir = await tempGitRepo('main');
  const token = fakeToken();
  const leak = join(brainDir, 'notes/leak.md');
  const fine = join(brainDir, 'notes/fine.md');
  const inHead = (path: string) => git(brainDir, 'ls-tree', '-r', '--name-only', 'HEAD', '--', path);
  const contexts: string[] = [];
  const hos = await startTestDaemon({
    brainDir,
    policyFile: POLICY,
    script: (_input, _history, turn) => {
      contexts.push(turn.context ?? '');
      return contexts.length === 1
        ? [
            { tool: 'Write', input: { file_path: leak, content: `key ${token}\n` }, output: 'ok', writes: { path: leak, content: `key ${token}\n` } },
            { tool: 'Write', input: { file_path: fine, content: 'fine\n' }, output: 'ok', writes: { path: fine, content: 'fine\n' } },
            { delta: 'wrote' },
          ]
        : [{ delta: 'ok' }];
    },
  });
  const stream = collect(hos.client);
  const topic = await hos.client.createTopic({ title: 'Notes' });
  const chat = await hos.client.addTopicChat(topic.id);

  await hos.client.sendMessage(chat.id, 'write both');
  const log = join(hos.dataDir, 'brain-commits.log');
  await expect.poll(() => existsSync(log) && readFileSync(log, 'utf8'), { timeout: deadlineMs(5_000) }).toMatch(/notes\/leak\.md/);
  await expect.poll(() => inHead('notes/fine.md'), { timeout: deadlineMs(5_000) }).toBe('notes/fine.md');
  expect(inHead('notes/leak.md')).toBe('');
  expect(existsSync(leak)).toBe(true);
  await stream.until(committedBy(chat.id, 'notes/fine.md'));
  expect(readFileSync(log, 'utf8')).toMatch(/left out notes\/leak\.md: .*github-token/);

  await writeFile(join(brainDir, 'other.md'), 'x\n');
  await hos.client.sendMessage(chat.id, 'again');
  await stream.until(committedBy(null, 'other.md'));
  await hos.client.sendMessage(chat.id, 'once more');
  await stream.until((es) => es.filter((e) => e.type === 'message.completed' && e.chatId === chat.id).length === 3);

  const alerts = (await hos.client.listInbox()).filter((item) => `${item.title} ${item.detail}`.includes('notes/leak.md'));
  expect(alerts).toHaveLength(1);
  expect(alerts[0]!.detail).toContain('github-token');
  expect(contexts.slice(1).join('\n')).toMatch(/hos brain commit: .*notes\/leak\.md/);
  expect(readFileSync(log, 'utf8') + JSON.stringify(alerts) + contexts.join('\n')).not.toContain(token);

  const row = (await hos.client.doctorChecks()).find((item) => item.id === 'brain_commits');
  expect(row).toMatchObject({ status: 'warn' });
  expect(row!.detail).toContain('notes/leak.md');

  await writeFile(leak, 'redacted\n');
  await hos.client.sendMessage(chat.id, 'redacted');
  await stream.until(committedBy(null, 'notes/leak.md'));
  expect((await hos.client.doctorChecks()).some((item) => item.id === 'brain_commits')).toBe(false);
});

test('a brain commit waits out another git process holding the index lock instead of leaving the files staged', async () => {
  const brainDir = await tempGitRepo('main');
  const lock = join(brainDir, '.git', 'index.lock');
  const hos = await startTestDaemon({
    brainDir,
    policyFile: POLICY,
    script: () => [{ tool: 'Bash', input: { command: 'note' }, output: '', run: 'mkdir -p notes && printf "hi\\n" > notes/a.md' }, { delta: 'noted' }],
  });
  const stream = collect(hos.client);
  const chat = await hos.client.addTopicChat((await hos.client.createTopic({ title: 'Notes' })).id);

  await writeFile(lock, '');
  await hos.client.sendMessage(chat.id, 'note');
  const asked = (await stream.until((es) => es.some((e) => e.type === 'approval.requested'))).find((e) => e.type === 'approval.requested') as { approvalId: string };
  await hos.client.decideApproval(asked.approvalId, 'approve');
  await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === chat.id));
  await new Promise((resolve) => setTimeout(resolve, 300));
  await rm(lock);

  await stream.until(committedBy(null, 'notes/a.md'));
  expect(git(brainDir, 'status', '--porcelain', '--untracked-files=all')).toBe('');
});

test('brain files a chat made through Bash, deletions included, commit when its turn ends while another chat is still running', async () => {
  const brainDir = await tempGitRepo('main');
  const folder = 'work/personal/2026-11-27-site';
  await mkdir(join(brainDir, folder), { recursive: true });
  await writeFile(join(brainDir, folder, 'old-shot.jpg'), 'old\n');
  git(brainDir, 'add', '-A');
  git(brainDir, 'commit', '-q', '-m', 'seed');
  const release = join(await tempDir('hos-release-'), 'go');
  const hos = await startTestDaemon({
    brainDir,
    policyFile: POLICY,
    script: (input) =>
      input === 'hold'
        ? [{ tool: 'Bash', input: { command: 'wait' }, output: '', run: `while [ ! -f ${release} ]; do sleep 0.05; done` }, { delta: 'held' }]
        : [
            {
              tool: 'Bash',
              input: { command: 'build' },
              output: '',
              run: `mkdir -p ${folder}/assets && printf 'RIFF\\0\\1' > ${folder}/assets/a.webp && rm ${folder}/old-shot.jpg`,
            },
            { delta: 'built' },
          ],
  });
  const stream = collect(hos.client);
  const topic = await hos.client.createTopic({ title: 'Site' });
  const lead = await hos.client.addTopicChat(topic.id);
  const builder = await hos.client.addTopicChat(topic.id);

  const approve = async (chatId: string) => {
    const asked = (await stream.until((es) => es.some((e) => e.type === 'approval.requested' && e.chatId === chatId))).find(
      (e) => e.type === 'approval.requested' && e.chatId === chatId,
    ) as { approvalId: string };
    await hos.client.decideApproval(asked.approvalId, 'approve');
  };

  await hos.client.sendMessage(lead.id, 'hold');
  await approve(lead.id);
  await hos.client.sendMessage(builder.id, 'build');
  await approve(builder.id);
  await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === builder.id));
  expect(stream.events.filter((e) => e.type === 'chat.state' && e.chatId === lead.id).at(-1)).toMatchObject({ state: 'running' });

  try {
    await expect.poll(() => git(brainDir, 'status', '--porcelain', '--untracked-files=all'), { timeout: deadlineMs(5_000) }).toBe('');
    expect(git(brainDir, 'ls-tree', '-r', '--name-only', 'HEAD', '--', folder)).toBe(`${folder}/assets/a.webp`);
  } finally {
    await writeFile(release, '');
    await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === lead.id));
  }
});
