import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { deniedText, type AgentChatSpec, type AgentSession, type AgentSink, type PermissionDecision, type PermissionRequest } from '../src/adapters/agent-runtime.js';
import { FakeClock } from '../src/fakes/fake-clock.js';
import { ScriptedAgentRuntime } from '../src/fakes/scripted-agent-runtime.js';
import { gateTool, type GateResult } from '../src/harnesses/gate.js';
import { canonicalTool } from '../src/harnesses/pi/tools.js';
import { permissionRequest } from '../src/harnesses/opencode/tools.js';
import { cleanupAll, collect, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

interface SinkPlan {
  refuse?: string;
  beforeTool?: string;
  needsDecision?: boolean;
  decision?: PermissionDecision;
}

function plannedSink(plan: SinkPlan): { sink: AgentSink; calls: string[] } {
  const calls: string[] = [];
  const sink: AgentSink = {
    event: () => {},
    refuse: () => (calls.push('refuse'), plan.refuse),
    beforeTool: async () => (calls.push('beforeTool'), plan.beforeTool),
    needsDecision: () => (calls.push('needsDecision'), plan.needsDecision ?? false),
    permission: async () => (calls.push('permission'), plan.decision ?? 'approve'),
    beforeTurn: () => undefined,
    beforeStop: () => undefined,
    beforeCompact: () => undefined,
  };
  return { sink, calls };
}

const request: PermissionRequest = { toolUseId: 'toolu_1', tool: 'Write', input: { file_path: '/tmp/x.txt', content: 'hi' } };

const CASES: Array<[string, SinkPlan, GateResult, string[]]> = [
  ['handoff refusal from refuse', { refuse: 'Refused by hos: this chat is handing off.' }, { allow: false, reason: 'Refused by hos: this chat is handing off.' }, ['refuse']],
  ['write-scope refusal from beforeTool', { beforeTool: 'Refused by hos: /tmp/x.txt is outside.' }, { allow: false, reason: 'Refused by hos: /tmp/x.txt is outside.' }, ['refuse', 'beforeTool']],
  ['needsDecision false allows without asking', { needsDecision: false }, { allow: true }, ['refuse', 'beforeTool', 'needsDecision']],
  ['permission deny with a reason', { needsDecision: true, decision: { deny: 'Not that file.' } }, { allow: false, reason: 'Not that file.' }, ['refuse', 'beforeTool', 'needsDecision', 'permission']],
  ['plain permission deny uses the owner denial text', { needsDecision: true, decision: 'deny' }, { allow: false, reason: deniedText() }, ['refuse', 'beforeTool', 'needsDecision', 'permission']],
  ['permission approve', { needsDecision: true, decision: 'approve' }, { allow: true }, ['refuse', 'beforeTool', 'needsDecision', 'permission']],
  ['answers allow and carry the answers', { needsDecision: true, decision: { answers: { q: 'yes' } } }, { allow: true, answers: { q: 'yes' } }, ['refuse', 'beforeTool', 'needsDecision', 'permission']],
];

test.each(CASES)('gateTool runs refuse → beforeTool → needsDecision → permission like the Claude runtime: %s', async (_name, plan, expected, order) => {
  const { sink, calls } = plannedSink(plan);
  expect(await gateTool(sink, request)).toEqual(expected);
  expect(calls).toEqual(order);
});

class SinkCapture extends ScriptedAgentRuntime {
  readonly sinks: AgentSink[] = [];

  override async start(spec: AgentChatSpec, sink: AgentSink): Promise<AgentSession> {
    this.sinks.push(sink);
    return super.start(spec, sink);
  }
}

test("a Pi write outside a work_dir profile's folder is refused by hos's real write-scope check once canonicalTool maps path to file_path", async () => {
  const brainDir = await tempDir('hos-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  await mkdir(join(brainDir, 'profiles', 'scoped'), { recursive: true });
  await writeFile(join(brainDir, 'profiles', 'scoped', 'PROFILE.md'), '---\ndescription: writes only in its work folder\nwrite_scope: work_dir\n---\nscoped body.\n');
  const agentRuntime = new SinkCapture(new FakeClock());
  const hos = await startTestDaemon({ agentRuntime, brainDir });
  const project = await hos.client.createProject(await tempGitRepo());
  const topic = await newTopic(hos.client, project.id, 'gate');
  const events = collect(hos.client);
  const chat = await hos.client.addTopicChat(topic.id, { profile: 'scoped' });
  await events.until((es) => es.some((e) => e.type === 'context.loaded' && e.chatId === chat.id));
  const sink = agentRuntime.sinks.at(-1)!;
  const outside = join(await tempDir('hos-outside-'), 'notes.txt');
  const native = { path: outside, content: 'hi' };

  const mapped = canonicalTool('write', native)!;
  expect(mapped).toEqual({ name: 'Write', input: { file_path: outside, content: 'hi' } });
  const refused = await gateTool(sink, { toolUseId: 'toolu_pi_1', tool: mapped.name, input: mapped.input });
  expect(refused).toMatchObject({ allow: false, reason: expect.stringContaining(`${outside} is outside`) });

  expect(await sink.beforeTool({ toolUseId: 'toolu_pi_2', tool: 'write', input: native })).toBeUndefined();

  const unknownEdit = permissionRequest({ id: 'per_1', sessionID: 'ses_1', action: 'edit', resources: [outside], source: { type: 'tool', id: 'toolu_oc_1' } }, { id: 'toolu_oc_1', name: 'mystery_patch', input: { patchText: '@@' } });
  expect(await gateTool(sink, unknownEdit)).toMatchObject({ allow: false, reason: expect.stringContaining(`${outside} is outside`) });
});
