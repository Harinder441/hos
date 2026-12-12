import { existsSync } from 'node:fs';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { videoTime } from '../src/api/types.js';
import { callBus } from '../src/fakes/bus-client.js';
import { cleanupAll, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

const BYTES = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

async function world() {
  const brainDir = await tempGitRepo('main');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# rules\n');
  const profile = join(brainDir, 'profiles', 'generic');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'PROFILE.md'), '---\ndescription: every skill\n---\nbody\n');
  for (const name of ['SOUL', 'USER', 'MEMORY', 'RULES']) await writeFile(join(profile, `${name}.md`), `# ${name}\n`);
  const hos = await startTestDaemon({ brainDir, script: () => [{ delta: 'ok' }] });
  const project = await hos.client.createProject(await tempGitRepo('main', await tempDir('hos-parent-')));
  const topic = await newTopic(hos.client, project.id, 'Videos');
  const work = join(brainDir, topic.workDir!);
  await mkdir(join(work, 'video'), { recursive: true });
  for (const name of ['demo-v1.mp4', 'demo-v2.mp4', 'demo-v10.webm', 'other-v1.mp4', 'clip.webm', 'base.mp4', 'base-v2.mov']) await writeFile(join(work, 'video', name), BYTES);
  await writeFile(join(work, 'video', 'notes.md'), '# notes\n');
  const outside = await tempDir('hos-outside-');
  await writeFile(join(outside, 'secret.mp4'), BYTES);
  await symlink(join(outside, 'secret.mp4'), join(work, 'video', 'demo-v3.mp4'));
  const get = (url: string, headers: Record<string, string> = {}) => fetch(`${hos.daemon.url}${url}`, { headers: { ...hos.transportIdentity.headers(), ...headers } });
  return { hos, brainDir, topic, work, outside, get };
}

test('videoTime shows minutes, seconds and tenths', () => {
  expect(videoTime(0)).toBe('0:00.0');
  expect(videoTime(13.44)).toBe('0:13.4');
  expect(videoTime(59.96)).toBe('1:00.0');
  expect(videoTime(125.25)).toBe('2:05.3');
});

test('a topic video opens with its versions and plays through a one-file grant with byte ranges', async () => {
  const { hos, topic, work, get } = await world();
  const review = await hos.client.topicVideo(topic.id, join(work, 'video', 'demo-v2.mp4'));
  expect(review.version).toBe('v2');
  expect(review.versions).toEqual([
    { label: 'v1', path: join(work, 'video', 'demo-v1.mp4') },
    { label: 'v2', path: join(work, 'video', 'demo-v2.mp4') },
    { label: 'v10', path: join(work, 'video', 'demo-v10.webm') },
  ]);
  expect(review.page).toMatchObject({ file: `${topic.workDir}/video/demo-v2.mp4`, name: 'demo-v2.mp4', topic: { id: topic.id }, notes: [], pending: null });
  expect(review.url).toMatch(/^\/files\/[0-9a-f]{32}\/demo-v2\.mp4$/);

  const full = await get(review.url);
  expect(full.status).toBe(200);
  expect(full.headers.get('content-type')).toBe('video/mp4');
  expect(full.headers.get('accept-ranges')).toBe('bytes');
  expect(Buffer.from(await full.arrayBuffer())).toEqual(BYTES);

  const part = await get(review.url, { range: 'bytes=10-19' });
  expect(part.status).toBe(206);
  expect(part.headers.get('content-range')).toBe('bytes 10-19/1000');
  expect(Buffer.from(await part.arrayBuffer())).toEqual(BYTES.subarray(10, 20));
  const tail = await get(review.url, { range: 'bytes=-5' });
  expect(Buffer.from(await tail.arrayBuffer())).toEqual(BYTES.subarray(995));
  const open = await get(review.url, { range: 'bytes=990-' });
  expect(open.headers.get('content-range')).toBe('bytes 990-999/1000');
  expect((await get(review.url, { range: 'bytes=5000-' })).status).toBe(416);

  const token = review.url.split('/')[2]!;
  for (const other of ['demo-v1.mp4', 'notes.md', '..%2Fvideo%2Fdemo-v1.mp4', '..%2F..%2F..%2FCLAUDE.md']) expect((await get(`/files/${token}/${other}`)).status).toBe(404);
  expect((await fetch(`${hos.daemon.url}${review.url}`)).status).toBe(401);

  const base = await hos.client.topicVideo(topic.id, join(work, 'video', 'base.mp4'));
  expect(base).toMatchObject({ version: 'v1', versions: [{ label: 'v1', path: join(work, 'video', 'base.mp4') }, { label: 'v2', path: join(work, 'video', 'base-v2.mov') }] });

  await hos.clock.advance(61 * 60_000);
  expect((await get(review.url)).status).toBe(404);
  const again = await hos.client.topicVideo(topic.id, join(work, 'video', 'demo-v2.mp4'));
  expect(again.page.id).toBe(review.page.id);
  expect((await get(again.url, { range: 'bytes=0-9' })).status).toBe(206);
});

