import type { Page } from '@playwright/test';
import { signIn } from './access.js';
import { api, newTopic, tempGitRepo, topicHash } from './fixtures.js';
import { expect, test } from './test.js';

test('a turn’s tool calls collapse to one plain-words line and expand to the calls themselves', async ({ page }, info) => {
  const repo = tempGitRepo();
  const { topicId } = await newTopic({ title: `turns-${info.project.name}`, repo });
  await signIn(page);
  await page.goto(topicHash(topicId));

  const pane = page.getByRole('main');
  await pane.getByLabel('Message').fill('write turn.txt');
  await pane.getByRole('button', { name: 'Send' }).click();
  await pane.getByRole('group', { name: 'Permission request: Write' }).getByRole('button', { name: 'Approve once' }).click();
  await expect(pane.getByText('Echo: write turn.txt', { exact: true })).toBeVisible();

  const turn = pane.locator('details.turn').last();
  await expect(turn).toContainText('Wrote turn.txt');
  await expect(turn.getByRole('list', { name: 'Tool calls' })).toBeHidden();
  await turn.getByText('Wrote turn.txt').click();
  const calls = turn.getByRole('list', { name: 'Tool calls' });
  await expect(calls.getByRole('listitem')).toHaveCount(1);
  await expect(calls.getByRole('listitem')).toContainText('Write');
  await expect(calls.getByRole('listitem')).toContainText('turn.txt');
  await expect(calls.getByRole('listitem')).toContainText('ok');
  await page.screenshot({ path: info.outputPath(`turn-${info.project.name}.png`) });
});

test('Chat history lists every chat in the topic with its last message time, marks agent-started and closed ones, and reopens a closed tab', async ({ page }, info) => {
  const title = `history-${info.project.name}`;
  const { topicId } = await newTopic({ title, repo: tempGitRepo() });
  await page.clock.install();
  await signIn(page);
  await page.goto(topicHash(topicId));
  const pane = page.getByRole('main');
  const tabs = page.getByRole('tablist', { name: 'Chats in this topic' });
  const agentMark = { name: 'started by an agent' };

  await pane.getByLabel('Message').fill('spawn worker Build the orders API');
  await pane.getByRole('button', { name: 'Send' }).click();
  const worker = tabs.getByRole('tab', { name: /Worker, Build the orders API/ });
  await expect(worker.getByRole('img', agentMark)).toBeVisible();
  await expect(tabs.getByRole('tab').first().getByRole('img', agentMark)).toHaveCount(0);
  await expect(pane.locator('.msg-user time').first()).toHaveText(/^\d\d:\d\d · just now$/);
  await expect(pane.locator('.prose time').first()).toHaveText(/^\d\d:\d\d · just now$/);

  await page.getByRole('button', { name: 'New chat in this topic' }).click();
  await expect(tabs.getByRole('tab', { name: /New chat/ })).toHaveAttribute('aria-selected', 'true');
  await pane.getByLabel('Message').fill('in the second chat, name it Second Chat Tab');
  await pane.getByRole('button', { name: 'Send' }).click();
  await expect(tabs.getByRole('tab', { name: 'Second Chat Tab' })).toBeVisible({ timeout: 15_000 });
  await expect(tabs.getByRole('tab', { name: 'Second Chat Tab' }).getByRole('img', agentMark)).toHaveCount(0);
  await page.getByRole('button', { name: 'Close Second Chat Tab' }).click();
  await expect(tabs.getByRole('tab')).toHaveCount(2);

  await page.getByRole('button', { name: 'Chat history' }).click();
  const history = page.getByRole('menu', { name: 'Chat history' });
  await expect(history.getByRole('menuitem')).toHaveCount(3);
  await expect(history.getByRole('menuitem', { name: 'Second Chat Tab, closed' })).toContainText(/closed\d\d:\d\d · just now$/);
  await expect(history.getByRole('menuitem', { name: /^Worker, Build the orders API.*, started by an agent$/ })).toContainText('agent');
  await expect(history.getByRole('menuitem', { name: /^spawn worker Build the orders API$/i })).toBeVisible();
  await history.screenshot({ path: info.outputPath(`history-${info.project.name}.png`) });

  await history.getByRole('menuitem', { name: 'Second Chat Tab, closed' }).click();
  await expect(tabs.getByRole('tab', { name: 'Second Chat Tab' })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab').first().click();
  await expect(tabs.getByRole('tab')).toHaveCount(3);
  await page.screenshot({ path: info.outputPath(`history-tabs-${info.project.name}.png`) });

  await page.clock.fastForward('50:00:00');
  await expect(pane.locator('.msg-user time').first()).toHaveText(/^[23] days ago$/);
  await page.getByRole('button', { name: 'Chat history' }).click();
  await expect(history.getByRole('menuitem', { name: 'Second Chat Tab' })).toContainText(/[23] days ago$/);
});

test('on a phone a long path, a 200-character code line and a 6-column table stay inside the chat column; only the code box and table scroll sideways @phone', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'phone layout only');
  const { topicId } = await newTopic({ title: `overflow-${info.project.name}`, repo: tempGitRepo() });
  await signIn(page);
  await page.goto(topicHash(topicId));
  const pane = page.getByRole('main');

  const file = `long-${'x'.repeat(180)}.txt`;
  await pane.getByLabel('Message').fill(`write ${file}`);
  await pane.getByRole('button', { name: 'Send' }).click();
  await pane.getByRole('group', { name: 'Permission request: Write' }).getByRole('button', { name: 'Approve once' }).click();
  await expect(pane.locator('details.turn').last()).toContainText(`Wrote ${file}`);

  const path = `/Users/someone/${'deeply-nested-folder/'.repeat(10)}report.md`;
  const line = `const line = "${'y'.repeat(200)}";`;
  const heads = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'];
  const table = [`| ${heads.join(' | ')} |`, `|${'---|'.repeat(6)}`, `| ${heads.map((h) => `${h}-cell-value-that-is-wide`).join(' | ')} |`].join('\n');
  await pane.getByLabel('Message').fill(`see ${path}\n\`\`\`\n${line}\n\`\`\`\n${table}`);
  await pane.getByRole('button', { name: 'Send' }).click();
  const reply = pane.locator('.prose').last();
  await expect(reply.getByRole('table').getByRole('columnheader')).toHaveText(heads);
  await expect(reply.locator('pre')).toContainText(line);

  const timeline = pane.locator('.timeline');
  await expect.poll(() => timeline.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect.poll(() => reply.locator('pre').evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await expect.poll(() => reply.locator('.md-table').evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`overflow-${info.project.name}.png`) });
});

