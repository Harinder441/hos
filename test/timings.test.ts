import { request } from 'node:http';
import { afterEach, expect, test } from 'vitest';
import { cleanupAll, startTestDaemon } from './harness.js';

afterEach(cleanupAll);

async function logged(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const saved = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(' '));
  try {
    await run();
  } finally {
    console.log = saved;
  }
  return lines.filter((line) => line.includes(' slow: '));
}

test('a slow step the web app reports lands in the daemon log as one line; a timing without a number is refused', async () => {
  const hos = await startTestDaemon();
  const lines = await logged(async () => {
    await hos.client.reportTiming('topic switch\nfaked line', 812.4);
    await expect(hos.client.reportTiming('chat switch', Number.NaN)).rejects.toThrow(/ms must be a number/);
  });
  expect(lines).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z slow: in the web app: topic switch faked line 812 ms$/)]);
});

test('an API request that takes longer than half a second is logged with its method, path, status and duration', async () => {
  const hos = await startTestDaemon();
  const url = new URL(hos.daemon.url);
  const lines = await logged(
    () =>
      new Promise<void>((resolve, reject) => {
        const req = request({ host: url.hostname, port: url.port, path: '/api/timings', method: 'POST', headers: { ...hos.transportIdentity.headers(), authorization: `Bearer ${hos.client.sessionToken}`, 'content-type': 'application/json' } }, (res) => {
          res.resume();
          res.on('end', resolve);
        });
        req.on('error', reject);
        req.write('{"what":');
        setTimeout(() => req.end('"late body","ms":1}'), 700);
      }),
  );
  const answered = lines.filter((line) => line.includes('answered'));
  expect(answered).toEqual([expect.stringMatching(/ slow: POST \/api\/timings answered 201 \d+ ms$/)]);
  expect(Number(/answered 201 (\d+) ms/.exec(answered[0]!)![1])).toBeGreaterThanOrEqual(600);
});
