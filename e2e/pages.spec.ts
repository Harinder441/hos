import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signIn } from './access.js';
import { api, newTopic, tempGitRepo } from './fixtures.js';
import { expect, test } from './test.js';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>body{background:#0e1416;color:#e6efef;font:16px system-ui}</style></head><body>
<h1>Retry budget</h1><p id="claim">The key store sits beside the queue.</p><p id="mode"></p><p id="visits"></p><p id="picked"></p>
<script>
document.getElementById('mode').textContent = 'mode ' + hos.mode;
hos.storage.set('visits', 1).then(() => hos.storage.get('visits')).then((v) => { document.getElementById('visits').textContent = 'visits ' + v; });
hos.ask('D1', { q: 'Which store?', options: ['redis', 'postgres'], recommend: 0 }).then((a) => { document.getElementById('picked').textContent = 'picked ' + a.value; });
</script></body></html>`;

test('a page opened from a chat runs in the hos shell: storage, a right-click comment, a question answered in the shell, and two Sends to one chat', async ({ page }) => {
  const dir = join(process.env.HOS_E2E_BRAIN!, 'work/notes-e2e');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'page.html');
  writeFileSync(file, PAGE);
  const { topicId } = await newTopic({ title: 'Page view', repo: tempGitRepo() });
  const hos = await api();
  const chatId = (await hos.addTopicChat(topicId, {})).id;
  const { view } = await hos.openFile(file, { topic: topicId, chat: chatId });
  await signIn(page);
  await page.goto(view!);

  const frame = page.frameLocator('iframe.pv-frame');
  await expect(frame.locator('#mode')).toHaveText('mode hos');
  await expect(frame.locator('#visits')).toHaveText('visits 1');

  await frame.locator('#claim').evaluate((p) => {
    const range = document.createRange();
    range.selectNodeContents(p);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await frame.locator('#claim').click({ button: 'right' });
  const box = page.getByRole('dialog', { name: 'Comment on the selection' });
  await expect(box).toContainText('The key store sits beside the queue.');
  await box.getByRole('textbox', { name: 'Your comment' }).fill('why beside the queue?');
  await box.getByRole('button', { name: 'Save comment' }).click();
  await expect(box).toBeHidden();
  await expect(page.getByRole('button', { name: 'Notes · 1' })).toBeVisible();
  await expect.poll(() => frame.locator('body').evaluate(() => CSS.highlights.get('hos-note')?.size ?? 0)).toBe(1);

  await frame.locator('h1').click();
  await frame.locator('h1').evaluate((h) => {
    const range = document.createRange();
    range.selectNodeContents(h);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await page.keyboard.press('c');
  await expect(box).toContainText('Retry budget');
  await expect(box.getByRole('textbox', { name: 'Your comment' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(box).toBeHidden();

  await page.getByRole('button', { name: 'Notes · 1' }).click();
  const drawer = page.getByRole('complementary', { name: 'Notes on this page' });
  await expect(drawer).toContainText('why beside the queue?');
  await expect(drawer.getByText('text changed')).toHaveCount(0);
  await drawer.getByRole('button', { name: /postgres/ }).click();
  await expect(frame.locator('#picked')).toHaveText('picked postgres');

  await expect(drawer.locator('.pv-preview')).toContainText('- N1 on "The key store sits beside the queue.": why beside the queue?');
  await drawer.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(drawer.getByRole('status')).toContainText('Sent to a new chat');
  const first = (await hos.page((await hos.pageView(view!.split('/').at(-1)!)).page.id)).follow!.id;
  expect(first).not.toBe(chatId);

  await drawer.getByRole('textbox', { name: 'Feedback on the whole page' }).fill('clear page');
  await drawer.getByRole('button', { name: 'Save feedback' }).click();
  await expect(drawer.getByText(`Goes to chat`)).toBeVisible();
  await drawer.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(drawer.getByRole('status')).toContainText(`Sent to chat ${first.slice(0, 8)}`);
  await expect
    .poll(async () => (await hos.chatTimeline(first)).filter((i) => i.kind === 'message' && i.role === 'hos' && i.text.startsWith('[hos] The user sent notes on')).length, { timeout: 10_000 })
    .toBe(2);
});
