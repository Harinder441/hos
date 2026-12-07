import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { OpenCode } from '@opencode/client';
import type { TranscriptEntry } from '../../api/types.js';
import type { AgentChatSpec, AgentRuntime, AgentSession, AgentSink } from '../../adapters/agent-runtime.js';
import { GEMINI_MODELS, keyMissing, providerOf, type ProviderKeys } from '../../adapters/provider-keys.js';
import { HosError } from '../../core.js';
import { memoryFiles } from '../acp/runtime.js';
import { gateTool } from '../gate.js';
import type { KeyProxy, ProxyLease } from '../key-proxy.js';
import { canonicalTool, HOS_MCP_SERVER, permissionRequest, type OpenCodePermissionAsked } from './tools.js';

export const OPENCODE_VERSION = '2.4.1';
export const OPENCODE_MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  ...GEMINI_MODELS,
];
export const OPENCODE_DEFAULT_MODEL = 'claude-sonnet-5-5';
export const OPENCODE_DUMMY_KEY = 'hos-proxy-dummy';

const READY_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const CONTEXT_OPEN = '<hos-context>';
const CONTEXT_CLOSE = '</hos-context>';
const BASE_ENV = ['PATH', 'HOME', 'SHELL', 'LANG', 'USER', 'TMPDIR'];
const DENIED_ACTIONS = ['execute', 'generate_image', 'generate_video', 'automation_*', 'opencode_worktree_*', 'opencode_worktree_remove', 'opencode_session_move'];

type Client = ReturnType<typeof OpenCode.make>;
type Event = { type: string; data?: Record<string, any> };
type Outcome = { ok: boolean; message?: string };

export function opencodeBinary(): string {
  const pkg = createRequire(import.meta.url).resolve('@opencode/cli/package.json');
  return join(dirname(pkg), 'bin', 'opencode.exe');
}

export interface OpenCodeRuntimeOptions {
  keys: ProviderKeys;
  dataDir: string;
  proxy: KeyProxy;
  binary?: string;
  onDispose?: () => void;
}

interface Server {
  child: ChildProcess;
  client: Client;
  exited: Promise<string>;
}

export class OpenCodeAgentRuntime implements AgentRuntime {
  readonly agent = 'opencode';
  readonly keys: ProviderKeys;
  private readonly root: string;
  private readonly proxy: KeyProxy;
  private readonly binary: string;
  private readonly onDispose: (() => void) | undefined;
  private readonly live = new Map<string, { server: Server; sessionId: string }>();

  constructor(options: OpenCodeRuntimeOptions) {
    this.keys = options.keys;
    this.root = join(options.dataDir, 'opencode');
    this.proxy = options.proxy;
    this.binary = options.binary ?? opencodeBinary();
    this.onDispose = options.onDispose;
    this.reapOrphans();
  }

  async start(spec: AgentChatSpec, sink: AgentSink): Promise<AgentSession> {
    const model = spec.model ?? OPENCODE_DEFAULT_MODEL;
    if (!OPENCODE_MODELS.some((m) => m.id === model)) throw new Error(`OpenCode has no model ${model}; pick one of ${OPENCODE_MODELS.map((m) => m.id).join(', ')}`);
    const provider = providerOf(model);
    if (!(await this.keys.status())[provider]) throw new HosError(409, keyMissing(provider));
    const lease = await this.proxy.register(spec.chatId);
    const chatDir = join(this.root, safe(spec.chatId));
    let server: Server | undefined;
    try {
      server = await this.spawnServer(chatDir, this.config(spec, chatDir, model, lease));
      const sessionId = await openSession(server.client, spec, model);
      writeFileSync(join(chatDir, 'session'), sessionId);
      await server.client.session.environment({ sessionID: sessionId, variables: shellEnv(spec.env) });
      this.live.set(sessionId, { server, sessionId });
      const memory = [...(await memoryFiles(spec.cwd, ['AGENTS.md'])), ...(spec.brainDir && spec.brainDir !== spec.cwd ? await memoryFiles(spec.brainDir, ['AGENTS.md']) : [])];
      sink.event({ type: 'context.loaded', memoryFiles: memory, skills: [] });
      return this.session(server, sessionId, spec, sink, model, () => {
        lease.revoke();
        this.live.delete(sessionId);
      });
    } catch (error) {
      lease.revoke();
      if (server) await this.kill(server);
      throw error;
    }
  }

