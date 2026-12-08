import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  AgentSession as PiSession,
  AgentSessionEvent,
  ExtensionFactory,
  ExtensionUIContext,
  McpExtensionOptions,
  McpServerEntry,
  ModelRuntime,
  SessionManager,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { TranscriptEntry } from '../../api/types.js';
import type { AgentChatSpec, AgentRuntime, AgentSession, AgentSink } from '../../adapters/agent-runtime.js';
import { ANTHROPIC_KEY_MISSING, keyMissing, providerOf, type ProviderKeys } from '../../adapters/provider-keys.js';
import { HosError } from '../../core.js';
import { memoryFiles } from '../acp/runtime.js';
import { gateTool } from '../gate.js';
import { canonicalTool } from './tools.js';

export const PI_DEFAULT_MODEL = 'claude-sonnet-5-5';
export const PI_KEY_MISSING = ANTHROPIC_KEY_MISSING;
export const PI_NO_TAKEOVER = 'Take over is off for Pi in v1';
const HOS_SERVER = 'hos';
const CONTEXT_OPEN = '<hos-context>';
const CONTEXT_CLOSE = '</hos-context>';
const STOP_BLOCK = 'hos-stop-block';
const PI_TOOLS = ['+grep', '+find', '+ls'];
const BASE_ENV = ['PATH', 'HOME', 'SHELL', 'LANG', 'USER', 'TMPDIR'];
const LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const PI_NAMES: Record<string, string> = { Bash: 'bash', Read: 'read', Write: 'write', Edit: 'edit', Grep: 'grep', Glob: 'find', LS: 'ls' };

const NODE_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

type Sdk = typeof import('@earendil-works/pi-coding-agent') & {
  InMemoryCredentialStore: typeof import('@earendil-works/pi-ai').InMemoryCredentialStore;
  mcpCredentials(): NonNullable<McpExtensionOptions['credentials']>;
};
let sdk: Promise<Sdk> | undefined;

// Pi's index loads npm undici, which swaps Node's global fetch dispatcher for its own on import; every other fetch in the daemon (web push included) must keep Node's.
export function loadPi(): Promise<Sdk> {
  sdk ??= (async () => {
    await fetch('data:,').catch(() => undefined);
    const slot = globalThis as unknown as Record<symbol, unknown>;
    const node = slot[NODE_DISPATCHER];
    const [pi, ai] = await Promise.all([import('@earendil-works/pi-coding-agent'), import('@earendil-works/pi-ai')]);
    // Pi 1.7.0 exports neither the MCP OAuth store nor its backends, and the default store lives in ~/.pi/agent.
    const dist = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
    const [oauth, auth] = await Promise.all([import(pathToFileURL(join(dist, 'extensions', 'mcp', 'oauth.js')).href), import(pathToFileURL(join(dist, 'core', 'auth-storage.js')).href)]);
    if (node !== undefined) slot[NODE_DISPATCHER] = node;
    return { ...pi, InMemoryCredentialStore: ai.InMemoryCredentialStore, mcpCredentials: () => new oauth.McpOAuthCredentialStore(new auth.InMemoryAuthStorageBackend()) };
  })();
  return sdk;
}

type Message = { role?: string; content?: unknown; toolCallId?: string; isError?: boolean };
type Block = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown };

export interface PiRuntimeOptions {
  keys: ProviderKeys;
  dataDir: string;
  baseUrl?: string | (() => Promise<string>);
  onDispose?: () => unknown;
}

export class PiAgentRuntime implements AgentRuntime {
  readonly agent = 'pi';
  private shared: Promise<ModelRuntime> | undefined;
  private readonly files = new Map<string, string>();

  constructor(private readonly options: PiRuntimeOptions) {}

  dispose(): void {
    void Promise.resolve(this.options.onDispose?.()).catch(() => undefined);
  }

  private get agentDir(): string {
    return join(this.options.dataDir, 'pi', 'agent');
  }

  private get sessionDir(): string {
    return join(this.options.dataDir, 'pi-sessions');
  }

