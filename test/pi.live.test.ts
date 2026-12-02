import { afterEach, describe, test } from 'vitest';
import { KeychainProviderKeys } from '../src/adapters/provider-keys.js';
import { piHarness } from '../src/harnesses/pi/index.js';
import { cleanupAll } from './harness.js';
import { runLiveHarness } from './live-harness.js';

afterEach(cleanupAll);

describe.skipIf(!process.env.HOS_LIVE_HARNESS)('live: Pi on the real Anthropic API with the Keychain key (claude-haiku-5-5)', () => {
  test('read, edit, a hos tool, a gate refusal, resume after a hos restart, prompt caching and the trailing system entry', async () => {
    await runLiveHarness('pi', (dataDir) => piHarness({ keys: new KeychainProviderKeys(), dataDir }), { systemEntry: true });
  }, 900_000);
});
