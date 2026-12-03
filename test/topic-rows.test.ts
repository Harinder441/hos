import { expect, test, vi } from 'vitest';
import type { Chat, Topic } from '../src/api/types.js';
import { chatHeads, topicRow, topicRows, topicTabs } from '../web/src/model/topics.js';
import { initialState, lineageChats, openInbox, type State, type TimelineItem } from '../web/src/state.js';

vi.mock('../web/src/lib.js', () => ({ client: {} }));

const topic = (id: string): Topic =>
  ({ id, title: id, naming: false, state: 'active', workspaceIds: [], createdAt: 0, lastActivityAt: 1, lastSeenAt: 1 }) as unknown as Topic;
const chat = (id: string, topicId: string, extra: Partial<Chat> = {}): Chat =>
  ({ id, topicId, lineageId: id, generation: 1, createdAt: 0, state: 'idle', role: 'main', title: null, naming: false, createdBy: 'human', ...extra }) as unknown as Chat;
const said = (id: string, at: number, role: 'user' | 'assistant' = 'assistant'): TimelineItem => ({ kind: 'message', id, role, text: id, done: true, at });

function build(topics: Topic[], chats: Chat[], timeline: Record<string, TimelineItem[]>): State {
  return {
    ...initialState,
    topics: Object.fromEntries(topics.map((t) => [t.id, t])),
    chats: Object.fromEntries(chats.map((c) => [c.id, c])),
    timeline,
  };
}

test('topic rows and chat tabs follow the newest generation of each lineage and its latest message', () => {
  const state = build(
    [topic('t1'), topic('t2')],
    [chat('a', 't1'), chat('a2', 't1', { lineageId: 'a', generation: 2, state: 'running' }), chat('b', 't1', { createdAt: 5 }), chat('c', 't2')],
    { a: [said('a-ask', 10, 'user')], a2: [said('a2-reply', 30)], b: [said('b-ask', 20, 'user')], c: [said('c-ask', 1, 'user')] },
  );
  expect(lineageChats(state, state.chats.a!).map((c) => c.id)).toEqual(['a', 'a2']);
  expect(topicTabs(state, 't1').map(({ chatId, title, lastAt, sign }) => ({ chatId, title, lastAt, sign }))).toEqual([
    { chatId: 'a2', title: 'a-ask', lastAt: 30, sign: 'running' },
    { chatId: 'b', title: 'b-ask', lastAt: 20, sign: 'idle' },
  ]);
  expect(topicRow(state, 't1')).toMatchObject({ lastChatId: 'a2', sign: 'running' });
  expect(topicRows(state).map((row) => row.id)).toEqual(['t1', 't2']);
  expect(chatHeads(state).map((head) => head.chatId).sort()).toEqual(['a2', 'b', 'c']);

  const later = { ...state, timeline: { ...state.timeline, b: [...state.timeline.b!, said('b-reply', 40)] } };
  expect(topicRow(later, 't1')?.lastChatId).toBe('b');
  expect(topicTabs(later, 't1').find((tab) => tab.chatId === 'b')?.lastAt).toBe(40);
});

test('the sidebar rows, chat tabs and link targets of a large hos stay quick to work out on every render', () => {
  const topics = Array.from({ length: 30 }, (_, i) => topic(`t${i}`));
  const chats = Array.from({ length: 1200 }, (_, i) => chat(`c${i}`, i < 600 ? 't0' : `t${i % 30}`, { createdAt: i }));
  const timeline = Object.fromEntries(chats.map((c, i) => [c.id, Array.from({ length: 20 }, (_, j) => said(`${c.id}-${j}`, i * 100 + j, j ? 'assistant' : 'user'))]));
  const state = build(topics, chats, timeline);
  const started = performance.now();
  for (let render = 0; render < 3; render++) {
    const next = { ...state, lastSeq: render };
    topicRows(next);
    topicRows(next);
    topicTabs(next, 't0');
    chatHeads(next);
  }
  expect(performance.now() - started).toBeLessThan(1500);
});

test('the open approvals of a large hos are worked out once per change, not on every render', () => {
  const chats = Array.from({ length: 1200 }, (_, i) => chat(`c${i}`, `t${i % 30}`));
  const ask = (id: string, decided: boolean): TimelineItem => ({ kind: 'approval', id, tool: 'Bash', input: 'ls', actionClass: null, reason: 'asks', createdAt: 1, ...(decided ? { decision: 'approve' as const } : {}) });
  const timeline = Object.fromEntries(chats.map((c, i) => [c.id, [...Array.from({ length: 200 }, (_, j) => said(`${c.id}-${j}`, j)), ask(`${c.id}-ask`, i % 100 !== 0)]]));
  const state = build([], chats, timeline);
  const first = openInbox(state);
  expect(first.map((item) => item.id)).toEqual(Array.from({ length: 12 }, (_, i) => `c${i * 100}-ask`));
  const started = performance.now();
  for (let render = 0; render < 200; render++) expect(openInbox({ ...state, lastSeq: render })).toBe(first);
  expect(performance.now() - started).toBeLessThan(50);
  const decided = { ...state, timeline: { ...timeline, c0: timeline.c0!.map((item) => (item.kind === 'approval' ? { ...item, decision: 'approve' as const } : item)) } };
  expect(openInbox(decided)).toHaveLength(11);
});
