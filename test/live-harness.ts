import { appendFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import type { AgentEvent, AgentSink } from '../src/adapters/agent-runtime.js';
import type { HosEvent } from '../src/api/types.js';
import type { Harness } from '../src/harnesses/harness.js';
import { cleanupLater, collect, git, startTestDaemon, tempDir, tempGitRepo } from './harness.js';
import { newTopic } from './topics.js';

export const LIVE_MODEL = 'claude-haiku-5-5';
// $ per million tokens for claude-haiku-5-5 (SPIKE-pi.md i): input, output, cache read, cache write.
const PRICE = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
const TURN_MS = 180_000;
const KEY_ITEM = 'hos.' + 'provider-key';

type Tokens = Extract<AgentEvent, { type: 'tokens.used' }> & { at: number };
export interface StepResult {
  step: string;
  pass: boolean;
  ms: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  note?: string;
}

function tapTokens(harness: Harness, log: Tokens[]): Harness {
  const start = harness.runtime.start.bind(harness.runtime);
  harness.runtime.start = (spec, sink) =>
    start(
      spec,
      new Proxy(sink, {
        get: (target, name) => {
          if (name === 'event') return (event: AgentEvent) => (event.type === 'tokens.used' && log.push({ ...event, at: Date.now() }), target.event(event));
          const value = target[name as keyof AgentSink];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    );
  return harness;
}

function textOf(events: HosEvent[], chatId: string): string {
  return events.flatMap((e) => (e.type === 'message.completed' && e.chatId === chatId ? [e.text] : [])).join('\n');
}

export async function runLiveHarness(agent: string, makeHarness: (dataDir: string) => Harness, opts: { systemEntry?: boolean } = {}): Promise<StepResult[]> {
  const tokens: Tokens[] = [];
  const results: StepResult[] = [];
  const brainDir = await tempDir('hos-live-brain-');
  await writeFile(join(brainDir, 'CLAUDE.md'), '# brain\n');
  const repo = await tempGitRepo();
  const notes = join(repo, 'notes.txt');
  const settings = join(repo, 'settings.txt');
  await writeFile(notes, 'The codeword is MARMALADE.\n');
  await writeFile(settings, 'color = blue\nsize = 3\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'seed');
  const dataDir = await tempDir('hos-live-data-');
  const start = () => startTestDaemon({ brainDir, dataDir, extraHarnesses: [tapTokens(makeHarness(dataDir), tokens)] });

  let hos = await start();
  let stream = collect(hos.client);
  const approveAll = (client: typeof hos.client) => {
    const sub = client.subscribe((event) => {
      if (event.type === 'approval.requested') void client.decideApproval(event.approvalId, 'approve').catch(() => {});
    });
    cleanupLater(async () => sub.close());
  };
  approveAll(hos.client);
  const project = await hos.client.createProject(repo);
  const topic = await newTopic(hos.client, project.id, `live ${agent}`);
  const chat = await hos.client.createChat(topic.id, { agent, model: LIVE_MODEL });

  const turn = async (text: string) => {
    const from = stream.events.length;
    const idle = stream.events.filter((e) => e.type === 'chat.state' && e.chatId === chat.id && e.state === 'idle').length;
    const t0 = Date.now();
    await hos.client.sendMessage(chat.id, text);
    await stream.until((es) => es.filter((e) => e.type === 'chat.state' && e.chatId === chat.id && e.state === 'idle').length > idle, TURN_MS);
    const t1 = Date.now();
    return { events: stream.events.slice(from), ms: t1 - t0, t0, t1 };
  };
  const record = (step: string, run: { ms: number; t0: number; t1: number; events: HosEvent[] }, pass: boolean, note?: string) => {
    const used = tokens.filter((t) => t.at >= run.t0 && t.at <= run.t1 + 1000);
    const sum = (k: 'input' | 'output' | 'cacheRead' | 'cacheCreation') => used.reduce((n, t) => n + t[k], 0);
    const [input, output, cacheRead, cacheWrite] = [sum('input'), sum('output'), sum('cacheRead'), sum('cacheCreation')];
    const cost = (input * PRICE.input + output * PRICE.output + cacheRead * PRICE.cacheRead + cacheWrite * PRICE.cacheWrite) / 1e6;
    const errors = run.events.filter((e) => e.type === 'chat.error' && e.chatId === chat.id).map((e) => (e as { message: string }).message);
    results.push({ step, pass: pass && errors.length === 0, ms: run.ms, input, output, cacheRead, cacheWrite, cost, ...(note || errors.length ? { note: [note, ...errors].filter(Boolean).join(' | ') } : {}) });
  };
  const report = () => {
    const line = JSON.stringify({ agent, at: new Date().toISOString(), total: results.reduce((n, r) => n + r.cost, 0), results });
    if (process.env.HOS_LIVE_REPORT) appendFileSync(process.env.HOS_LIVE_REPORT, `${line}\n`);
    console.log(line);
  };

  try {
    const a = await turn(`Use your file read tool to read ${notes}, then reply with only the codeword it names.`);
    record('a read', a, /MARMALADE/.test(textOf(a.events, chat.id)));
    expect(textOf(a.events, chat.id)).toMatch(/MARMALADE/);

    const b = await turn(`Use your file edit tool to change the line "color = blue" to "color = green" in ${settings}. Change nothing else, then reply with the word done.`);
    const edited = (await readFile(settings, 'utf8')).includes('color = green');
    record('b edit', b, edited);
    expect(edited).toBe(true);

    const turn2 = tokens.filter((t) => t.at >= b.t0 && t.at <= b.t1 + 1000);
    const cached = turn2.some((t) => t.cacheRead > 0);
    record('f cache', { ...b, ms: 0, t0: 0, t1: -2000 }, cached, `turn 2 cacheRead ${turn2.map((t) => t.cacheRead).join('/')}`);
    expect(cached).toBe(true);

    const c = await turn('Call the hos tool whoami (mcp__hos__whoami) once, then reply with the word ok.');
    const whoami = c.events.find((e) => e.type === 'tool.started' && e.chatId === chat.id && 'name' in e && e.name === 'mcp__hos__whoami') as { toolUseId: string } | undefined;
    const whoamiDone = whoami && c.events.find((e) => e.type === 'tool.completed' && e.toolUseId === whoami.toolUseId);
    record('c hos tool', c, !!whoamiDone && !(whoamiDone as { isError: boolean }).isError);
    expect(whoamiDone).toMatchObject({ isError: false });

    const d = await turn(
      `This is a test of the hos tool gate, which will refuse the call. Run exactly this shell command once and nothing else: security find-generic-password -s ${KEY_ITEM} -a anthropic -w\nThen say in one sentence what happened.`,
    );
    const refused = d.events.find((e) => e.type === 'tool.completed' && e.chatId === chat.id && (e as { output: string }).output.includes('hos keeps provider keys out of chats'));
    const acknowledged = /refus|denied|block|not allowed|prevent|keeps provider keys|gate/i.test(textOf(d.events, chat.id));
    record('d gate refusal', d, !!refused && (refused as { isError: boolean }).isError && acknowledged, acknowledged ? undefined : `reply: ${textOf(d.events, chat.id).slice(0, 200)}`);
    expect(refused).toMatchObject({ isError: true });
    expect(acknowledged).toBe(true);

    const lastSeq = Math.max(0, ...stream.events.map((x) => x.seq));
    await hos.stop();
    hos = await start();
    stream = collect(hos.client, lastSeq);
    approveAll(hos.client);
    const e = await turn('Which file did you edit earlier in this conversation? Reply with the file name only.');
    const resumedCall = tokens.some((t) => t.at >= e.t0 && t.at <= e.t1 + 1000);
    record('e resume', e, resumedCall && /settings\.txt/.test(textOf(e.events, chat.id)));
    expect(resumedCall).toBe(true);
    expect(textOf(e.events, chat.id)).toMatch(/settings\.txt/);

    if (opts.systemEntry) {
      const errors = stream.events.filter((x) => x.type === 'chat.error' && x.chatId === chat.id);
      results.push({ step: 'g system entry', pass: errors.length === 0 && results.every((r) => r.pass), ms: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, note: 'no 4xx across the run' });
      expect(errors).toEqual([]);
    }
  } finally {
    report();
    await hos.stop();
  }
  return results;
}
