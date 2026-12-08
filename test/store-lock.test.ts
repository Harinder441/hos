import { utimesSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { Store } from '../src/store.js';
import { cleanupAll, tempDir } from './harness.js';

afterEach(cleanupAll);

test('a lock held by a live process stops a second daemon', async () => {
  const dir = await tempDir();
  writeFileSync(join(dir, 'hos.lock'), String(process.ppid));
  expect(() => new Store(dir)).toThrow(/another hos daemon/);
});

test('a lock written before this boot is stale even when its pid was reused by a live process', async () => {
  const dir = await tempDir();
  const lockFile = join(dir, 'hos.lock');
  writeFileSync(lockFile, String(process.ppid));
  const beforeBoot = (Date.now() - uptime() * 1000 - 10 * 60_000) / 1000;
  utimesSync(lockFile, beforeBoot, beforeBoot);
  const store = new Store(dir);
  expect(store.crashed).toBe(true);
  store.close();
});
