import { appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { AgentScript } from '../src/fakes/scripted-agent-runtime.js';
import { cleanupAll, collect, git, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

afterEach(cleanupAll);

async function trade(writeScratch: boolean): Promise<string[]> {
  const brainDir = await tempGitRepo();
  const repo = await tempGitRepo('main', await tempDir('hos-parent-'));
  let scratch = '';
  const script: AgentScript = (input) => {
    const n = Number(/ping (\d+)/.exec(input)?.[1]);
    const to = /\[from chat (\w{8}) /.exec(input)?.[1] ?? /to (\w{8})/.exec(input)?.[1];
    if (Number.isNaN(n) || n >= 8 || !to) return [{ delta: 'ok' }];
    if (writeScratch) {
      mkdirSync(scratch, { recursive: true });
      appendFileSync(join(scratch, 'runs.jsonl'), `${n}\n`);
    }
    return [{ bus: 'send', args: { to, text: `ping ${n + 1}` } }, { delta: 'sent' }];
  };
  const hos = await startTestDaemon({ brainDir, script });
  const project = await hos.client.createProject(repo);
  const topic = await newTopic(hos.client, project.id, 'deploys');
  scratch = join(brainDir, '.context', 'topics', topic.statusTopic, 'scratch');
  const tester = await hos.client.createChat(topic.id);
  const engineer = await hos.client.addTopicChat(topic.id);
  const stream = collect(hos.client);
  await hos.client.sendMessage(tester.id, `ping 0 to ${engineer.id.slice(0, 8)}`);
  const sends = (es: Awaited<ReturnType<typeof stream.until>>) => es.flatMap((e) => (e.type === 'bus.call' && e.tool === 'send' ? [e.outcome] : []));
  return sends(await stream.until((es) => sends(es).length === 8 || sends(es).includes('refused')));
}

test('a scratch write between round-trips counts as progress, so the pair is not frozen (S342)', async () => {
  expect(await trade(true)).toEqual(Array(8).fill('ok'));
});

test('a commit in a chat’s own sub-worktree between round-trips counts as a diff change, so the pair is not frozen', async () => {
  const brainDir = await tempGitRepo();
  const repo = await tempGitRepo('main', await tempDir('hos-parent-'));
  const script: AgentScript = (input, _history, turn) => {
    if (input.includes('start the helper')) {
      return [{ bus: 'spawn', args: { role: 'worker', intent: 'helper', prompt: 'ping 0', own_worktree: true, client_request_id: 'req-1' } }, { delta: 'spawned' }];
    }
    const n = Number(/ping (\d+)/.exec(input)?.[1]);
    const to = /\[from chat (\w{8}) /.exec(input)?.[1] ?? /chat (\w{8}) \(main\) spawned/.exec(input)?.[1];
    if (Number.isNaN(n) || n >= 8 || !to) return [{ delta: 'ok' }];
    if (![repo, realpathSync(repo)].includes(turn.cwd) && !turn.cwd.startsWith(brainDir)) {
      appendFileSync(join(turn.cwd, 'runs.txt'), `${n}\n`);
      git(turn.cwd, 'add', 'runs.txt');
      git(turn.cwd, 'commit', '-qm', `run ${n}`);
    }
    return [{ bus: 'send', args: { to, text: `ping ${n + 1}` } }, { delta: 'sent' }];
  };
  const hos = await startTestDaemon({ brainDir, script });
  const project = await hos.client.createProject(repo);
  const topic = await newTopic(hos.client, project.id, 'deploys');
  const lead = await hos.client.createChat(topic.id);
  const stream = collect(hos.client);
  await hos.client.sendMessage(lead.id, 'start the helper');
  const sends = (es: Awaited<ReturnType<typeof stream.until>>) => es.flatMap((e) => (e.type === 'bus.call' && e.tool === 'send' ? [e.outcome] : []));
  expect(sends(await stream.until((es) => sends(es).length === 8 || sends(es).includes('refused')))).toEqual(Array(8).fill('ok'));
});

test('three round-trips with no change at all still freeze the pair', async () => {
  expect(await trade(false)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'refused']);
});
