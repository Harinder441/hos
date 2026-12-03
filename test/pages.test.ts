import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { HosEvent } from '../src/api/types.js';
import { callBus } from '../src/fakes/bus-client.js';
import { cleanupAll, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

const PAGE = '<!doctype html><html><head><title>t</title></head><body><h1>Retry budget</h1><p>The key store sits beside the queue.</p></body></html>';

async function world() {
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# rules\n');
  const dir = join(brainDir, 'profiles', 'generic');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'PROFILE.md'), '---\ndescription: every skill\n---\nbody\n');
  for (const name of ['SOUL', 'USER', 'MEMORY', 'RULES']) await writeFile(join(dir, `${name}.md`), `# ${name}\n`);
  await mkdir(join(brainDir, 'work/notes'), { recursive: true });
  const file = join(brainDir, 'work/notes/page.html');
  await writeFile(file, PAGE);
  await writeFile(join(brainDir, 'work/notes/other.html'), PAGE);
  const hos = await startTestDaemon({ brainDir });
  const project = await hos.client.createProject(await tempGitRepo());
  const stream = collect(hos.client);
  const topic = await newTopic(hos.client, project.id, 'Pages');
  const chat = await hos.client.addTopicChat(topic.id, { profile: 'generic' });
  await stream.until((es) => es.some((e) => e.type === 'context.loaded' && e.chatId === chat.id));
  const open = async (from: { topic?: string; chat?: string } = { topic: topic.id, chat: chat.id }) => {
    const opened = await hos.client.openFile(file, from);
    const token = /^\/#\/view\/([0-9a-f]+)$/.exec(opened.view!)![1]!;
    return { ...opened, token, ...(await hos.client.pageView(token)) };
  };
  const get = (url: string) => fetch(`${hos.daemon.url}${url}`, { headers: hos.transportIdentity.headers() });
  return { hos, stream, topic, chat, file, brainDir, open, get };
}

