import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { StatusItem } from '../../api/types.js';
import { keysSet, UnavailableProviderKeys, type ProviderKeys } from '../../adapters/provider-keys.js';
import { startFakeAnthropic, type FakeAnthropic } from '../../fakes/fake-anthropic.js';
import { NO_FEATURES, type Harness } from '../harness.js';
import { KeyProxy } from '../key-proxy.js';
import { opencodeBinary, OpenCodeAgentRuntime, OPENCODE_DEFAULT_MODEL, OPENCODE_MODELS, OPENCODE_VERSION } from './runtime.js';

export { OpenCodeAgentRuntime } from './runtime.js';

export interface OpenCodeHarnessOptions {
  keys: ProviderKeys;
  dataDir: string;
  scripted?: boolean;
  upstream?: string;
  binary?: string;
}

function scriptedReply(body: Record<string, unknown>) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const last = messages.at(-1) as { content?: unknown } | undefined;
  const text = typeof last?.content === 'string' ? last.content : Array.isArray(last?.content) ? last.content.map((b: { text?: string }) => b?.text ?? '').join(' ') : '';
  return { text: `OpenCode (scripted model): ${text.slice(-200)}` };
}

export function openCodeHarness(options: OpenCodeHarnessOptions): Harness {
  let fake: Promise<FakeAnthropic> | undefined;
  const upstream = options.upstream ?? (options.scripted ? () => (fake ??= startFakeAnthropic(scriptedReply)).then((f) => f.baseUrl) : undefined);
  const proxy = new KeyProxy({ keys: options.keys, ...(upstream ? { upstream } : {}) });
  const binary = options.binary ?? opencodeBinary();
  const runtime = new OpenCodeAgentRuntime({
    keys: options.keys,
    dataDir: options.dataDir,
    proxy,
    binary,
    onDispose: () => {
      void proxy.close();
      void fake?.then((f) => f.stop());
    },
  });
  const models = { default: OPENCODE_DEFAULT_MODEL, effort: 'high' as const, list: OPENCODE_MODELS };
  return {
    id: 'opencode',
    label: 'OpenCode',
    pool: 'opencode',
    runtime,
    models: () => models,
    slots: 2,
    features: { ...NO_FEATURES },
    badge: { text: 'OC', color: '#5b8def' },
    doctor: () => openCodeDoctor(options.keys, binary, join(options.dataDir, 'opencode')),
  };
}

export async function openCodeDoctor(keys: ProviderKeys, binary: string, root: string): Promise<StatusItem[]> {
  const key: StatusItem =
    keys instanceof UnavailableProviderKeys
      ? { id: 'harness:opencode:key', label: 'OpenCode key', status: 'off', detail: 'not available on this computer: provider keys are stored on the Mac only for now' }
      : await keys.status().then(
          (status): StatusItem =>
            status.anthropic || status.google
              ? { id: 'harness:opencode:key', label: 'OpenCode key', status: 'ok', detail: keysSet(status) }
              : { id: 'harness:opencode:key', label: 'OpenCode key', status: 'warn', detail: 'no Anthropic or Google key set', fix: 'Settings > Provider keys' },
          (): StatusItem => ({ id: 'harness:opencode:key', label: 'OpenCode key', status: 'warn', detail: 'could not read the Keychain' }),
        );
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? root, XDG_DATA_HOME: join(root, 'doctor', 'data'), XDG_STATE_HOME: join(root, 'doctor', 'state'), XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config') };
  const found = await new Promise<string>((resolve) => execFile(binary, ['--version'], { timeout: 10_000, env }, (error, stdout) => resolve(error ? '' : String(stdout).trim())));
  const version: StatusItem = found.includes(OPENCODE_VERSION)
    ? { id: 'harness:opencode:version', label: 'OpenCode version', status: 'ok', detail: found }
    : { id: 'harness:opencode:version', label: 'OpenCode version', status: 'down', detail: found ? `${found}, hos needs ${OPENCODE_VERSION}` : `the pinned OpenCode binary did not run (${binary})`, fix: 'npm ci in the hos repo' };
  return [key, version, { id: 'harness:opencode:handoff', label: 'OpenCode handoff stop', status: 'ok', detail: 'the handoff stop-block runs as a follow-up prompt when a turn ends' }];
}
