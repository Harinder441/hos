import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { HosEvent } from '../src/api/types.js';
import { callBus } from '../src/fakes/bus-client.js';
import { cleanupAll, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

type TestHos = Awaited<ReturnType<typeof startTestDaemon>>;

const bus = (hos: TestHos, chatId: string, tool: string, args: Record<string, unknown>) =>
  callBus(hos.agentRuntime.started.filter((spec) => spec.chatId === chatId).at(-1)?.bus, tool, args);

const FIRST = { Goal: 'Serve orders.', State: 'Route added.', Where: '- Path: `api`\n- Branch: `main`', 'Next step': 'Wire the UI.' };

async function world() {
  const brainDir = await tempGitRepo('main');
  const hos = await startTestDaemon({ brainDir, script: () => [{ delta: 'ok' }] });
  const project = await hos.client.createProject(await tempGitRepo('main', await tempDir('hos-parent-')));
  const topic = await newTopic(hos.client, project.id, 'orders');
  const chat = await hos.client.createChat(topic.id);
  return { hos, brainDir, topic, chat, file: join(brainDir, topic.workDir!, 'PROGRESS.md') };
}

test('a long note or Open item is trimmed instead of refused, and the reply names the trims and the new Open ids', async () => {
  const { hos, chat, file } = await world();

  const written = await bus(hos, chat.id, 'progress_update', { sections: FIRST, note: 'n'.repeat(400), add_open: ['q'.repeat(600), 'Ask about the UI copy'] });

  expect(written.isError).toBe(false);
  expect(written.output).toContain('Added O1, O2. O1 trimmed to 500, note trimmed to 300.');
  const text = await readFile(file, 'utf8');
  expect(text).toContain(`- O1 ${'q'.repeat(499)}…\n- O2 Ask about the UI copy`);
  expect(text).toContain(` · ${'n'.repeat(299)}…`);
  expect(text).not.toContain('n'.repeat(300));
});

test('a PROGRESS.md over the cap still takes a Log-only write and a write that shrinks it; only a write that grows it is refused', async () => {
  const { hos, chat, file } = await world();
  await bus(hos, chat.id, 'progress_update', { sections: FIRST, note: 'started' });
  const big = (await readFile(file, 'utf8')).replace('Wire the UI.', `Wire the UI.\n${'x'.repeat(21_000)}`);
  await writeFile(file, big);
  const rev = /## Next step \(rev (\w+)\)/.exec((await bus(hos, chat.id, 'progress_read', {})).output)![1]!;

  const logOnly = await bus(hos, chat.id, 'progress_update', { note: 'checked the build' });
  const grows = await bus(hos, chat.id, 'progress_update', { sections: { Tried: 'Caching the totals.' }, note: 'tried caching' });
  const shrinks = await bus(hos, chat.id, 'progress_update', { sections: { 'Next step': 'Wire the UI.' }, revs: { 'Next step': rev }, note: 'moved detail out' });

  expect(logOnly).toMatchObject({ isError: false, output: expect.stringContaining('Log only') });
  expect(grows).toMatchObject({ isError: true, output: expect.stringContaining('the cap is 20000') });
  expect(shrinks.isError).toBe(false);
  expect((await readFile(file, 'utf8')).length).toBeLessThan(20_000);
});

test('progress_update with a well-formed work folder that does not exist yet creates it; a malformed or outside folder is still refused', async () => {
  const { hos, brainDir, chat } = await world();

  const created = await bus(hos, chat.id, 'progress_update', { folder: 'work/misc/2026-12-03-new-report/', sections: FIRST, note: 'started' });
  const malformed = await bus(hos, chat.id, 'progress_update', { folder: 'work/misc/new-report', sections: FIRST, note: 'started' });
  const outside = await bus(hos, chat.id, 'progress_update', { folder: '../2026-12-03-elsewhere', sections: FIRST, note: 'started' });

  expect(created.isError).toBe(false);
  expect(existsSync(join(brainDir, 'work/misc/2026-12-03-new-report/PROGRESS.md'))).toBe(true);
  expect(malformed).toMatchObject({ isError: true, output: expect.stringContaining('is not a work folder') });
  expect(outside).toMatchObject({ isError: true, output: expect.stringContaining('is not a work folder') });
  expect(existsSync(join(brainDir, 'work/misc/new-report'))).toBe(false);
});

test('a long wrote list in history_append is trimmed to 1000 characters instead of refused', async () => {
  const { hos, brainDir, chat } = await world();
  const paths = Array.from({ length: 60 }, (_, i) => `/brain/work/misc/2026-12-03-orders/shot-${i}.png`).join(', ');

  const appended = await bus(hos, chat.id, 'history_append', { title: 'Orders shots', asked: 'take shots', did: 'took 60 shots', wrote: paths, open: 'none' });

  expect(appended).toMatchObject({ isError: false, output: expect.stringContaining('wrote trimmed to 1000.') });
  const day = readdirSync(join(brainDir, 'history'), { recursive: true }).map(String).find((f) => f.endsWith('.md'))!;
  const history = readFileSync(join(brainDir, 'history', day), 'utf8');
  expect(history).toContain(`${paths.slice(0, 999)}…`);
  expect(history).not.toContain(paths);
});

test('complete with no artifact falls back to the return contract’s artifact when it exists', async () => {
  const { hos, chat } = await world();
  const artifact = join(await tempDir('hos-report-'), 'REPORT.md');
  const stream = collect(hos.client);
  const spawned = await bus(hos, chat.id, 'spawn', { role: 'worker', intent: 'report', prompt: 'Write it.', client_request_id: 'r1', return_contract: { artifact } });
  const child = /chat ([0-9a-f-]{36})/.exec(spawned.output)![1]!;
  await stream.until((es: HosEvent[]) => es.some((e) => e.type === 'message.completed' && e.chatId === child));

  const missing = await bus(hos, child, 'complete', { summary: 'Report written.' });
  await writeFile(artifact, '# Report\n');
  const done = await bus(hos, child, 'complete', { summary: 'Report written.' });

  expect(missing).toMatchObject({ isError: true, output: expect.stringContaining('does not exist') });
  expect(done).toMatchObject({ isError: false, output: expect.stringContaining('Recorded.') });
  await stream.until((es: HosEvent[]) => es.some((e) => e.type === 'chat.result' && e.chatId === child && e.result.artifact === artifact));
});
