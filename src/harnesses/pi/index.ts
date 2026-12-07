import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelsConfig, StatusItem } from '../../api/types.js';
import { GEMINI_MODELS, keysSet, UnavailableProviderKeys, type ProviderKeys } from '../../adapters/provider-keys.js';
import { startFakeAnthropic, type FakeAnthropic } from '../../fakes/fake-anthropic.js';
import { NO_FEATURES, type Harness } from '../harness.js';
import { PI_DEFAULT_MODEL, PI_KEY_MISSING, PiAgentRuntime } from './runtime.js';

export const PI_VERSION = '1.7.0';
const PI_SLOTS = 4;
const SCRIPTED_REPLY = 'Scripted Pi reply.';

export const PI_MODELS: ModelsConfig = {
  default: PI_DEFAULT_MODEL,
  effort: 'high',
  list: [
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'claude-opus-5-5', label: 'Opus 5.5' },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
    ...GEMINI_MODELS,
  ],
};

export interface PiHarnessOptions {
  keys: ProviderKeys;
  dataDir: string;
  scripted?: boolean;
  baseUrl?: string;
}

export function installedPiVersion(): string | null {
  try {
    const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    return (JSON.parse(readFileSync(join(dirname(entry), '..', 'package.json'), 'utf8')) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

export async function piDoctor(keys: ProviderKeys, installed: string | null = installedPiVersion()): Promise<StatusItem[]> {
  const key: StatusItem =
    keys instanceof UnavailableProviderKeys
      ? { id: 'harness:pi:key', label: 'Pi key', status: 'off', detail: 'not available on this computer: provider keys are stored on the Mac only for now' }
      : await keys.status().then(
          (status): StatusItem =>
            status.anthropic || status.google
              ? { id: 'harness:pi:key', label: 'Pi key', status: 'ok', detail: keysSet(status) }
              : { id: 'harness:pi:key', label: 'Pi key', status: 'warn', detail: 'not set', fix: PI_KEY_MISSING },
          (): StatusItem => ({ id: 'harness:pi:key', label: 'Pi key', status: 'warn', detail: 'could not read the Keychain' }),
        );
  const version: StatusItem =
    installed === PI_VERSION
      ? { id: 'harness:pi:version', label: 'Pi version', status: 'ok', detail: PI_VERSION }
      : { id: 'harness:pi:version', label: 'Pi version', status: 'warn', detail: `installed ${installed ?? 'nothing'}, hos is built for ${PI_VERSION}`, fix: 'run npm ci in the hos checkout, then restart hos' };
  return [key, version];
}

export function piHarness(options: PiHarnessOptions): Harness {
  let fake: Promise<FakeAnthropic> | undefined;
  const scriptedUrl = options.scripted && !options.baseUrl ? async () => (await (fake ??= startFakeAnthropic(() => ({ text: SCRIPTED_REPLY })))).baseUrl : undefined;
  const baseUrl = options.baseUrl ?? scriptedUrl;
  return {
    id: 'pi',
    label: 'Pi',
    pool: 'pi',
    runtime: new PiAgentRuntime({ keys: options.keys, dataDir: options.dataDir, ...(baseUrl ? { baseUrl } : {}), ...(scriptedUrl ? { onDispose: () => fake?.then((started) => started.stop()) } : {}) }),
    models: () => PI_MODELS,
    slots: PI_SLOTS,
    features: NO_FEATURES,
    badge: { text: 'Pi', color: '#7c5cff' },
    doctor: () => piDoctor(options.keys),
  };
}
