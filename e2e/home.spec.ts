import { signIn } from './access.js';
import { expect, test } from './test.js';

test('with no plug-in, Today and the capture box run on this computer; ticking a task closes it and Hand to an agent opens New chat @phone', async ({ page }, info) => {
  const p = `${info.project.name}-${Date.now()}`;
  await signIn(page);
  const today = page.getByRole('list', { name: 'Today' });
  const capture = page.getByPlaceholder('Add a task for today, or a link to read later');
  await expect(page.getByRole('heading', { name: /^Today/ })).toContainText('This computer');
  await expect(page.getByRole('heading', { name: /^Calendar/ })).toHaveCount(0);

  for (const title of [`Review gift tiers PR ${p}`, `Book the dentist ${p}`]) {
    await capture.fill(title);
    await capture.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Saved to This computer.' })).toBeVisible();
  }
  const mine = today.getByRole('listitem').filter({ hasText: p });
  await expect(mine).toHaveCount(2);

  const hand = today.getByRole('link', { name: `Hand to an agent: Book the dentist ${p}` });
  if (info.project.name === 'phone') await expect(hand).toHaveCSS('opacity', '1');
  else {
    await expect(hand).toHaveCSS('opacity', '0');
    await mine.filter({ hasText: `Book the dentist ${p}` }).hover();
    await expect(hand).toHaveCSS('opacity', '1');
  }
  await page.screenshot({ path: info.outputPath(`home-tasks-${info.project.name}.png`), fullPage: true });

  await today.getByRole('checkbox', { name: `Done: Review gift tiers PR ${p}` }).click();
  await expect(mine).toHaveCount(1);

  await hand.click();
  await expect(page).toHaveURL(/#\/new\?prompt=/);
  await expect(page.getByRole('main').getByRole('heading', { name: 'New chat' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('textbox').first()).toHaveValue(`Book the dentist ${p}`);
});

test('Edit turns Home into a widget grid; moving, resizing, removing and adding are saved for a reload, and Reset brings back the standard Home', async ({ page }, info) => {
  await signIn(page);
  const home = page.locator('.home');
  const grid = page.getByLabel('Widgets');
  await expect(home.getByRole('list', { name: 'Topics' })).toBeVisible();
  await expect(grid).toHaveCount(0);

  await home.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(grid.locator('[data-widget]')).toHaveCount(6);
  await grid.getByRole('button', { name: 'Remove Usage' }).click();
  await expect(grid.locator('[data-widget="usage"]')).toHaveCount(0);
  await grid.getByRole('button', { name: 'Topics narrower' }).click();
  await grid.getByRole('button', { name: 'Move Topics earlier' }).click();

  await home.getByRole('button', { name: 'Add widget' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a widget' });
  await expect(dialog.getByRole('button', { name: /^Topics/ })).toBeDisabled();
  await expect(dialog.getByText('to add your own widgets, one .mjs file each')).toBeVisible();
  await dialog.getByRole('button', { name: /^Usage/ }).click();
  await expect(grid.locator('[data-widget]').last()).toHaveAttribute('data-widget', 'usage');
  await page.screenshot({ path: info.outputPath('home-widgets-edit.png'), fullPage: true });

  await home.getByRole('button', { name: 'Done' }).click();
  await expect(home.getByRole('status').filter({ hasText: 'Layout saved for you.' })).toBeVisible();
  await page.reload();
  const order = () => grid.locator('[data-widget]').evaluateAll((els) => els.map((el) => el.getAttribute('data-widget')));
  await expect.poll(order).toEqual(['capture', 'needs', 'topics', 'today', 'notifications', 'usage']);
  await expect(grid.locator('[data-widget="topics"]')).toHaveCSS('grid-column-start', 'span 1');

  await home.getByRole('button', { name: 'Edit', exact: true }).click();
  await home.getByRole('button', { name: 'Reset' }).click();
  await expect(grid).toHaveCount(0);
  await page.reload();
  await expect(home.getByRole('list', { name: 'Topics' })).toBeVisible();
  await expect(grid).toHaveCount(0);
});
