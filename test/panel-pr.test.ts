import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { cleanupAll, collect, git, startTestDaemon, tempDir, tempGitRepo } from './harness.js';

afterEach(cleanupAll);

const GH_DELAY_MS = 3000;

async function slowGh(dir: string): Promise<{ bin: string; setPr: (pr: number) => Promise<void> }> {
  const bin = join(dir, 'gh');
  const answer = join(dir, 'pr.json');
  await writeFile(
    bin,
    `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
setTimeout(() => console.log(readFileSync(${JSON.stringify(answer)}, 'utf8')), ${GH_DELAY_MS});
`,
  );
  await chmod(bin, 0o755);
  const setPr = (pr: number) => writeFile(answer, JSON.stringify([{ number: pr }]));
  await setPr(7);
  return { bin, setPr };
}

test('the workspaces panel answers without waiting on a slow gh and shows the PR once the background lookup lands', async () => {
  const dir = await tempDir('hos-gh-');
  const gh = await slowGh(dir);
  const hos = await startTestDaemon({ ghBin: gh.bin });
  const repo = await tempGitRepo('main', await tempDir('hos-repos-'), 'shop');
  const remote = join(await tempDir('hos-remote-'), 'shop.git');
  git(repo, 'init', '-q', '--bare', remote);
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  const project = await hos.client.createProject(repo);
  const root = await hos.client.createWorkspace({ projectId: project.id, kind: 'root' });
  const topic = await hos.client.createTopic({ title: 'Cart totals', workspaceId: root.id });
  const stream = collect(hos.client);
  const refetched = (after: number) => stream.until((es) => es.some((e) => e.seq > after && e.type === 'workspace.git' && e.workspaceId === root.id), GH_DELAY_MS * 3);
  const timedPanel = async () => {
    const started = performance.now();
    const [panel] = await hos.client.topicPanel(topic.id);
    return { pr: panel!.git.pr, upstream: panel!.git.upstream, ms: performance.now() - started };
  };

  const first = await timedPanel();
  expect(first).toMatchObject({ pr: null, upstream: 'origin/main' });
  expect(first.ms).toBeLessThan(GH_DELAY_MS / 2);
  await refetched(0);
  const cached = await timedPanel();
  expect(cached.pr).toBe(7);
  expect(cached.ms).toBeLessThan(GH_DELAY_MS / 2);

  await gh.setPr(8);
  await hos.clock.advance(61_000);
  const mark = stream.events.at(-1)?.seq ?? 0;
  const stale = await timedPanel();
  expect(stale.pr).toBe(7);
  expect(stale.ms).toBeLessThan(GH_DELAY_MS / 2);
  await refetched(mark);
  expect((await timedPanel()).pr).toBe(8);
}, 30_000);