  async transcript(nativeId: string): Promise<TranscriptEntry[]> {
    const live = this.live.get(nativeId);
    if (live) return readTranscript(live.server.client, nativeId);
    const chatDir = this.chatDirOf(nativeId);
    if (!chatDir) return [];
    const server = await this.spawnServer(chatDir, { update: 'disable', snapshots: false, lsp: false, formatter: false }).catch(() => undefined);
    if (!server) return [];
    try {
      return await readTranscript(server.client, nativeId);
    } catch {
      return [];
    } finally {
      await this.kill(server);
    }
  }

  async terminalCommand(): Promise<string[]> {
    throw new Error('Take over is off for OpenCode in v1');
  }

  dispose(): void {
    for (const { server } of this.live.values()) {
      killGroup(server.child, 'SIGKILL');
      this.forget(server.child.pid);
    }
    this.live.clear();
    this.onDispose?.();
  }

  private config(spec: AgentChatSpec, chatDir: string, model: string, lease: ProxyLease): Record<string, unknown> {
    mkdirSync(chatDir, { recursive: true });
    const instructions: string[] = [];
    if (spec.profileAppend) {
      const file = join(chatDir, 'hos-profile.md');
      writeFileSync(file, spec.profileAppend);
      instructions.push(file);
    }
    if (spec.brainDir && spec.brainDir !== spec.cwd && existsSync(join(spec.brainDir, 'AGENTS.md'))) instructions.push(join(spec.brainDir, 'AGENTS.md'));
    const servers: Record<string, unknown> = {};
    if (spec.bus) servers[HOS_MCP_SERVER] = { type: 'remote', url: spec.bus.url, oauth: false, codemode: false, headers: { Authorization: `Bearer ${spec.bus.token}` } };
    for (const extra of spec.mcpServers ?? []) servers[extra.name] = { type: 'remote', url: extra.url, oauth: false, codemode: false, headers: extra.headers };
    const skills = spec.allowSkills
      ? [{ action: 'skill.use', resource: '*', effect: 'deny' }, ...spec.allowSkills.map((name) => ({ action: 'skill.use', resource: name, effect: 'allow' }))]
      : [{ action: 'skill.use', resource: '*', effect: 'deny' }];
    return {
      model: `${providerOf(model)}/${model}`,
      update: 'disable',
      snapshots: false,
      lsp: false,
      formatter: false,
      instructions,
      providers: {
        anthropic: { settings: { baseURL: `${lease.baseUrl}/v1`, apiKey: OPENCODE_DUMMY_KEY } },
        google: { settings: { baseURL: `${lease.googleUrl}/v1beta`, apiKey: OPENCODE_DUMMY_KEY } },
      },
      mcp: { servers },
      policies: [...skills, ...DENIED_ACTIONS.map((tool) => ({ action: 'tool.use', resource: tool, effect: 'deny' }))],
      permissions: [
        { action: '*', resource: '*', effect: 'ask' },
        { action: 'external_directory', resource: '*', effect: 'allow' },
        ...DENIED_ACTIONS.map((action) => ({ action, resource: '*', effect: 'deny' })),
      ],
    };
  }