  private models(): Promise<ModelRuntime> {
    this.shared ??= (async () => {
      const { ModelRuntime, InMemoryCredentialStore } = await loadPi();
      const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
      const { baseUrl } = this.options;
      if (baseUrl) runtime.registerProvider('anthropic', { baseUrl: typeof baseUrl === 'string' ? baseUrl : await baseUrl() });
      return runtime;
    })().catch((error: unknown) => {
      this.shared = undefined;
      throw error;
    });
    return this.shared;
  }

  async start(spec: AgentChatSpec, sink: AgentSink): Promise<AgentSession> {
    const modelId = spec.model ?? PI_DEFAULT_MODEL;
    const provider = providerOf(modelId);
    const key = await this.options.keys.get(provider);
    if (!key) throw new HosError(409, keyMissing(provider));
    const runtime = await this.models();
    const { createAgentSession, createBashToolDefinition, DefaultResourceLoader, SettingsManager } = await loadPi();
    await runtime.setRuntimeApiKey(provider, key);
    const model = runtime.getModel(provider, modelId);
    if (!model) throw new HosError(400, `Pi has no model ${provider}/${modelId}`);
    await mkdir(this.agentDir, { recursive: true, mode: 0o700 });
    await mkdir(this.sessionDir, { recursive: true, mode: 0o700 });

    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off' });
    const env = chatEnv(spec.env);
    const resourceLoader = new DefaultResourceLoader({
      cwd: spec.cwd,
      agentDir: this.agentDir,
      settingsManager,
      extensionFactories: [await this.mcp(spec), hosExtension(spec, sink)],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await resourceLoader.reload();
    const sessionManager = await this.sessionManager(spec);
    const { session } = await createAgentSession({
      cwd: spec.cwd,
      agentDir: this.agentDir,
      model,
      ...(spec.effort && LEVELS.has(spec.effort) ? { thinkingLevel: spec.effort } : {}),
      modelRuntime: runtime,
      resourceLoader,
      sessionManager,
      settingsManager,
      tools: PI_TOOLS,
      excludeTools: (spec.hideTools ?? []).flatMap((name) => (name.startsWith('mcp__') ? [name] : PI_NAMES[name] ? [PI_NAMES[name]!] : [])),
      customTools: [createBashToolDefinition(spec.cwd, { exposeSessionEnvironment: false, spawnHook: (context) => ({ ...context, env: { ...env } }) }) as unknown as ToolDefinition],
    });
    await session.bindExtensions({
      uiContext: quietUi((message, type) => {
        if (type === 'warning' || type === 'error') sink.event({ type: 'warning', message: `Pi: ${message}` });
      }),
      onError: (error) => sink.event({ type: 'warning', message: `Pi extension ${error.extensionPath}: ${error.error}` }),
    });
    if (session.sessionFile) this.files.set(session.sessionId, session.sessionFile);
    sink.event({ type: 'context.loaded', memoryFiles: await memoryFiles(spec.cwd, ['AGENTS.md']), skills: [] });
    return piSession(session, sink);
  }

  async transcript(nativeId: string, cwd: string): Promise<TranscriptEntry[]> {
    const file = this.files.get(nativeId) ?? (await this.find(nativeId, cwd));
    if (!file) return [];
    const { SessionManager } = await loadPi();
    const messages = SessionManager.open(file, this.sessionDir).buildSessionContext().messages as Message[];
    return messages.flatMap(toTranscript);
  }

  async terminalCommand(): Promise<string[]> {
    throw new Error(PI_NO_TAKEOVER);
  }

  private async find(nativeId: string, cwd: string): Promise<string | undefined> {
    const { SessionManager } = await loadPi();
    const info = (await SessionManager.list(cwd, this.sessionDir).catch(() => [])).find((candidate) => candidate.id === nativeId);
    if (info) this.files.set(nativeId, info.path);
    return info?.path;
  }

  private async sessionManager(spec: AgentChatSpec): Promise<SessionManager> {
    const file = spec.resume ? (this.files.get(spec.resume) ?? (await this.find(spec.resume, spec.cwd))) : undefined;
    const { SessionManager } = await loadPi();
    return file ? SessionManager.open(file, this.sessionDir) : SessionManager.create(spec.cwd, this.sessionDir);
  }

  private async mcp(spec: AgentChatSpec): Promise<ExtensionFactory> {
    const { createMcpExtension, mcpCredentials } = await loadPi();
    const servers: McpServerEntry[] = [
      ...(spec.bus ? [{ name: HOS_SERVER, url: spec.bus.url, headers: { Authorization: `Bearer ${spec.bus.token}` } }] : []),
      ...(spec.mcpServers ?? []),
    ].map(({ name, url, headers }) => ({ name, source: 'hos-daemon', scope: 'extension', config: { url, headers, exposure: 'direct' } }));
    return createMcpExtension({
      loadConfig: () => ({ servers, errors: [], autoEnableCodemode: false }),
      logPath: join(this.options.dataDir, 'pi', 'mcp.log'),
      credentials: mcpCredentials(),
      updateConfig: () => {},
    });
  }
}

function quietUi(notify: (message: string, type?: string) => void): ExtensionUIContext {
  return new Proxy({} as ExtensionUIContext, { get: (_, name) => (name === 'notify' ? notify : () => undefined) });
}

function chatEnv(spec: Record<string, string>): Record<string, string> {
  const base = Object.fromEntries(BASE_ENV.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])));
  return { ...base, ...spec };
}

