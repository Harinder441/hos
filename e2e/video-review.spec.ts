import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { videoHref } from '../src/api/types.js';
import { signIn } from './access.js';
import { api, tempGitRepo, topicHash } from './fixtures.js';
import { expect, test } from './test.js';

async function recordClip(page: Page): Promise<Buffer> {
  const base64 = await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
    const g = canvas.getContext('2d')!;
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm;codecs=vp8' });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((resolve) => (recorder.onstop = resolve));
    recorder.start(100);
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const draw = () => {
        const t = (performance.now() - start) / 1000;
        g.fillStyle = '#1b202b';
        g.fillRect(0, 0, 320, 180);
        g.fillStyle = '#f2b84b';
        g.fillRect(20 + t * 100, 70, 40, 40);
        g.fillStyle = '#e8eaf0';
        g.font = '20px sans-serif';
        g.fillText(`synthetic ${t.toFixed(1)} s`, 20, 40);
        if (t < 2.2) requestAnimationFrame(draw);
        else resolve();
      };
      draw();
    });
    recorder.stop();
    await done;
    const bytes = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
    let text = '';
    for (const b of bytes) text += String.fromCharCode(b);
    return btoa(text);
  });
  return Buffer.from(base64, 'base64');
}

test('a topic video opens from the Files tab on its review page: pin comments at a moment, Submit them to a chat, switch versions @phone', async ({ page }, info) => {
  test.slow();
  const client = await api();
  const name = `video-${info.project.name}`;
  const project = await client.createProject(tempGitRepo());
  const workspace = await client.createWorkspace({ projectId: project.id, kind: 'root' });
  const topic = await client.createTopic({ title: name, workspaceId: workspace.id });
  const chat = await client.createChat(topic.id);
  const work = join(process.env.HOS_E2E_BRAIN!, topic.workDir!);
  mkdirSync(join(work, 'video'), { recursive: true });
  await signIn(page);
  const v1 = join(work, 'video', 'demo-v1.webm');
  writeFileSync(v1, await recordClip(page));
  copyFileSync(v1, join(work, 'video', 'demo-v2.webm'));
  await client.sendMessage(chat.id, `review \`${v1}\``);
  await page.goto(topicHash(topic.id, chat.id));
  await expect(page.getByRole('link', { name: `Open ${v1} on its review page` }).last()).toHaveAttribute('href', videoHref(topic.id, v1, chat.id), { timeout: 30_000 });

  const panel = page.getByRole('complementary', { name: 'Workspaces panel' });
  const toggle = page.getByRole('button', { name: 'Toggle the workspaces panel' });
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  if (info.project.name === 'phone') await toggle.click();
  await panel.getByRole('tab', { name: /^Files/ }).click();
  await panel.getByRole('list', { name: 'Work folder files' }).getByRole('button', { name: 'Open video/demo-v1.webm' }).click();
  const link = panel.getByRole('link', { name: 'Open the review page ↗' });
  await expect(link).toHaveAttribute('href', videoHref(topic.id, v1));
  let expired = 0;
  await page.route('**/files/**', (route) => (expired++ ? route.continue() : route.fulfill({ status: 404 })));
  await page.goto(videoHref(topic.id, v1));

  await expect(page.getByRole('group', { name: 'Versions' }).getByRole('link', { name: 'v1' })).toHaveAttribute('aria-current', 'page');
  const time = page.getByRole('status', { name: 'Time' });
  await expect(time).not.toHaveText(/\/ 0:00\.0$/, { timeout: 15_000 });
  await expect(time).toHaveText(/^0:00\.0 \//);
  expect(expired).toBeGreaterThan(1);
  await expect(page.getByRole('alert')).toBeHidden();
  await page.locator('video').evaluate((v: HTMLVideoElement) => (v.currentTime = 1.5));
  await expect(time).toHaveText(/^0:01\.5 \//);
  await page.getByRole('button', { name: '+ Comment here' }).click();
  const side = page.getByRole('complementary', { name: 'Comments on this video' });
  await side.getByRole('textbox', { name: 'Your comment' }).fill('The square moves too fast here.');
  await side.getByRole('button', { name: 'Pin comment' }).click();
  await expect(side.getByText('The square moves too fast here.')).toBeVisible();
  await page.locator('video').evaluate((v: HTMLVideoElement) => (v.currentTime = 0.5));
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Back one frame' }).click();
  await expect(time).toHaveText(/^0:00\.4 \//);
  await page.getByRole('button', { name: '+ Comment here' }).click();
  await side.getByRole('textbox', { name: 'Your comment' }).fill('Start on the title card.');
  await side.getByRole('button', { name: 'Pin comment' }).click();
  await expect(side.getByRole('heading', { name: 'Comments · 2 not sent' })).toBeVisible();
  await expect(side.locator('.vr-note').first()).toContainText('Start on the title card.');

  await page.getByRole('button', { name: 'Go to N1 at 0:01.5' }).click();
  await expect(time).toHaveText(/^0:01\.5 \//);

  await side.getByRole('button', { name: 'Submit comments to the chat' }).click();
  await expect(side.getByText(`Starts a new chat in ${name}.`)).toBeVisible();
  const preview = side.locator('.pv-preview');
  await expect(preview).toContainText(`sent comments on the video ${topic.workDir}/video/demo-v1.webm (version v1`);
  await expect(preview).toContainText('- N2 at 0:00.4: Start on the title card.\n- N1 at 0:01.5: The square moves too fast here.');
  await side.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(side.getByRole('status')).toContainText('Sent to a new chat');
  await expect(side.getByRole('heading', { name: 'Comments', exact: true })).toBeVisible();
  await expect(side.getByRole('button', { name: 'Submit comments to the chat' })).toBeDisabled();

  await page.getByRole('group', { name: 'Versions' }).getByRole('link', { name: 'v2' }).click();
  await expect(page.getByRole('group', { name: 'Versions' }).getByRole('link', { name: 'v2' })).toHaveAttribute('aria-current', 'page');
  await expect(side.getByText('Pause where something should change')).toBeVisible();
  await page.getByRole('button', { name: '+ Comment here' }).click();
  await side.getByRole('textbox', { name: 'Your comment' }).fill('Better.');
  await side.getByRole('button', { name: 'Pin comment' }).click();
  await side.getByRole('button', { name: 'Submit comments to the chat' }).click();
  await expect(side.getByText(/^Goes to chat .*, which took the last Submit\.$/)).toBeVisible();

  await page.goto(videoHref(topic.id, join(work, '..', '..', '..', 'CLAUDE.md')));
  await expect(page.getByRole('alert')).toContainText('is not a video file in this topic');
});
