import { afterEach, describe, test } from 'vitest';
import { KeychainProviderKeys } from '../src/adapters/provider-keys.js';
import { openCodeHarness } from '../src/harnesses/opencode/index.js';
import { cleanupAll } from './harness.js';
import { runLiveHarness } from './live-harness.js';

afterEach(cleanupAll);

describe.skipIf(!process.env.HOS_LIVE_HARNESS)('live: OpenCode through the key proxy to the real Anthropic API with the Keychain key (claude-haiku-5-5)', () => {
  test('read, edit, a hos tool, a gate refusal, resume after a hos restart and prompt caching', async () => {
    await runLiveHarness('opencode', (dataDir) => openCodeHarness({ keys: new KeychainProviderKeys(), dataDir }));
  }, 900_000);
});