function hosExtension(spec: AgentChatSpec, sink: AgentSink): ExtensionFactory {
  return (pi) => {
    pi.on('before_agent_start', async (event) => (spec.profileAppend ? { systemPrompt: `${event.systemPrompt}\n\n${spec.profileAppend}` } : undefined));
    pi.on('tool_call', async (event) => {
      const tool = canonicalTool(event.toolName, event.input);
      if (!tool) return undefined;
      try {
        const result = await gateTool(sink, { toolUseId: event.toolCallId, tool: tool.name, input: tool.input });
        if (!result.allow) return { block: true, reason: result.reason };
        if (result.answers) (event.input as Record<string, unknown>).answers = result.answers;
        return undefined;
      } catch (error) {
        return { block: true, reason: `hos could not check this tool call: ${error instanceof Error ? error.message : String(error)}` };
      }
    });
    pi.on('session_before_compact', async () => (sink.beforeCompact() ? { cancel: true } : undefined));
    pi.on('agent_before_settle', async (event) => {
      if (event.outcome !== 'completed' || event.continue) return undefined;
      const reason = sink.beforeStop();
      if (!reason) return undefined;
      return { entries: [...event.entries, { type: 'custom_message', customType: STOP_BLOCK, content: reason, display: false }], continue: true };
    });
  };
}

