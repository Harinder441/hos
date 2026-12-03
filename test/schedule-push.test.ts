import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { cleanupAll, collect, startTestDaemon, tempGitRepo } from './harness.js';

afterEach(cleanupAll);

const PHONE = { endpoint: 'https://push.test.invalid/phone', keys: { p256dh: 'p256dh-phone', auth: 'auth-phone' } };

test('a scheduled run that finishes pushes the first line of its last reply, and its header asks for that line instead of a push notification', async () => {
  const brainDir = await tempGitRepo('main');
  await mkdir(join(brainDir, 'hos'), { recursive: true });
  await writeFile(join(brainDir, 'hos', 'schedules.yaml'), '- id: morning\n  host: here\n  cron: "0 9 * * *"\n  prompt: brief me\n');
  let prompt = '';
  const script = (input: string) => {
    prompt = input;
    return [{ delta: '\n3 snags fixed, 1 needs you\nDetails follow.' }];
  };
  const hos = await startTestDaemon({ brainDir, scheduleHost: 'here', script });
  await hos.client.subscribePush(PHONE, 'phone');
  const stream = collect(hos.client);

  const { chatId } = await hos.client.runSchedule('morning');
  await stream.until((es) => es.some((e) => e.type === 'inbox.added' && e.item.chatId === chatId && e.item.kind === 'completion'));

  expect(prompt).toContain('Put the one-line summary first in your final reply (hos pushes it).');
  expect(prompt).not.toContain('push notification');
  await expect.poll(() => hos.notifier.sent.map((s) => s.notification.body)).toEqual(['3 snags fixed, 1 needs you']);
  expect(hos.notifier.sent[0]!.notification.url).toBe(`/#/chat/${encodeURIComponent(chatId)}`);
});
