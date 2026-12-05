import { signIn } from './access.js';
import { api, newTopic, tempGitRepo, topicHash } from './fixtures.js';
import { expect, test } from './test.js';

test('a background command shows in a watching strip above the composer, turns finished mid-turn, folds once the turn ends, and leaves thread markers @phone', async ({ page }, info) => {
  const { topicId } = await newTopic({ title: `watchers-${info.project.name}`, repo: tempGitRepo() });
  const worker = await (await api()).createChat(topicId, { role: 'worker' });
  await signIn(page);
  await page.goto(topicHash(topicId, worker.id));

  const pane = page.getByRole('main');
  await pane.getByLabel('Message').fill('watch deploy pipeline');
  await pane.getByRole('button', { name: 'Send' }).click();

  const strip = pane.getByRole('form', { name: 'Composer' }).getByRole('region', { name: 'Watching' });
  const row = strip.locator('.wrow');
  await expect(row).toContainText('deploy pipeline');
  await expect(row.getByRole('img', { name: 'running' })).toBeVisible();
  await expect(row.locator('.took')).toHaveText(/^\ds$/);
  const tab = page.getByRole('tablist', { name: 'Chats in this topic' }).getByRole('img', { name: '1 background command running' });
  await expect(tab).toBeVisible();
  expect(await strip.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`watcher-running-${info.project.name}.png`) });

  await expect(row.getByRole('img', { name: 'finished' })).toBeVisible();
  await expect(row).toHaveAttribute('title', /^Finished at \d\d:\d\d:\d\d · the chat is mid-turn and reads it when the current step ends/);
  await expect(row.locator('.took')).toHaveText('3s');
  await expect(tab).toHaveCount(0);
  await page.screenshot({ path: info.outputPath(`watcher-finished-${info.project.name}.png`) });

  await expect(pane.getByText('Step done.')).toBeVisible();
  await expect(strip).toHaveCount(0);
  const marks = pane.locator('.wmark');
  await expect(marks).toHaveCount(2);
  await expect(marks.first()).toContainText('Watching: deploy pipeline');
  await expect(marks.last()).toContainText('Finished: deploy pipeline · 3s');
  await page.screenshot({ path: info.outputPath(`watcher-folded-${info.project.name}.png`) });
});

test('three background commands collapse to one line with the longest running time, which a tap expands and folds @phone', async ({ page }, info) => {
  const { topicId } = await newTopic({ title: `watchers-three-${info.project.name}`, repo: tempGitRepo() });
  const worker = await (await api()).createChat(topicId, { role: 'worker' });
  await signIn(page);
  await page.goto(topicHash(topicId, worker.id));

  const pane = page.getByRole('main');
  await pane.getByLabel('Message').fill('watch three');
  await pane.getByRole('button', { name: 'Send' }).click();

  const strip = pane.getByRole('form', { name: 'Composer' }).getByRole('region', { name: 'Watching' });
  const summary = strip.getByRole('button', { name: /3 watching · longest \d+s/ });
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
  await expect(strip.locator('.wrow')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: 'Chats in this topic' }).getByRole('img', { name: '3 background commands running' })).toBeVisible();
  await page.screenshot({ path: info.outputPath(`watchers-collapsed-${info.project.name}.png`) });

  await summary.click();
  await expect(strip.locator('.wrow')).toHaveText([/build/, /deploy/, /smoke test/]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`watchers-expanded-${info.project.name}.png`) });
  await strip.getByRole('button', { name: /watching/ }).click();
  await expect(strip.locator('.wrow')).toHaveCount(0);
});

test('a running background command shows its last output line and how long ago it was read @phone', async ({ page }, info) => {
  test.slow();
  const { topicId } = await newTopic({ title: `watchers-log-${info.project.name}`, repo: tempGitRepo() });
  const worker = await (await api()).createChat(topicId, { role: 'worker' });
  await signIn(page);
  await page.goto(topicHash(topicId, worker.id));

  const pane = page.getByRole('main');
  await pane.getByLabel('Message').fill('watch log backend pipeline');
  await pane.getByRole('button', { name: 'Send' }).click();

  const row = pane.getByRole('form', { name: 'Composer' }).getByRole('region', { name: 'Watching' }).locator('.wrow');
  await expect(row.locator('.wout code')).toHaveText('12:00:01 stage=build status=InProgress', { timeout: 25_000 });
  await expect(row.locator('.wout .age')).toHaveText(/^\ds ago$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`watcher-log-${info.project.name}.png`) });
});