function piSession(session: PiSession, sink: AgentSink): AgentSession {
  const queue: string[] = [];
  const tools = new Set<string>();
  let running = false;
  let stopped = false;
  let settled = false;
  let messages = 0;
  const run = randomUUID().slice(0, 8);
  const report = (error: unknown) => sink.event({ type: 'error', message: `Pi: ${error instanceof Error ? error.message : String(error)}` });
  session.subscribe((event) => {
    try {
      translate(event);
    } catch (error) {
      report(error);
    }
  });
  function translate(event: AgentSessionEvent): void {
    if (stopped) return;
    switch (event.type) {
      case 'message_start':
        if ((event.message as Message).role === 'assistant') messages += 1;
        return;
      case 'message_update': {
        const update = event.assistantMessageEvent;
        const id = `${session.sessionId}:${run}:${messages}:${'contentIndex' in update ? update.contentIndex : 0}`;
        if (update.type === 'text_delta') sink.event({ type: 'message.delta', messageId: id, text: update.delta });
        else if (update.type === 'text_end') sink.event({ type: 'message.completed', messageId: id, text: update.content });
        else if (update.type === 'thinking_delta') sink.event({ type: 'thinking.delta', thinkingId: id, text: update.delta });
        else if (update.type === 'thinking_end') sink.event({ type: 'thinking.completed', thinkingId: id, text: update.content });
        return;
      }
      case 'message_end': {
        const message = event.message as Message & { model?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }; stopReason?: string; errorMessage?: string };
        if (message.role !== 'assistant') return;
        if (message.usage) {
          const { input, output, cacheRead, cacheWrite } = message.usage;
          sink.event({ type: 'tokens.used', model: message.model ?? null, input, output, cacheRead, cacheCreation: cacheWrite });
        }
        if (message.stopReason === 'error') sink.event({ type: 'error', message: message.errorMessage ?? 'the model provider returned an error' });
        return;
      }
      case 'tool_execution_start': {
        const tool = canonicalTool(event.toolName, event.args);
        if (!tool) return;
        tools.add(event.toolCallId);
        const parent = (event as { parentToolCallId?: string }).parentToolCallId;
        sink.event({ type: 'tool.started', toolUseId: event.toolCallId, name: tool.name, input: tool.input, ...(parent ? { parentToolUseId: parent } : {}) });
        return;
      }
      case 'tool_execution_end':
        if (!tools.delete(event.toolCallId)) return;
        sink.event({ type: 'tool.completed', toolUseId: event.toolCallId, output: textOf((event.result as { content?: unknown } | undefined)?.content), isError: event.isError });
        return;
      case 'compaction_end': {
        const end = event as { aborted?: boolean; errorMessage?: string };
        if (end.errorMessage) sink.event({ type: 'warning', message: `Pi could not compact the context: ${end.errorMessage}` });
        else if (!end.aborted) sink.event({ type: 'context.compacted' });
        return;
      }
      case 'auto_retry_start': {
        const retry = event as { attempt?: number; maxAttempts?: number; errorMessage?: string };
        sink.event({ type: 'warning', message: `Pi retries the model call (${retry.attempt}/${retry.maxAttempts}): ${retry.errorMessage ?? ''}`.trim() });
        return;
      }
      case 'agent_settled': {
        const usage = session.getContextUsage();
        if (usage?.tokens != null) sink.event({ type: 'context.usage', tokens: usage.tokens });
        settled = true;
        sink.event({ type: 'turn.completed' });
        return;
      }
      default:
        return;
    }
  }
  const turn = async (text: string) => {
    settled = false;
    sink.event({ type: 'turn.started' });
    try {
      const context = sink.beforeTurn();
      await session.prompt(context ? `${CONTEXT_OPEN}\n${context}\n${CONTEXT_CLOSE}\n\n${text}` : text);
      await session.waitForIdle();
    } catch (error) {
      if (!stopped) report(error);
    }
    if (!settled && !stopped) sink.event({ type: 'turn.completed' });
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
    nativeId: session.sessionId,
    send(text) {
      queue.push(text);
      void pump();
    },
    async stop() {
      stopped = true;
      queue.length = 0;
      await session.abort().catch(() => undefined);
      session.dispose();
    },
  };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((block: Block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('') : '';
}

function stripContext(text: string): string {
  const end = text.indexOf(CONTEXT_CLOSE);
  return (text.startsWith(CONTEXT_OPEN) && end >= 0 ? text.slice(end + CONTEXT_CLOSE.length) : text).trim();
}

function toTranscript(message: Message): TranscriptEntry[] {
  if (message.role === 'user') {
    const text = stripContext(textOf(message.content));
    return text ? [{ kind: 'user', text }] : [];
  }
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    return (message.content as Block[]).flatMap((block): TranscriptEntry[] => {
      if (block.type === 'text' && block.text) return [{ kind: 'assistant', text: block.text }];
      if (block.type !== 'toolCall' || !block.id || !block.name) return [];
      const tool = canonicalTool(block.name, block.arguments);
      return tool ? [{ kind: 'tool_use', toolUseId: block.id, name: tool.name, input: tool.input }] : [];
    });
  }
  if (message.role === 'toolResult' && message.toolCallId) return [{ kind: 'tool_result', toolUseId: message.toolCallId, output: textOf(message.content), isError: message.isError === true }];
  return [];
}