  private async spawnServer(chatDir: string, config: Record<string, unknown>): Promise<Server> {
    const password = randomBytes(18).toString('hex');
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? chatDir,
      XDG_DATA_HOME: join(chatDir, 'data'),
      XDG_STATE_HOME: join(chatDir, 'state'),
      XDG_CACHE_HOME: join(this.root, 'cache'),
      XDG_CONFIG_HOME: join(this.root, 'config'),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_SERVER_PASSWORD: password,
    };
    mkdirSync(chatDir, { recursive: true });
    const child = spawn(this.binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: chatDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    this.remember(child.pid, chatDir);
    const exited = new Promise<string>((resolve) => {
      child.once('exit', (code, signal) => resolve(`OpenCode server exited (${code ?? signal})`));
      child.once('error', (error) => resolve(`OpenCode server failed to start: ${error.message}`));
    });
    let output = '';
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`OpenCode server did not start within ${READY_MS} ms`)), READY_MS);
      const read = (chunk: Buffer) => {
        output = (output + String(chunk)).slice(-4000);
        const found = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
        if (found) {
          clearTimeout(timer);
          resolve(Number(found[1]));
        }
      };
      child.stdout!.on('data', read);
      child.stderr!.on('data', read);
      void exited.then((why) => {
        clearTimeout(timer);
        reject(new Error(why));
      });
    });
    child.stdout!.removeAllListeners('data').resume();
    child.stderr!.removeAllListeners('data').resume();
    const client = OpenCode.make({ baseUrl: `http://127.0.0.1:${port}`, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } });
    return { child, client, exited };
  }

  private session(server: Server, sessionId: string, spec: AgentChatSpec, sink: AgentSink, model: string, release: () => void): AgentSession {
    const { client } = server;
    const servers = [HOS_MCP_SERVER, ...(spec.mcpServers ?? []).map((s) => s.name)];
    const names = new Map<string, string>();
    const calls = new Map<string, { id: string; name?: string; input: unknown }>();
    const answers = new Map<string, Record<string, string>>();
    const children = new Map<string, { toolUseId: string; tools: number; started: number }>();
    const subagentCalls: string[] = [];
    const controller = new AbortController();
    const queue: string[] = [];
    let waiter: ((outcome: Outcome) => void) | undefined;
    let running = false;
    let stopped = false;
    let contextTokens = 0;
    const ours = (id: unknown) => id === sessionId || children.has(String(id));

    const gate = async (asked: OpenCodePermissionAsked) => {
      const request = permissionRequest(asked, calls.get(asked.source?.id ?? ''), servers);
      const result = await gateTool(sink, request).catch((error: unknown) => ({ allow: false as const, reason: `hos could not decide: ${error instanceof Error ? error.message : String(error)}` }));
      if (result.allow && result.answers) answers.set(asked.sessionID, result.answers);
      await client.permission
        .reply(result.allow ? { sessionID: asked.sessionID, requestID: asked.id, decision: 'once' } : { sessionID: asked.sessionID, requestID: asked.id, decision: 'reject', message: result.reason })
        .catch(() => undefined);
    };

    const answerForm = async (form: { id: string; sessionID: string; fields: Array<{ key: string; title?: string }> }) => {
      const given = answers.get(form.sessionID);
      answers.delete(form.sessionID);
      if (!given) return void (await client.session.form.cancel({ sessionID: form.sessionID, formID: form.id, message: 'hos had no answers for this form' }).catch(() => undefined));
      const values = Object.values(given);
      const answer = Object.fromEntries(form.fields.map((field, i) => [field.key, given[field.title ?? ''] ?? given[field.key] ?? values[i] ?? '']));
      await client.session.form.reply({ sessionID: form.sessionID, formID: form.id, answer }).catch(() => undefined);
    };

    const onEvent = (event: Event) => {
      const data = event.data ?? {};
      if (event.type === 'permission.asked' && ours(data.sessionID)) return void gate(data as OpenCodePermissionAsked);
      if (event.type === 'form.created' && ours(data.form?.sessionID)) return void answerForm(data.form);
      if (event.type === 'session.created' && data.parentID && ours(data.parentID)) {
        const toolUseId = subagentCalls.shift() ?? String(data.sessionID);
        children.set(String(data.sessionID), { toolUseId, tools: 0, started: Date.now() });
        const call = calls.get(toolUseId)?.input as Record<string, unknown> | undefined;
        sink.event({ type: 'subagent.started', toolUseId, description: String(data.title ?? call?.description ?? 'subagent'), agentType: data.agent ? String(data.agent) : null, depth: 1, prompt: String(call?.prompt ?? '') });
        return;
      }
      const child = children.get(String(data.sessionID));
      if (child) {
        if (event.type === 'session.tool.called') {
          child.tools += 1;
          sink.event({ type: 'subagent.progress', toolUseId: child.toolUseId, tokens: 0, tools: child.tools, durationMs: Date.now() - child.started, lastTool: names.get(String(data.id)) ?? null });
        }
        if (event.type === 'session.tool.input.started') names.set(String(data.id), String(data.name));
        if (event.type === 'session.tool.called') calls.set(String(data.id), { id: String(data.id), name: names.get(String(data.id)), input: data.input });
        if (event.type === 'session.execution.succeeded' || event.type === 'session.execution.failed') {
          sink.event({ type: 'subagent.finished', toolUseId: child.toolUseId, status: event.type === 'session.execution.succeeded' ? 'completed' : 'failed', summary: '', tools: child.tools, durationMs: Date.now() - child.started });
        }
        return;
      }
      if (data.sessionID !== sessionId) return;
      switch (event.type) {
        case 'session.text.delta':
          return sink.event({ type: 'message.delta', messageId: `${data.assistantMessageID}:${data.ordinal ?? 0}`, text: String(data.delta ?? '') });
        case 'session.text.ended':
          return sink.event({ type: 'message.completed', messageId: `${data.assistantMessageID}:${data.ordinal ?? 0}`, text: String(data.text ?? '') });
        case 'session.reasoning.delta':
          return sink.event({ type: 'thinking.delta', thinkingId: `${data.assistantMessageID}:r${data.ordinal ?? 0}`, text: String(data.delta ?? '') });
        case 'session.reasoning.ended':
          return sink.event({ type: 'thinking.completed', thinkingId: `${data.assistantMessageID}:r${data.ordinal ?? 0}`, text: String(data.text ?? '') });
        case 'session.tool.input.started':
          return void names.set(String(data.id), String(data.name));
        case 'session.tool.called': {
          const id = String(data.id);
          const name = names.get(id) ?? '';
          calls.set(id, { id, name, input: data.input });
          if (name === 'subagent') subagentCalls.push(id);
          const tool = canonicalTool(name, data.input, servers);
          return sink.event({ type: 'tool.started', toolUseId: id, name: tool.name, input: tool.input });
        }
        case 'session.tool.success':
          return sink.event({ type: 'tool.completed', toolUseId: String(data.id), output: contentText(data.content), isError: failedExit(data.metadata) });
        case 'session.tool.failed':
          return sink.event({ type: 'tool.completed', toolUseId: String(data.id), output: String(data.error?.message ?? data.error?.type ?? 'tool failed'), isError: true });
        case 'session.step.ended': {
          const t = data.tokens ?? {};
          const cacheRead = Number(t.cache?.read ?? 0);
          const cacheCreation = Number(t.cache?.write ?? 0);
          contextTokens = Number(t.input ?? 0) + cacheRead + cacheCreation + Number(t.output ?? 0);
          return sink.event({ type: 'tokens.used', model, input: Number(t.input ?? 0), output: Number(t.output ?? 0), cacheRead, cacheCreation });
        }
        case 'session.compaction.ended':
          return sink.event({ type: 'context.compacted' });
        case 'session.compaction.failed':
          return sink.event({ type: 'warning', message: `OpenCode compaction failed: ${data.error?.message ?? 'unknown error'}` });
        case 'session.retry.scheduled':
          return sink.event({ type: 'warning', message: 'OpenCode is retrying the model request' });
        case 'session.execution.succeeded':
          return waiter?.({ ok: true });
        case 'session.execution.failed':
          return waiter?.({ ok: false, message: String(data.error?.message ?? 'OpenCode turn failed') });
        case 'session.execution.interrupted':
          return waiter?.({ ok: true });
      }
    };

    void (async () => {
      try {
        for await (const event of client.event.subscribe({ signal: controller.signal })) onEvent(event as Event);
      } catch {}
    })();

    void server.exited.then((why) => {
      if (stopped) return;
      waiter?.({ ok: false, message: why });
      if (!running) sink.event({ type: 'error', message: why });
    });

    const turn = async (text: string) => {
      sink.event({ type: 'turn.started' });
      const context = sink.beforeTurn();
      let prompt = context ? `${CONTEXT_OPEN}\n${context}\n${CONTEXT_CLOSE}\n\n${text}` : text;
      for (;;) {
        const outcome = new Promise<Outcome>((resolve) => (waiter = resolve));
        try {
          await client.session.prompt({ sessionID: sessionId, text: prompt });
        } catch (error) {
          waiter = undefined;
          sink.event({ type: 'error', message: error instanceof Error ? error.message : String(error) });
          break;
        }
        const result = await outcome;
        waiter = undefined;
        if (!result.ok) {
          if (!stopped) sink.event({ type: 'error', message: result.message ?? 'OpenCode turn failed' });
          break;
        }
        const reason = sink.beforeStop();
        if (!reason || stopped) break;
        prompt = reason;
      }
      if (contextTokens) sink.event({ type: 'context.usage', tokens: contextTokens });
      sink.event({ type: 'turn.completed' });
    };

    const pump = async () => {
      if (running) return;
      running = true;
      try {
        while (queue.length && !stopped) await turn(queue.shift()!);
      } finally {
        running = false;
      }
    };

    return {
      nativeId: sessionId,
      send(text) {
        queue.push(text);
        void pump();
      },
      stop: async () => {
        stopped = true;
        release();
        controller.abort();
        waiter?.({ ok: true });
        await this.kill(server);
      },
    };
  }

  private async kill(server: Server): Promise<void> {
    killGroup(server.child, 'SIGTERM');
    const done = await Promise.race([server.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), KILL_GRACE_MS))]);
    if (!done) killGroup(server.child, 'SIGKILL');
    this.forget(server.child.pid);
  }

  private chatDirOf(nativeId: string): string | undefined {
    if (!existsSync(this.root)) return undefined;
    for (const name of readdirSync(this.root)) {
      const file = join(this.root, name, 'session');
      if (existsSync(file) && readFileSync(file, 'utf8').trim() === nativeId) return join(this.root, name);
    }
    return undefined;
  }

  private pidsFile(): string {
    return join(this.root, 'pids.json');
  }

  private pids(): Record<string, string> {
    try {
      return JSON.parse(readFileSync(this.pidsFile(), 'utf8')) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private remember(pid: number | undefined, chatDir: string): void {
    if (!pid) return;
    mkdirSync(this.root, { recursive: true });
    writeFileSync(this.pidsFile(), JSON.stringify({ ...this.pids(), [pid]: chatDir }));
  }

  private forget(pid: number | undefined): void {
    if (!pid) return;
    const pids = this.pids();
    delete pids[pid];
    if (existsSync(this.root)) writeFileSync(this.pidsFile(), JSON.stringify(pids));
  }

  // A daemon that died without stop() leaves its servers running; they are found by the pid file and their XDG dir.
  private reapOrphans(): void {
    const pids = this.pids();
    for (const [pid, chatDir] of Object.entries(pids)) {
      if (commandLineEnv(Number(pid)).includes(join(chatDir, 'data'))) {
        try {
          process.kill(-Number(pid), 'SIGKILL');
        } catch {}
      }
    }
    if (Object.keys(pids).length && existsSync(this.root)) writeFileSync(this.pidsFile(), '{}');
  }
}

async function openSession(client: Client, spec: AgentChatSpec, model: string): Promise<string> {
  if (spec.resume) {
    const found = await client.session.get({ sessionID: spec.resume }).catch(() => undefined);
    if (found?.id) return found.id;
  }
  const created = await client.session.create({ location: { directory: spec.cwd }, model: { providerID: providerOf(model), id: model } });
  return created.id;
}

async function readTranscript(client: Client, sessionId: string): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await client.message.list(cursor ? { sessionID: sessionId, cursor } : { sessionID: sessionId, order: 'asc', limit: 200 });
    for (const message of result.data as Array<Record<string, any>>) {
      if (message.type === 'user') {
        const text = stripContext(String(message.text ?? ''));
        if (text) entries.push({ kind: 'user', text });
      }
      if (message.type !== 'assistant') continue;
      for (const part of (message.content ?? []) as Array<Record<string, any>>) {
        if (part.type === 'text' && part.text) entries.push({ kind: 'assistant', text: String(part.text) });
        if (part.type !== 'tool') continue;
        const tool = canonicalTool(String(part.name), part.state?.input);
        entries.push({ kind: 'tool_use', toolUseId: String(part.id), name: tool.name, input: tool.input });
        if (part.state?.status === 'completed') entries.push({ kind: 'tool_result', toolUseId: String(part.id), output: contentText(part.state.content), isError: failedExit(part.state.metadata) });
        if (part.state?.status === 'error') entries.push({ kind: 'tool_result', toolUseId: String(part.id), output: String(part.state.error?.message ?? 'tool failed'), isError: true });
      }
    }
    cursor = result.cursor?.next ?? undefined;
    if (!cursor) break;
  }
  return entries;
}

// session.environment replaces the shell's whole env, so the daemon's PATH goes with it, as Pi's bash tool gets it.
function shellEnv(env: Record<string, string>): Record<string, string> {
  const base = Object.fromEntries(BASE_ENV.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])));
  return { ...base, ...env };
}

function failedExit(metadata: Record<string, unknown> | undefined): boolean {
  return Number(metadata?.exit ?? 0) !== 0;
}

function contentText(content: unknown): string {
  return Array.isArray(content) ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('') : '';
}

function stripContext(text: string): string {
  const end = text.indexOf(CONTEXT_CLOSE);
  return (text.startsWith(CONTEXT_OPEN) && end >= 0 ? text.slice(end + CONTEXT_CLOSE.length) : text).trim();
}

function safe(chatId: string): string {
  return chatId.replace(/[^A-Za-z0-9_-]/g, '_');
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

function commandLineEnv(pid: number): string {
  try {
    return execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}