test('a new chat in a topic links another chat from its tab menu before it starts, and the link holds once it is sent', async ({ page }, info) => {
  const { topicId } = await newTopic({ title: `draft-link-${info.project.name}`, repo: tempGitRepo() });
  await signIn(page);
  await page.goto(topicHash(topicId));
  const pane = page.getByRole('main');
  const tabs = page.getByRole('tablist', { name: 'Chats in this topic' });

  await pane.getByLabel('Message').fill('name it Linked Source Tab');
  await pane.getByRole('button', { name: 'Send' }).click();
  await expect(tabs.getByRole('tab', { name: 'Linked Source Tab' })).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'New chat in this topic' }).click();
  await tabs.getByRole('tab', { name: /New chat/ }).click({ button: 'right' });
  await page.getByRole('menu', { name: 'Actions for New chat' }).getByRole('menuitem', { name: 'Link chat…' }).click();
  await page.getByRole('dialog', { name: 'Link chat' }).getByRole('button', { name: /Linked Source Tab/ }).click();
  const linked = pane.getByRole('list', { name: 'Linked' });
  await expect(linked.getByRole('link', { name: /Linked Source Tab/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath(`draft-link-${info.project.name}.png`) });

  await pane.getByLabel('Message').fill('name it Linking Tab');
  await pane.getByRole('button', { name: 'Send' }).click();
  await expect(tabs.getByRole('tab', { name: 'Linking Tab' })).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 });
  await expect(linked.getByRole('link', { name: /Linked Source Tab/ })).toBeVisible();
  await page.getByRole('button', { name: 'New chat in this topic' }).click();
  await expect(pane.getByRole('list', { name: 'Linked' })).toHaveCount(0);
});

async function twoChatTabs(page: Page, title: string) {
  const { topicId } = await newTopic({ title, repo: tempGitRepo() });
  await signIn(page);
  await page.goto(topicHash(topicId));
  const pane = page.getByRole('main');
  const tabs = page.getByRole('tablist', { name: 'Chats in this topic' });
  await pane.getByLabel('Message').fill('First Tab');
  await pane.getByRole('button', { name: 'Send' }).click();
  await expect(tabs.getByRole('tab', { name: 'First Tab' })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'New chat in this topic' }).click();
  await pane.getByLabel('Message').fill('Second Tab');
  await pane.getByRole('button', { name: 'Send' }).click();
  await expect(tabs.getByRole('tab', { name: 'Second Tab' })).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 });
  return { topicId, tabs };
}

