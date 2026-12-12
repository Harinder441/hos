import { afterEach, expect, test } from 'vitest';
import type { HosEvent } from '../src/api/types.js';
import type { AgentScript } from '../src/fakes/scripted-agent-runtime.js';
import { cleanupAll, cleanupLater, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

const BROWSER_CALLS = [
  { tool: 'Skill', input: { skill: 'playwright' }, output: 'skill loaded' },
  { tool: 'Bash', input: { command: 'HOS_ALLOW_CHROME=1 playwright-cli attach --extension=chrome --session=pw-1' }, output: 'attached' },
  { tool: 'Bash', input: { command: 'pw() { HOS_ALLOW_CHROME=1 playwright-cli -s=pw-1 "$@"; }; pw snapshot' }, output: 'snapshot' },
  { tool: 'Bash', input: { command: 'cd /tmp && npx -y @playwright/cli@latest open' }, output: 'opened' },
  { tool: 'Bash', input: { command: 'for p in a b; do playwright-cli goto $p; done' }, output: 'looped' },
  { tool: 'Bash', input: { command: 'if true; then playwright-cli open; fi' }, output: 'opened' },
  { tool: 'Bash', input: { command: 'out=$(playwright-cli snapshot)' }, output: 'captured' },
  { tool: 'Bash', input: { command: 'env FOO=1 timeout 30 nohup playwright-cli open' }, output: 'opened' },
  { tool: 'Bash', input: { command: 'bash -c "playwright-cli open"' }, output: 'opened' },
  { tool: 'Bash', input: { command: '~/.local/bin/playwright-cli open' }, output: 'opened' },
  { tool: 'Bash', input: { command: 'npx chrome-devtools-mcp' }, output: 'started' },
  { tool: 'mcp__claude-in-chrome__navigate', input: { url: 'https://example.com' }, output: 'navigated' },
  { tool: 'mcp__plugin_web_playwright__browser_click', input: {}, output: 'clicked' },
];
const OTHER_CALLS = [
  { tool: 'Bash', input: { command: 'npx playwright test e2e/smoke.spec.ts' }, output: 'tests ran' },
  { tool: 'Bash', input: { command: 'grep -rn chromium-headless . && echo my-playwright-cli-notes' }, output: 'searched' },
  { tool: 'Grep', input: { pattern: 'playwright-cli' }, output: 'grepped' },
  { tool: 'Read', input: { file_path: 'README.md' }, output: 'read' },
];
const LATE_CALL = { afterMs: 5_000, tool: 'Bash', input: { command: 'playwright-cli -s=pw-1 click "Create offer"' }, output: 'clicked' };

const script: AgentScript = (input) => (input === 'browse' ? [...BROWSER_CALLS, ...OTHER_CALLS, LATE_CALL, { delta: 'Done.' }] : [{ delta: 'ok' }]);

async function browserDaemon() {
  const hos = await startTestDaemon({ script, brainDir: await tempGitRepo() });
  const approve = hos.client.subscribe((event) => {
    if (event.type === 'approval.requested') void hos.client.decideApproval(event.approvalId, 'approve').catch(() => {});
  });
  cleanupLater(async () => approve.close());
  const project = await hos.client.createProject(await tempGitRepo('main', await tempDir('hos-browser-')));
  const topic = await newTopic(hos.client, project.id, 'browser');
  return { hos, topic };
}

const results = (events: HosEvent[], chatId: string) => {
  const names = new Map<string, string>();
  const out: Array<{ tool: string; output: string; refused: boolean }> = [];
  for (const e of events) {
    if (e.type === 'tool.started' && e.chatId === chatId) names.set(e.toolUseId, e.name);
    if (e.type === 'tool.completed' && e.chatId === chatId && names.has(e.toolUseId)) {
      out.push({ tool: names.get(e.toolUseId)!, output: e.output, refused: e.output.startsWith('[hos] Refused: Browser is off') });
    }
  }
  return out;
};

test('with Browser off hos refuses the playwright skill, playwright-cli and Chrome tools, even with the chrome-guard override, and lets other calls run', async () => {
  const { hos, topic } = await browserDaemon();
  const chat = await hos.client.addTopicChat(topic.id);
  expect(chat.chrome).toBe(false);
  const stream = collect(hos.client);

  await hos.client.sendMessage(chat.id, 'browse');
  await stream.until((es) => results(es, chat.id).length === BROWSER_CALLS.length + OTHER_CALLS.length);
  const seen = results(stream.events, chat.id);
  expect(seen.slice(0, BROWSER_CALLS.length).map((r) => r.refused)).toEqual(BROWSER_CALLS.map(() => true));
  expect(seen[0]!.output).toContain('can turn Browser on in this chat');
  expect(seen.slice(BROWSER_CALLS.length).map((r) => [r.refused, r.output])).toEqual(OTHER_CALLS.map((c) => [false, c.output]));
});

test('flipping Browser on mid-turn lets the next browser call run with no restart, and off refuses it again', async () => {
  const { hos, topic } = await browserDaemon();
  const chat = await hos.client.addTopicChat(topic.id);
  const stream = collect(hos.client);
  const started = hos.agentRuntime.started.length;

  await hos.client.sendMessage(chat.id, 'browse');
  await stream.until((es) => results(es, chat.id).length === BROWSER_CALLS.length + OTHER_CALLS.length);
  expect((await hos.client.setChatPick(chat.id, { browser: true })).chrome).toBe(true);
  await hos.clock.advance(5_000);
  await stream.until((es) => results(es, chat.id).length === BROWSER_CALLS.length + OTHER_CALLS.length + 1);
  expect(results(stream.events, chat.id).at(-1)).toEqual({ tool: 'Bash', output: 'clicked', refused: false });
  expect(hos.agentRuntime.started.length).toBe(started);
  expect(stream.events.some((e) => e.type === 'chat.browser' && e.chatId === chat.id && e.on)).toBe(true);
  expect((await hos.client.snapshot()).state.chats[chat.id]!.chrome).toBe(true);
  await stream.until((es) => es.some((e) => e.type === 'message.completed' && e.chatId === chat.id));

  await hos.client.setChatPick(chat.id, { browser: false });
  const before = results(stream.events, chat.id).length;
  await hos.client.sendMessage(chat.id, 'browse');
  await stream.until((es) => results(es, chat.id).length === before + BROWSER_CALLS.length + OTHER_CALLS.length);
  expect(results(stream.events, chat.id).slice(before, before + BROWSER_CALLS.length).every((r) => r.refused)).toBe(true);
});

test('browser must be true or false on the pick, and a new chat starts with Browser on only when the pick asks', async () => {
  const { hos, topic } = await browserDaemon();
  const chat = await hos.client.addTopicChat(topic.id);
  await expect(hos.client.setChatPick(chat.id, { browser: 'yes' as never })).rejects.toThrow(/browser must be true or false/);
  expect((await hos.client.addTopicChat(topic.id, { chrome: true })).chrome).toBe(true);
});
