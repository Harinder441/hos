import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { signIn } from './access.js';
import { api, newTopic, tempGitRepo, topicHash } from './fixtures.js';
import { expect, test } from './test.js';

function repoWithScripts(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hos-e2e-repo-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# e2e\n');
  mkdirSync(join(dir, '.hos'));
  writeFileSync(
    join(dir, '.hos', 'actions.yaml'),
    [
      'version: 1',
      'actions:',
      '  - { name: run-tests, run: echo tests pass, where: host, cwd: worktree, confirm: false, passkey: false, label: Run tests }',
      '  - { name: elsewhere, run: echo nope, where: host, cwd: worktree, confirm: false, passkey: false, applies_to: [another-repo] }',
      '',
    ].join('\n'),
  );
  git('add', '.');
  git('-c', 'user.name=hos-e2e', '-c', 'user.email=hos@test.invalid', 'commit', '-q', '-m', 'init');
  return dir;
}

async function worktreeTopic(title: string, branch: string) {
  const repo = repoWithScripts();
  const client = await api();
  const project = await client.createProject(repo);
  const worktree = await client.createWorktree(project.id, { branch, baseRef: 'main' });
  const workspace = await client.createWorkspace({ projectId: project.id, kind: 'worktree', path: worktree.path });
  const topic = await client.createTopic({ title, workspaceId: workspace.id });
  await client.createChat(topic.id);
  return { client, repo: basename(repo), path: worktree.path, topicId: topic.id, workspaceId: workspace.id };
}

