import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { cleanupAll, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';

const originalPath = process.env.PATH;

afterEach(async () => {
  process.env.PATH = originalPath;
  await cleanupAll();
});

async function slowGitStatus(delaySeconds: number): Promise<void> {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const dir = await tempDir('hos-slow-git-');
  const shim = join(dir, 'git');
  writeFileSync(shim, `#!/bin/sh\ncase " $* " in *" status --porcelain=v2 "*) sleep ${delaySeconds} ;; esac\nexec "${realGit}" "$@"\n`);
  chmodSync(shim, 0o755);
  process.env.PATH = `${dir}${delimiter}${originalPath}`;
}

async function world() {
  const hos = await startTestDaemon({ script: () => [{ delta: 'ok' }] });
  const repo = await tempGitRepo('main', await tempDir('hos-repos-'), 'shop');
  const project = await hos.client.createProject(repo);
  const root = await hos.client.createWorkspace({ projectId: project.id, kind: 'root' });
  const topic = await hos.client.createTopic({ title: 'Cart totals', workspaceId: root.id });
  return { hos, topic, stream: collect(hos.client) };
}

test('turns ending together queue one worktree refresh, so adding a project does not wait behind a refresh per turn', async () => {
  const { hos, topic, stream } = await world();
  const chats = await Promise.all(Array.from({ length: 16 }, () => hos.client.createChat(topic.id)));
  const other = await tempGitRepo('main', await tempDir('hos-repos-'), 'other');
  await slowGitStatus(0.3);

  await Promise.all(chats.map((chat) => hos.client.sendMessage(chat.id, 'hello')));
  await stream.until((es) => chats.every((chat) => es.some((e) => e.type === 'message.completed' && e.chatId === chat.id)), 15_000);
  const started = performance.now();
  await hos.client.createProject(other);

  expect(performance.now() - started).toBeLessThan(2_500);
});

test('a new chat starts without waiting for a worktree refresh that is still running', async () => {
  const { hos, topic, stream } = await world();
  const first = await hos.client.createChat(topic.id);
  await slowGitStatus(1.5);

  await hos.client.sendMessage(first.id, 'hello');
  await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === first.id), 15_000);
  const started = performance.now();
  await hos.client.createChat(topic.id);

  expect(performance.now() - started).toBeLessThan(1_200);
});