test.runIf(existsSync('/proc/self/fd'))('a ranged video request the browser drops closes its file', async () => {
  const { hos, topic, work, get } = await world();
  await writeFile(join(work, 'video', 'big-v1.webm'), Buffer.alloc(16 * 1024 * 1024));
  const { url } = await hos.client.topicVideo(topic.id, join(work, 'video', 'big-v1.webm'));
  const open = async () => (await readdir('/proc/self/fd')).length;
  const before = await open();
  for (let i = 0; i < 20; i++) {
    const res = await get(url, { range: 'bytes=0-' });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
  }
  await expect.poll(open, { timeout: 5_000 }).toBeLessThan(before + 10);
});

test('only video files inside the topic open: no traversal, no symlink out, no other topic, no other kind', async () => {
  const { hos, brainDir, topic, work, outside } = await world();
  const project = await hos.client.createProject(await tempGitRepo('main', await tempDir('hos-parent-')));
  const other = await newTopic(hos.client, project.id, 'Elsewhere');
  const theirs = join(brainDir, other.workDir!);
  await mkdir(theirs, { recursive: true });
  await writeFile(join(theirs, 'theirs.mp4'), BYTES);
  for (const path of [
    join(work, 'video', 'demo-v3.mp4'),
    join(outside, 'secret.mp4'),
    join(work, '..', '..', '..', 'CLAUDE.md'),
    join(work, 'video', '..', '..', '..', '..', 'outside.mp4'),
    join(work, 'video', 'notes.md'),
    join(work, 'video'),
    join(work, 'video', 'missing.mp4'),
    join(theirs, 'theirs.mp4'),
    'video/demo-v1.mp4',
  ])
    await expect(hos.client.topicVideo(topic.id, path), path).rejects.toThrow(/not a video file in this topic/);
  const review = await hos.client.topicVideo(topic.id, join(work, 'video', 'clip.webm'));
  expect(review).toMatchObject({ version: 'v1', versions: [{ label: 'v1', path: join(work, 'video', 'clip.webm') }] });
  expect(review.versions.map((v) => v.path)).not.toContain(join(work, 'video', 'demo-v3.mp4'));
});

test('Submit sends the time-pinned comments as one message with the video path and version; later Submits and the next version reach the same chat', async () => {
  const { hos, topic, work } = await world();
  const stream = collect(hos.client);
  const opener = await hos.client.createChat(topic.id);
  const v1 = (await hos.client.topicVideo(topic.id, join(work, 'video', 'demo-v1.mp4'), opener.id)).page;
  expect(v1.chat?.id).toBe(opener.id);
  await expect(hos.client.addPageNote(v1.id, { kind: 'comment', text: 'bad', anchor: { quote: '0:01.0', prefix: '', suffix: '', at: -1 } })).rejects.toThrow(/note/);
  await hos.client.addPageNote(v1.id, { kind: 'comment', text: 'Typing is too fast here.', anchor: { quote: '0:13.4', prefix: '', suffix: '', at: 13.4 } });
  await hos.client.addPageNote(v1.id, { kind: 'comment', text: 'Open on the app home first.', anchor: { quote: '0:02.0', prefix: '', suffix: '', at: 2 } });
  const preview = (await hos.client.page(v1.id)).pending;

  const first = await hos.client.sendPage(v1.id);
  expect(first.spawned).toBe(true);
  expect(first.text).toBe(preview);
  expect(first.text.split('\n')).toEqual([
    `[hos] The user sent comments on the video ${topic.workDir}/video/demo-v1.mp4 (version v1 · topic Videos · opened from chat ${opener.id.slice(0, 8)} · send #1):`,
    "Comments at a time in the video (the user's words):",
    '- N2 at 0:02.0: Open on the app home first.',
    '- N1 at 0:13.4: Typing is too fast here.',
    'Reply here; later notes from this page come to this chat.',
  ]);
  await stream.until((es) => es.some((e) => e.type === 'message.user' && e.chatId === first.chatId && e.text === first.text));

  const busOf = (id: string) => hos.agentRuntime.started.filter((spec) => spec.chatId === id).at(-1)?.bus;
  const notes = await callBus(busOf(first.chatId), 'page_notes', { page: v1.id });
  expect(notes.output).toContain(`- N1 · comment at 0:13.4: Typing is too fast here. · sent to chat ${first.chatId.slice(0, 8)}`);

  await hos.client.addPageNote(v1.id, { kind: 'comment', text: 'Still on v1.', anchor: { quote: '0:05.0', prefix: '', suffix: '', at: 5 } });
  const again = await hos.client.sendPage(v1.id);
  expect(again).toMatchObject({ spawned: false, chatId: first.chatId });

  const v2 = await hos.client.topicVideo(topic.id, join(work, 'video', 'demo-v2.mp4'));
  expect(v2.page.follow?.id).toBe(first.chatId);
  await hos.client.addPageNote(v2.page.id, { kind: 'comment', text: 'Better.', anchor: { quote: '0:01.0', prefix: '', suffix: '', at: 1 } });
  const next = await hos.client.sendPage(v2.page.id);
  expect(next).toMatchObject({ spawned: false, chatId: first.chatId });
  expect(next.text).toContain(`video ${topic.workDir}/video/demo-v2.mp4 (version v2 · topic Videos · send #1)`);
  expect(stream.events.filter((e) => e.type === 'chat.created' && e.chat.topicId === topic.id).length).toBe(2);
});
