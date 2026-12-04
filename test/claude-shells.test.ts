import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import type { AgentEvent, AgentSink } from '../src/adapters/agent-runtime.js';
import { ClaudeAgentRuntime } from '../src/adapters/claude-agent-runtime.js';
import { cleanupAll, tempDir } from './harness.js';
import { until } from './helpers.js';

afterEach(cleanupAll);

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/bin/fake-claude.mjs', import.meta.url));

const sink: AgentSink = {
  event: () => {},
  permission: async () => 'allow',
  beforeTurn: () => undefined,
  needsDecision: () => false,
  beforeTool: async () => undefined,
  refuse: () => undefined,
  beforeStop: () => undefined,
  beforeCompact: () => undefined,
} as unknown as AgentSink;

const meta = { uuid: '00000000-0000-4000-8000-000000000000', session_id: 'shell-session' };
const started = (task: string, toolUseId: string, description: string, backgrounded: boolean) => ({
  type: 'system',
  subtype: 'task_started',
  task_id: task,
  tool_use_id: toolUseId,
  description,
  task_type: 'local_bash',
  is_backgrounded: backgrounded,
  ...meta,
});
const updated = (task: string, patch: Record<string, unknown>) => ({ type: 'system', subtype: 'task_updated', task_id: task, patch, ...meta });
const result = (toolUseId: string, text: string) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }] },
  parent_tool_use_id: null,
  ...meta,
});

test('a backgrounded Claude shell is reported with its tool call, output file and how it ended; a foreground one is not', async () => {
  const dir = await tempDir('hos-claude-shells-');
  const reply = join(dir, 'reply.json');
  writeFileSync(
    reply,
    JSON.stringify([
      started('b1', 'toolu_1', 'Wait for the pipeline', true),
      result('toolu_1', 'Command running in background with ID: b1. Output is being written to: /tmp/out/b1.output'),
      updated('b1', { status: 'failed', error: 'exit 1' }),
      started('b2', 'toolu_2', 'Run the suite', false),
      updated('b2', { is_backgrounded: true }),
      result('toolu_2', 'Command was manually backgrounded by user with ID: b2. Output is being written to: /tmp/out/b2.output'),
      { type: 'system', subtype: 'task_notification', task_id: 'b2', tool_use_id: 'toolu_2', status: 'completed', output_file: '/tmp/out/b2.output', summary: 'exit code 0', ...meta },
      started('b3', 'toolu_3', 'List files', false),
      result('toolu_3', 'README.md'),
      updated('b3', { status: 'completed' }),
      started('b4', 'toolu_4', 'Tail the log', true),
      result('toolu_4', 'Command running in background with ID: b4. Output is being written to: /tmp/out/b4.output'),
      updated('b4', { status: 'killed' }),
    ]),
  );
  const events: AgentEvent[] = [];
  const runtime = new ClaudeAgentRuntime({ executable: FAKE_CLAUDE });
  const session = await runtime.start(
    { chatId: 'c1', cwd: dir, extraDirs: [], env: { FAKE_CLAUDE_LOG: join(dir, 'claude.log'), FAKE_CLAUDE_REPLY: reply }, compactAt: 100_000 },
    { ...sink, event: (event) => events.push(event) },
  );
  session.send('go');
  await until(
    () => events.filter((event) => event.type === 'tool.completed').length,
    (count) => count === 4,
  );
  await session.stop();

  expect(events.filter((event) => event.type.startsWith('shell.'))).toEqual([
    { type: 'shell.started', taskId: 'b1', description: 'Wait for the pipeline', toolUseId: 'toolu_1', outputFile: '/tmp/out/b1.output' },
    { type: 'shell.finished', taskId: 'b1', status: 'failed', summary: 'exit 1' },
    { type: 'shell.started', taskId: 'b2', description: 'Run the suite', toolUseId: 'toolu_2', outputFile: '/tmp/out/b2.output' },
    { type: 'shell.finished', taskId: 'b2', status: 'completed', summary: 'exit code 0' },
    { type: 'shell.started', taskId: 'b4', description: 'Tail the log', toolUseId: 'toolu_4', outputFile: '/tmp/out/b4.output' },
    { type: 'shell.finished', taskId: 'b4', status: 'killed' },
  ]);
  const at = (match: (event: AgentEvent) => boolean) => events.findIndex(match);
  expect(at((e) => e.type === 'shell.started' && e.taskId === 'b1')).toBeLessThan(at((e) => e.type === 'tool.completed' && e.toolUseId === 'toolu_1'));
});
