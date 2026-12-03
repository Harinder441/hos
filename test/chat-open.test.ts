import Database from 'better-sqlite3';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { applyEvents, initialState } from '../src/api/state.js';
import type { EventBody, HosEvent } from '../src/api/types.js';
import { cleanupAll, startTestDaemon, tempGitRepo } from './harness.js';

afterEach(cleanupAll);

async function chatWithEvents(make: (chatId: string) => EventBody[]) {
  const brainDir = await tempGitRepo();
  const hos = await startTestDaemon({ brainDir });
  const topic = await hos.client.createTopic({ title: 'Open' });
  const chat = await hos.client.addTopicChat(topic.id);
  await hos.stop();
  const seed = (bodies: EventBody[]) => {
    const db = new Database(join(hos.dataDir, 'hos.db'));
    const insert = db.prepare('INSERT INTO events (ts, type, chat_id, body) VALUES (?, ?, ?, ?)');
    db.transaction(() => {
      for (const [i, body] of bodies.entries()) insert.run(1_800_000_000_000 + i, body.type, 'chatId' in body ? body.chatId : null, JSON.stringify(body));
    })();
    const rows = db.prepare('SELECT seq, ts, body FROM events WHERE chat_id = ? ORDER BY seq').all(chat.id) as Array<{ seq: number; ts: number; body: string }>;
    db.close();
    return rows.map((row): HosEvent => ({ ...(JSON.parse(row.body) as EventBody), seq: row.seq, ts: row.ts }));
  };
  const events = seed(make(chat.id));
  const open = () => startTestDaemon({ brainDir, dataDir: hos.dataDir, passkeyOf: hos.dataDir });
  return { chatId: chat.id, events, seed, open };
}

test('an ended chat opened from its events shows the same timeline the live fold builds, item for item', async () => {
  const other = 'other-chat';
  const { chatId, events, open } = await chatWithEvents((chatId) => [
    { type: 'message.user', chatId, messageId: 'u1', text: 'hello' },
    { type: 'thinking.delta', chatId, thinkingId: 'th', text: 'think ' },
    { type: 'message.delta', chatId: other, messageId: 'th', text: 'same id in another chat' },
    { type: 'thinking.delta', chatId, thinkingId: 'th', text: 'more' },
    { type: 'thinking.completed', chatId, thinkingId: 'th', text: 'think more' },
    { type: 'tool.started', chatId, toolUseId: 't1', name: 'Read', input: '{}', parentToolUseId: 'p' },
    { type: 'tool.completed', chatId, toolUseId: 'unknown', output: 'skipped', isError: false },
    { type: 'tool.completed', chatId, toolUseId: 't1', output: 'ok', isError: false },
    { type: 'approval.requested', chatId, approvalId: 'a1', tool: 'Bash', title: 'Run it', input: 'ls', actionClass: null, reason: 'asks', outcome: 'ask' },
    { type: 'approval.resolved', chatId, approvalId: 'a1', decision: 'approve' },
    { type: 'approval.resolved', chatId, approvalId: 'missing', decision: 'deny' },
    { type: 'approval.policy', chatId, approvalId: 'a2', tool: 'Edit', actionClass: null, decision: 'approve', reason: 'policy' },
    { type: 'bus.call', chatId, tool: 'spawn', input: '{}', outcome: 'ok', tokens: 12, message: 'spawned' },
    { type: 'message.delta', chatId, messageId: 'm1', text: 'part ' },
    { type: 'message.delta', chatId, messageId: 'm1', text: 'two' },
    { type: 'message.completed', chatId, messageId: 'm1', text: 'part two' },
    { type: 'message.delta', chatId, messageId: 'm1', text: ' and after' },
    { type: 'chat.error', chatId, message: 'boom' },
    { type: 'chat.restarted', chatId },
    { type: 'context.refresh_requested', chatId },
    { type: 'context.refresh_failed', chatId, problems: ['a', 'b'] },
    { type: 'context.refreshed', chatId },
    { type: 'context.compacted', chatId, blocked: true },
    { type: 'handoff.requested', chatId, tokens: 1, dir: '/tmp/h' },
    { type: 'handoff.rejected', chatId, path: '/tmp/h/x.md', problems: ['short'], final: true },
    { type: 'workspace.picked', topicId: 't', chatId, workspaceId: 'w-unknown', created: false, repo: 'repo', branch: null, setup: 'pending', rule: 'r' },
    { type: 'chat.links', chatId, lineageId: chatId, links: [], note: 'Linked' },
    { type: 'message.user', chatId, messageId: 'u1', text: 'hello again, same id' },
  ] as unknown as EventBody[]);
  const hos = await open();
  const expected = applyEvents(initialState, events).timeline[chatId] ?? [];
  expect(expected.length).toBeGreaterThan(15);
  expect(await hos.client.chatTimeline(chatId)).toEqual(expected);
});

test('opening a chat costs time linear in its own events and stays flat when the rest of hos grows tenfold', async () => {
  const turns = 6000;
  const background = (chats: number, each: number, from: number) =>
    Array.from({ length: chats * each }, (_, i): EventBody => ({ type: 'message.user', chatId: `bg-${from + (i % chats)}`, messageId: `bg-${from}-${i}`, text: 'noise' }));
  const { chatId, seed, open } = await chatWithEvents((chatId) => [
    ...background(20, 100, 0),
    ...Array.from({ length: turns }, (_, i): EventBody[] => [
      { type: 'message.user', chatId, messageId: `m${i}`, text: 'ask' },
      { type: 'tool.started', chatId, toolUseId: `t${i}`, name: 'Read', input: '{}' },
      { type: 'tool.completed', chatId, toolUseId: `t${i}`, output: 'ok', isError: false },
    ]).flat(),
  ]);
  const timed = async () => {
    const hos = await open();
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      expect(await hos.client.chatTimeline(chatId)).toHaveLength(turns * 2);
      best = Math.min(best, performance.now() - started);
    }
    await hos.stop();
    return best;
  };
  const small = await timed();
  expect(small).toBeLessThan(1500);
  seed(background(200, 100, 20));
  const large = await timed();
  expect(large).toBeLessThan(small * 2 + 100);
}, 60_000);