async function openApproval(client: Awaited<ReturnType<typeof api>>, workspaceId: string): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const item = (await client.listInbox()).find((candidate) => candidate.kind === 'approval' && candidate.workspaceId === workspaceId);
    if (item) return item.id;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no approval waiting for workspace ${workspaceId}`);
}

test('the panel shows the changed files, the files this topic touched and the Actions the git state calls for @phone', async ({ page }, info) => {
  // Three chat turns, git in a real worktree and a commit approval: longer than a default test on a loaded Mac.
  test.slow();
  const name = `panel-${info.project.name}`;
  const { client, repo, path, topicId, workspaceId } = await worktreeTopic(name, name);
  writeFileSync(join(path, 'extra.css'), 'body { color: red; }\n');
  await signIn(page);
  await page.goto(topicHash(topicId));

  const phone = info.project.name === 'phone';
  const panel = page.getByRole('complementary', { name: 'Workspaces panel' });
  // The first panel fetch runs git in the worktree, which is slow while the rest of the suite runs.
  const toggle = page.getByRole('button', { name: 'Toggle the workspaces panel' });
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  // On a phone the panel is a bottom sheet over the chat, so it is opened and closed around each message.
  const openSheet = async () => {
    if (phone) await toggle.click();
  };
  const closeSheet = async () => {
    if (phone) await panel.getByRole('button', { name: 'Close workspaces' }).click();
  };
  if (phone) await expect(panel).toBeHidden();
  await openSheet();
  const block = panel.getByRole('region', { name: `${repo}, ${name}` });
  await expect(block.getByText('worktree')).toBeVisible();
  await expect(block.getByText(`${name} from main`)).toBeVisible();

  const actions = block.getByRole('group', { name: 'Actions' });
  await expect(actions.getByRole('button', { name: 'Commit' })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Review' })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Open terminal' })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Run tests' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Push' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Open PR' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'elsewhere' })).toHaveCount(0);
  await expect(block.getByText('Changed vs main')).toBeVisible();
  const sync = block.getByRole('button', { name: `Fetch origin for ${repo}` });
  const [fetched] = await Promise.all([page.waitForRequest((r) => r.url().endsWith(`/api/workspaces/${workspaceId}/fetch`) && r.method() === 'POST'), sync.click()]);
  expect(fetched).toBeTruthy();
  await expect(sync).toBeEnabled();
  await expect(block.getByLabel('Total lines changed')).toHaveText('+1 −0');
  await expect(block.getByLabel('Git state')).toHaveText('1 change');
  await expect(block.getByRole('button', { name: 'Open extra.css in Code view' })).toBeVisible();
  await expect(block.locator('.panel-touched')).toHaveCount(0);

  const main = page.getByRole('main');
  const write = async (file: string) => {
    await main.getByLabel('Message').fill(`write ${file}`);
    await main.getByRole('button', { name: 'Send' }).click();
    await main.getByRole('group', { name: 'Permission request: Write' }).last().getByRole('button', { name: 'Approve once' }).click();
    await expect(main.getByText(`Echo: write ${file}`, { exact: true })).toBeVisible();
  };
  await closeSheet();
  await write('touched.txt');
  await openSheet();

  // No reload: the turn's workspace.git event is what refetches the panel.
  const touched = block.locator('.panel-touched');
  await expect(block.getByRole('button', { name: 'Open touched.txt in Code view' })).toBeVisible({ timeout: 20_000 });
  await touched.getByText('Touched by this topic').click();
  await expect(touched.getByText('touched.txt')).toBeVisible();
  await expect(touched.getByText('not in diff')).toHaveCount(0);

  await closeSheet();
  rmSync(join(path, 'touched.txt'));
  await write('second.txt');
  await openSheet();
  await expect(touched.getByRole('listitem').filter({ hasText: 'touched.txt' })).toContainText('not in diff', { timeout: 20_000 });
  await expect(touched.getByRole('listitem').filter({ hasText: 'second.txt' })).not.toContainText('not in diff', { timeout: 20_000 });
  await expect(block.getByRole('button', { name: 'Open touched.txt in Code view' })).toHaveCount(0);

  const codeView = (open: Promise<unknown>) => Promise.all([page.waitForRequest((r) => r.url().endsWith('/api/code') && r.method() === 'POST'), open]);
  const [forWorkspace] = await codeView(block.getByRole('button', { name: 'Open in Code view' }).click());
  expect(forWorkspace.postDataJSON()).toEqual({ path });
  const [forFile] = await codeView(block.getByRole('button', { name: 'Open extra.css in Code view' }).click());
  expect(forFile.postDataJSON()).toEqual({ path, file: 'extra.css' });

  await actions.getByRole('button', { name: 'Commit' }).click();
  const message = block.getByLabel('Commit message');
  await expect(message).toHaveValue(`hos: ${name}`);
  await message.fill('hos: the panel committed this');
  await block.getByRole('form', { name: 'Commit this workspace' }).getByRole('button', { name: 'Commit' }).click();
  await client.decideApproval(await openApproval(client, workspaceId), 'approve');

  await expect(actions.getByRole('button', { name: 'Push' })).toBeVisible({ timeout: 20_000 });
  await expect(actions.getByRole('button', { name: 'Commit' })).toHaveCount(0);
  await expect(block.getByLabel('Git state')).toContainText('↑1');
  await expect(block.getByText('Changed vs main')).toBeVisible();
  if (phone) {
    const box = (await panel.boundingBox())!;
    expect(Math.round(box.y + box.height)).toBe(page.viewportSize()!.height);
    expect(box.x).toBe(0);
    await panel.getByRole('button', { name: 'Close workspaces' }).click();
    await expect(panel).toBeHidden();
  }
});

test('Steps: a blocked step shows in the sidebar, Home and the Steps tab; an open one only in the topic; Mark done wakes the chat with the reply', async ({ page }) => {
  const name = `steps-${Date.now()}`;
  const { topicId, chatId } = await newTopic({ title: name, repo: tempGitRepo() });
  const client = await api();
  await client.sendMessage(chatId, 'step wait P1 Send the 6-digit MFA code');
  await client.sendMessage(chatId, 'step P3 Read the strategy page');
  await expect.poll(async () => (await client.listTasks(topicId)).length, { timeout: 15_000 }).toBe(2);
  await signIn(page);

  const needs = page.getByRole('list', { name: 'Needs you' });
  await expect(needs.getByRole('link').filter({ hasText: 'Send the 6-digit MFA code' })).toContainText('Step');
  await expect(needs.getByText('Read the strategy page')).toHaveCount(0);
  const row = page.getByRole('list', { name: 'Topics' }).first().getByRole('listitem').filter({ has: page.locator(`a[href="${topicHash(topicId)}"]`) });
  await expect(row.locator('.sidebar-blk')).toHaveText('1 blocked step');

  await page.goto(topicHash(topicId));
  const panel = page.getByRole('complementary', { name: 'Workspaces panel' });
  await expect(panel.getByRole('tab', { name: /Steps/ })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.getByText('1 blocked · 1 open')).toBeVisible();
  const steps = panel.getByRole('list', { name: 'Your steps' }).getByRole('listitem');
  await expect(steps).toHaveCount(2);
  await expect(steps.first()).toHaveAccessibleName('Blocked P1 Send the 6-digit MFA code');
  await expect(steps.last()).toHaveAccessibleName('Open P3 Read the strategy page');

  await steps.first().getByRole('button', { name: /^P1 Send the 6-digit MFA code/ }).click();
  await steps.first().getByLabel(/Reply to/).fill('code 123456');
  await steps.first().getByRole('button', { name: 'Mark done' }).click();
  await expect(panel.getByText('0 blocked · 1 open')).toBeVisible();
  await expect(row.locator('.sidebar-blk')).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('listitem').filter({ hasText: /did step T1: Send the 6-digit MFA code\. Their reply: code 123456/ })).toBeVisible({ timeout: 15_000 });

  await panel.getByLabel(/Show done/).check();
  await expect(steps).toHaveCount(2);
  await expect(steps.last()).toHaveAccessibleName('Done P1 Send the 6-digit MFA code');
  await panel.getByRole('tab', { name: /Tasks/ }).click();
  await expect(panel.getByText('No tasks yet.', { exact: false })).toBeVisible();
});

test('the Files tab lists the work folder and changed files, reads one in place, and a chat file_open switches the panel to it @phone', async ({ page }, info) => {
  test.slow();
  const name = `files-${info.project.name}`;
  const repo = repoWithScripts();
  const client = await api();
  const project = await client.createProject(repo);
  const worktree = await client.createWorktree(project.id, { branch: name, baseRef: 'main' });
  const workspace = await client.createWorkspace({ projectId: project.id, kind: 'worktree', path: worktree.path });
  const topic = await client.createTopic({ title: name, workspaceId: workspace.id });
  const chat = await client.createChat(topic.id);
  const work = join(process.env.HOS_E2E_BRAIN!, topic.workDir!);
  mkdirSync(join(work, 'review'), { recursive: true });
  writeFileSync(join(work, 'PLAN.md'), '# Plan\n\nRD14 delivery.\n');
  writeFileSync(join(work, 'review', 'REPORT.md'), '# Question on the order cap\n\nRecommendation: 3,000.\n');
  writeFileSync(join(work, 'sizes.csv'), 'orders,shops\n"< 2,000",812\n');
  writeFileSync(join(worktree.path, 'cap.ts'), 'export const ORDER_CAP = 25_000;\n');
  rmSync(join(worktree.path, 'README.md'));
  await signIn(page);
  await page.goto(topicHash(topic.id));

  const phone = info.project.name === 'phone';
  const panel = page.getByRole('complementary', { name: 'Workspaces panel' });
  const toggle = page.getByRole('button', { name: 'Toggle the workspaces panel' });
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  if (phone) await toggle.click();
  await panel.getByRole('tab', { name: /^Files/ }).click();
  await expect(panel.getByRole('tab', { name: /^Files/ })).toHaveAttribute('aria-selected', 'true');
  const workList = panel.getByRole('list', { name: 'Work folder files' });
  await expect(workList.getByRole('button', { name: 'Open review/REPORT.md' })).toBeVisible();
  await expect(workList.getByRole('button', { name: 'Open PLAN.md' })).toBeVisible();
  await expect(panel.getByRole('list', { name: 'Changed workspace files' }).getByRole('button', { name: /cap\.ts$/ })).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByRole('list', { name: 'Changed workspace files' }).getByTitle('Deleted in this workspace')).toContainText('README.md');
  await expect(panel.getByRole('button', { name: /README\.md$/ })).toHaveCount(0);

  await panel.getByLabel('Filter files').fill('sizes');
  await expect(workList.getByRole('button')).toHaveCount(1);
  await workList.getByRole('button', { name: 'Open sizes.csv' }).click();
  await expect(panel.getByRole('cell', { name: '< 2,000' })).toBeVisible();
  await panel.getByRole('button', { name: '← All files' }).click();
  await panel.getByLabel('Filter files').fill('');

  await panel.getByRole('list', { name: 'Changed workspace files' }).getByRole('button', { name: /cap\.ts$/ }).click();
  await expect(panel.getByText('export const ORDER_CAP = 25_000;')).toBeVisible();
  await panel.getByRole('button', { name: '← All files' }).click();

  await panel.getByRole('tab', { name: /^Tasks/ }).click();
  if (phone) await panel.getByRole('button', { name: 'Close workspaces' }).click();
  await client.sendMessage(chat.id, 'open review/REPORT.md');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('tab', { name: /^Files/ })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.getByText('Question on the order cap')).toBeVisible();
  await expect(panel.getByText(/^opened by /)).toBeVisible();

  writeFileSync(join(work, 'review', 'REPORT.md'), '# Question on the order cap\n\nRecommendation: 2,000 for new shops.\n');
  await expect(panel.getByText('Recommendation: 2,000 for new shops.')).toBeVisible({ timeout: 15_000 });
  await expect(panel.getByText(/^updated /)).toBeVisible();

  const outside = join(process.env.HOS_E2E_BRAIN!, 'CLAUDE.md');
  await client.sendMessage(chat.id, `open ${outside}`);
  await expect(page.getByText(`Opened ${outside}.`).first()).toBeAttached({ timeout: 15_000 });
  await expect(panel.getByText('Recommendation: 2,000 for new shops.')).toBeVisible();
  await expect(panel.getByText('e2e brain')).toHaveCount(0);
});