test('a chat link opens a view: the page knows its topic and chat from the click, and the served file gets the SDK keyed to that grant only', async () => {
  const { topic, chat, open, get, brainDir } = await world();
  const view = await open();
  expect(view.chrome).toBe(true);
  expect(view.page).toMatchObject({ file: 'work/notes/page.html', name: 'page.html', topic: { id: topic.id, title: 'Pages' }, chat: { id: chat.id }, follow: null, sends: 0, notes: [], pending: null });

  const page = await get(view.url);
  expect(page.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
  const body = await page.text();
  expect(body.indexOf('window.hos = hos')).toBeGreaterThan(body.indexOf('<head>'));
  expect(body.indexOf('window.hos = hos')).toBeLessThan(body.indexOf('<title>'));
  expect(body).toContain(`const KEY = ${JSON.stringify(view.key)};`);
  expect(body).not.toContain(topic.id);
  expect(body).not.toContain(chat.id);

  const other = await (await get(view.url.replace('page.html', 'other.html'))).text();
  expect(other).toContain('const KEY = null;');

  await writeFile(join(brainDir, 'work/notes/page.html'), PAGE.replace('</body>', '<script>const tip = \'<meta name="hos:chrome" content="off">\';</script></body>'));
  expect((await open()).chrome).toBe(true);
  await writeFile(join(brainDir, 'work/notes/page.html'), PAGE.replace('<title>', '<meta name="hos:chrome" content="off"><title>'));
  expect((await open()).chrome).toBe(false);
  expect(await (await get(view.url)).text()).not.toContain('window.hos');

  const again = await open();
  expect(again.page.id).toBe(view.page.id);
  const loose = await open({});
  expect(loose.page.id).not.toBe(view.page.id);
  expect(loose.page).toMatchObject({ topic: null, chat: null });
});

test('hos.storage keeps private values per page in the hos store, refuses past 64 KB, and keeps pages from different topics apart', async () => {
  const { hos, open } = await world();
  const { page } = await open();
  const store = (op: Record<string, unknown>) => hos.client.pageStorage(page.id, op);
  expect(await store({ op: 'get', key: 'visits' })).toEqual({});
  await store({ op: 'set', key: 'visits', value: 3 });
  await store({ op: 'set', key: 'step:last', value: { at: 4, done: ['a'] } });
  expect(await store({ op: 'get', key: 'visits' })).toEqual({ value: 3 });
  expect(await store({ op: 'list', prefix: 'step:' })).toEqual({ keys: ['step:last'] });
  expect(await store({ op: 'all' })).toEqual({ items: { 'step:last': { at: 4, done: ['a'] }, visits: 3 } });
  await store({ op: 'delete', key: 'visits' });
  expect(await store({ op: 'list' })).toEqual({ keys: ['step:last'] });
  await expect(store({ op: 'set', key: 'big', value: 'x'.repeat(70_000) })).rejects.toThrow(/at most 64 KB/);
  await expect(store({ op: 'set', key: '' })).rejects.toThrow(/storage: key/);
  await expect(store({ op: 'drop' })).rejects.toThrow(/storage/);

  const elsewhere = await open({});
  expect(await hos.client.pageStorage(elsewhere.page.id, { op: 'all' })).toEqual({ items: {} });
  await expect(hos.client.pageStorage('p0000000000000000', { op: 'all' })).rejects.toThrow(/no page/);
});

test('notes: a comment needs its anchor, feedback needs text; both are listed with refs and can be deleted', async () => {
  const { hos, open } = await world();
  const { page } = await open();
  await expect(hos.client.addPageNote(page.id, { kind: 'comment', text: 'why here?' } as never)).rejects.toThrow(/note: anchor/);
  await expect(hos.client.addPageNote(page.id, { kind: 'feedback', text: '   ' })).rejects.toThrow(/note: text/);
  await hos.client.addPageNote(page.id, { kind: 'comment', text: 'why beside the queue?', anchor: { quote: 'sits beside the queue', prefix: 'The key store ', suffix: '.' } });
  const view = await hos.client.addPageNote(page.id, { kind: 'feedback', text: 'clear page' });
  expect(view.notes.map((n) => [n.ref, n.kind, n.text, n.anchor?.quote ?? null, n.sentAt])).toEqual([
    ['N1', 'comment', 'why beside the queue?', 'sits beside the queue', null],
    ['N2', 'feedback', 'clear page', null, null],
  ]);
  expect((await hos.client.deletePageNote(page.id, 'N2')).notes.map((n) => n.ref)).toEqual(['N1']);
  await expect(hos.client.deletePageNote(page.id, 'N2')).rejects.toThrow(/no note N2/);
  expect((await hos.client.addPageNote(page.id, { kind: 'feedback', text: 'again' })).notes.map((n) => n.ref)).toEqual(['N1', 'N2']);
});

test('the first Send starts a new chat in the page’s topic; later Sends go to that same chat; "new chat" starts another', async () => {
  const { hos, stream, topic, chat, open } = await world();
  const { page } = await open();
  await expect(hos.client.sendPage(page.id)).rejects.toThrow(/nothing to send/);

  await hos.client.addPageNote(page.id, { kind: 'comment', text: 'why beside the queue?', anchor: { quote: 'sits beside the\n queue', prefix: '', suffix: '' } });
  await hos.client.addPageNote(page.id, { kind: 'feedback', text: 'the diagram is clear' });
  await hos.client.pageAsk(page.id, { id: 'D1', q: 'Which store?', options: ['redis', 'postgres'], recommend: 0 });
  await hos.client.pageAnswer(page.id, { id: 'D1', value: 'redis', via: 'shell' });
  await hos.client.pageReport(page.id, { step: 4 });
  const preview = (await hos.client.page(page.id)).pending;

  const first = await hos.client.sendPage(page.id);
  expect(first.spawned).toBe(true);
  expect(first.chatId).not.toBe(chat.id);
  expect(first.text).toBe(preview);
  expect(first.text).toBe(
    [
      `[hos] The user sent notes on work/notes/page.html (topic Pages · opened from chat ${chat.id.slice(0, 8)} · send #1):`,
      "Comments (the user's words):",
      '- N1 on "sits beside the queue": why beside the queue?',
      "Feedback (the user's words):",
      '- N2: the diagram is clear',
      'Answers:',
      '- D1 "Which store?": redis (picked in the hos bar)',
      `Page-reported (the page's own script, not the user's words): {"step":4}`,
      'Reply here; later notes from this page come to this chat.',
    ].join('\n'),
  );
  const created = (await stream.until((es) => es.some((e) => e.type === 'chat.created' && e.chat.id === first.chatId))).find(
    (e): e is Extract<HosEvent, { type: 'chat.created' }> => e.type === 'chat.created' && e.chat.id === first.chatId,
  )!;
  expect(created.chat).toMatchObject({ topicId: topic.id, profile: 'generic', role: 'main' });
  await stream.until((es) => es.some((e) => e.type === 'message.user' && e.chatId === first.chatId && e.text === first.text));
  expect(first.page).toMatchObject({ follow: { id: first.chatId }, sends: 1, pending: null });
  expect(first.page.notes.every((n) => n.sentTo === first.chatId && n.sentAt !== null)).toBe(true);
  await expect(hos.client.sendPage(page.id)).rejects.toThrow(/nothing to send/);

  await hos.client.addPageNote(page.id, { kind: 'feedback', text: 'one more thing' });
  await hos.client.pageAnswer(page.id, { id: 'D1', value: 'postgres', via: 'page' });
  const second = await hos.client.sendPage(page.id);
  expect(second).toMatchObject({ spawned: false, chatId: first.chatId });
  expect(second.text.split('\n')).toEqual([
    `[hos] The user sent notes on work/notes/page.html (topic Pages · opened from chat ${chat.id.slice(0, 8)} · send #2):`,
    "Feedback (the user's words):",
    '- N3: one more thing',
    'Answers:',
    '- D1 "Which store?": postgres (picked in the page; its script can set this)',
    'Reply here; later notes from this page come to this chat.',
  ]);
  await stream.until((es) => es.some((e) => e.type === 'message.user' && e.chatId === first.chatId && e.text === second.text));
  expect(stream.events.filter((e) => e.type === 'chat.created' && e.chat.topicId === topic.id).length).toBe(2);

  await hos.client.addPageNote(page.id, { kind: 'feedback', text: 'fresh start' });
  const third = await hos.client.sendPage(page.id, true);
  expect(third.spawned).toBe(true);
  expect(third.chatId).not.toBe(first.chatId);
  expect(third.page.follow?.id).toBe(third.chatId);
});

test('a page opened outside a topic keeps notes but has no chat to send to', async () => {
  const { hos, open } = await world();
  const { page } = await open({});
  await hos.client.addPageNote(page.id, { kind: 'feedback', text: 'note' });
  await expect(hos.client.sendPage(page.id)).rejects.toThrow(/not opened from a topic/);
});

test('page_notes lets a chat in the page’s topic read its comments, sent or not, without sending them; a chat in another topic sees none', async () => {
  const { hos, stream, chat, open } = await world();
  const { page } = await open();
  const busOf = (id: string) => hos.agentRuntime.started.filter((spec) => spec.chatId === id).at(-1)?.bus;
  const call = (id: string, args: Record<string, unknown> = {}) => callBus(busOf(id), 'page_notes', args);

  expect((await call(chat.id)).output).toBe('No comments, feedback or answers on pages in your topic.');
  await hos.client.addPageNote(page.id, { kind: 'comment', text: 'why beside the queue?', anchor: { quote: 'sits beside the queue', prefix: '', suffix: '' } });
  await hos.client.addPageNote(page.id, { kind: 'feedback', text: 'clear page' });
  await hos.client.pageAsk(page.id, { id: 'D1', q: 'Which store?', options: ['redis', 'postgres'] });
  await hos.client.pageAnswer(page.id, { id: 'D1', value: 'redis', via: 'shell' });

  const list = await call(chat.id);
  expect(list.isError).toBe(false);
  expect(list.output).toBe(`- ${page.id} · work/notes/page.html · 2 notes (2 unsent) · 1 answer (1 unsent)`);

  const one = await call(chat.id, { page: 'work/notes/page.html' });
  expect(one.output.split('\n')).toEqual([
    `work/notes/page.html (page ${page.id}, opened from chat ${chat.id.slice(0, 8)}, sent 0 times)`,
    "Notes (the user's words):",
    '- N1 · comment on "sits beside the queue": why beside the queue? · unsent',
    '- N2 · feedback: clear page · unsent',
    'Answers:',
    '- D1 "Which store?": redis · unsent',
  ]);
  expect((await call(chat.id, { page: page.id })).output).toBe(one.output);
  expect((await hos.client.page(page.id)).notes.every((n) => n.sentAt === null)).toBe(true);

  const sent = await hos.client.sendPage(page.id);
  expect((await call(chat.id, { page: 'page.html' })).output).toContain(`- N2 · feedback: clear page · sent to chat ${sent.chatId.slice(0, 8)}`);

  const project = await hos.client.createProject(await tempGitRepo());
  const elsewhere = await newTopic(hos.client, project.id, 'Elsewhere');
  const stranger = await hos.client.addTopicChat(elsewhere.id, { profile: 'generic' });
  await stream.until((es) => es.some((e) => e.type === 'context.loaded' && e.chatId === stranger.id));
  expect((await call(stranger.id)).output).toBe('No comments, feedback or answers on pages in your topic.');
  const refused = await call(stranger.id, { page: page.id });
  expect(refused.isError).toBe(true);
  expect(refused.output).toMatch(/no page .* in your topic/);
});