test('a closed tab opened again from a link comes off the closed list, so Close others keeps it after you leave it', async ({ page }, info) => {
  const { tabs } = await twoChatTabs(page, `reopen-${info.project.name}`);
  const first = tabs.getByRole('tab', { name: 'First Tab' });
  const href = (await first.getAttribute('href'))!;
  await first.click();
  await page.getByRole('button', { name: 'Close First Tab' }).click();
  await expect(first).toHaveCount(0);

  await page.goto(`/${href}`);
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'Second Tab' }).click();
  await expect(tabs.getByRole('tab', { name: 'Second Tab' })).toHaveAttribute('aria-selected', 'true');
  await expect(first).toBeVisible();
  await first.click();
  await first.click({ button: 'right' });
  await page.getByRole('menu', { name: 'Actions for First Tab' }).getByRole('menuitem', { name: 'Close others' }).click();
  await expect(tabs.getByRole('tab', { name: 'Second Tab' })).toHaveCount(0);
  await page.getByRole('button', { name: 'New chat in this topic' }).click();
  await expect(tabs.getByRole('tab', { name: /New chat/ })).toHaveAttribute('aria-selected', 'true');
  await expect(first).toBeVisible();
});

test('diagram tabs and the New chat tab have the tab menu, and Close all closes diagram tabs too', async ({ page }, info) => {
  const { topicId, tabs } = await twoChatTabs(page, `tab-menu-${info.project.name}`);
  await (await api()).createDiagram(topicId, 'Flow board');
  const board = tabs.getByRole('tab', { name: /Flow board/ });
  await expect(board).toBeVisible({ timeout: 15_000 });

  await board.click({ button: 'right' });
  const boardMenu = page.getByRole('menu', { name: 'Actions for Flow board' });
  await expect(boardMenu.getByRole('menuitem')).toHaveText(['Close others', 'Close all']);
  await page.screenshot({ path: info.outputPath(`diagram-menu-${info.project.name}.png`) });
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'New chat in this topic' }).click();
  await tabs.getByRole('tab', { name: /New chat/ }).click({ button: 'right' });
  const draftMenu = page.getByRole('menu', { name: 'Actions for New chat' });
  await expect(draftMenu.getByRole('menuitem')).toHaveText(['Link chat…', 'Attach diagram…', 'Close others', 'Close all']);
  await draftMenu.getByRole('menuitem', { name: 'Close all' }).click();
  await expect(tabs.getByRole('tab')).toHaveText([/New chat/]);
});

test('Close others on a diagram tab keeps it and closes every other tab', async ({ page }, info) => {
  const { topicId, tabs } = await twoChatTabs(page, `close-others-${info.project.name}`);
  await (await api()).createDiagram(topicId, 'Kept board');
  const board = tabs.getByRole('tab', { name: /Kept board/ });
  await expect(board).toBeVisible({ timeout: 15_000 });
  await board.click({ button: 'right' });
  await page.getByRole('menu', { name: 'Actions for Kept board' }).getByRole('menuitem', { name: 'Close others' }).click();
  await expect(board).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.getByRole('tab')).toHaveCount(1);
});

test('Close helper chats closes the tabs of chats another chat started, but keeps one that needs you, your own chats and diagrams @phone', async ({ page }, info) => {
  const { topicId } = await newTopic({ title: `helpers-${info.project.name}`, repo: tempGitRepo() });
  await (await api()).createDiagram(topicId, 'Helper board');
  await signIn(page);
  await page.goto(topicHash(topicId));
  const pane = page.getByRole('main');
  const tabs = page.getByRole('tablist', { name: 'Chats in this topic' });
  await pane.getByLabel('Message').fill('spawn worker Build the orders API');
  await pane.getByRole('button', { name: 'Send' }).click();
  await expect(tabs.getByRole('tab', { name: /Worker, Build the orders API/ })).toBeVisible({ timeout: 15_000 });
  await pane.getByLabel('Message').fill('spawn writer tier.txt Build the tiers');
  await pane.getByRole('button', { name: 'Send' }).click();
  const asking = tabs.getByRole('tab', { name: /Worker, Build the tiers/ });
  await expect(asking).toBeVisible({ timeout: 15_000 });
  const askingId = (await asking.getAttribute('href'))!.split('/').pop()!;
  await (await api()).sendMessage(askingId, 'write tier.txt');
  await expect(asking.getByRole('img', { name: 'Needs you' })).toBeVisible({ timeout: 15_000 });

  const own = tabs.getByRole('tab', { name: /spawn worker Build the orders API/i });
  await own.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: /^Actions for spawn worker/i });
  await expect(menu.getByRole('menuitem')).toHaveText(['Link chat…', 'Attach diagram…', /^Close helper chats\s*1$/, 'Close others', 'Close all']);
  await page.screenshot({ path: info.outputPath(`close-helpers-${info.project.name}.png`) });
  await menu.getByRole('menuitem', { name: 'Close helper chats (1)' }).click();
  await expect(tabs.getByRole('tab', { name: /Worker, Build the orders API/ })).toHaveCount(0);
  await expect(asking).toBeVisible();
  await expect(own).toBeVisible();
  await expect(tabs.getByRole('tab', { name: /Helper board/ })).toBeVisible();

  await own.click({ button: 'right' });
  await expect(page.getByRole('menu', { name: /^Actions for spawn worker/i }).getByRole('menuitem', { name: /Close helper chats/ })).toHaveCount(0);
});
