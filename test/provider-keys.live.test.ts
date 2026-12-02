import { randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { KeychainProviderKeys } from '../src/adapters/provider-keys.js';

describe.skipIf(!process.env.HOS_LIVE_KEYCHAIN || process.platform !== 'darwin')('live contract: the macOS Keychain provider key store (throwaway account)', () => {
  test('a value with spaces, quotes and backslashes is written through security -i, read back exactly, then deleted', async () => {
    const keys = new KeychainProviderKeys({ accountPrefix: `hos-test-${randomBytes(6).toString('hex')}-` });
    const value = `sk-ant-live ${randomBytes(8).toString('hex')} "q" 'x' \\z`;
    try {
      expect(await keys.status()).toEqual({ anthropic: false });
      await keys.set('anthropic', value);
      expect(await keys.status()).toEqual({ anthropic: true });
      expect(await keys.get('anthropic')).toBe(value);
    } finally {
      await keys.clear('anthropic');
    }
    expect(await keys.get('anthropic')).toBeNull();
    await keys.clear('anthropic');
  }, 30_000);
});
