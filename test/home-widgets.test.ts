import { copyFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import type { SettingsPage } from '../src/api/types.js';
import { cleanupAll, startTestDaemon, tempDir } from './harness.js';

afterEach(cleanupAll);

const SAMPLE = fileURLToPath(new URL('../docs/examples/home-widgets/memory.mjs', import.meta.url));

const COUNTER = `let n = 0;
export default {
  title: 'Counter',
  about: 'Counts its loads',
  size: { w: 2, h: 3 },
  every: '5m',
  async load({ secret }) {
    n += 1;
    return { text: 'loaded ' + n, rows: [{ text: 'token', meta: (await secret('WIDGET_TOKEN')) ?? 'none', tone: 'ok' }, { text: '<b>x</b>', tone: 'loud' }], gauges: [{ label: 'g', pct: 140 }, { label: 'bad' }], extra: 'dropped' };
  },
};
`;

async function world(policy: string | null) {
  const brainDir = await tempDir('hos-brain-');
  await mkdir(join(brainDir, 'hos'));
  const policyFile = join(brainDir, 'hos', 'policy.yaml');
  if (policy !== null) await writeFile(policyFile, policy);
  const hos = await startTestDaemon({ brainDir, policyFile, brainSecrets: { WIDGET_TOKEN: 'abc' } });
  return { hos, brainDir };
}

test('no layout and no widgets folder: Home keeps today’s page, and the widget routes say there is nothing', async () => {
  const { hos } = await world('version: 1\n');
  expect(await hos.client.homeWidgets()).toEqual({ layout: null, folder: null, widgets: [], problems: [] });
  await expect(hos.client.homeWidget('memory')).rejects.toThrow(/no widget memory/);
});

test('the layout is saved for the owner, survives a restart, is checked, and an empty one goes back to today’s Home', async () => {
  const { hos, brainDir } = await world('version: 1\n');
  const layout = [
    { id: 'capture', w: 4, h: 1 },
    { id: 'needs', w: 2, h: 3 },
    { id: 'mine:memory', w: 1, h: 2 },
  ];
  expect(await hos.client.saveHomeLayout(layout)).toEqual({ layout });
  await expect(hos.client.saveHomeLayout([{ id: 'needs', w: 5, h: 3 }])).rejects.toThrow(/width must be 1 to 4/);
  await expect(hos.client.saveHomeLayout([{ id: 'needs', w: 2, h: 3 }, { id: 'needs', w: 1, h: 1 }])).rejects.toThrow(/twice/);
  await expect(hos.client.saveHomeLayout([{ id: '../x', w: 2, h: 3 }])).rejects.toThrow(/not a widget id/);
  await expect(hos.client.request('PUT', '/api/home-layout', {})).rejects.toThrow(/layout is required/);
  expect((await hos.client.homeWidgets()).layout).toEqual(layout);
  await hos.stop();
  const again = await startTestDaemon({ brainDir, policyFile: join(brainDir, 'hos', 'policy.yaml'), dataDir: hos.dataDir, passkeyOf: hos.dataDir });
  expect((await again.client.homeWidgets()).layout).toEqual(layout);
  expect(await again.client.saveHomeLayout([])).toEqual({ layout: null });
  expect((await again.client.homeWidgets()).layout).toBeNull();
});

test('private widgets load from the folder in home.widgets_dir; data is loaded on the server, cached until due, and refreshed on demand', async () => {
  const { hos, brainDir } = await world('version: 1\nhome:\n  widgets_dir: hos/widgets  # your own widgets\n');
  const dir = join(brainDir, 'hos', 'widgets');
  await mkdir(dir);
  await writeFile(join(dir, 'counter.mjs'), COUNTER);
  await copyFile(SAMPLE, join(dir, 'memory.mjs'));
  await writeFile(join(dir, 'broken.mjs'), 'export default { title: "No load" };\n');
  await writeFile(join(dir, 'bad name.mjs'), 'export default {};\n');
  await writeFile(join(dir, 'notes.txt'), 'not a widget\n');
  const info = await hos.client.homeWidgets();
  expect(info.folder).toBe(dir);
  expect(info.widgets).toEqual([
    { id: 'counter', title: 'Counter', about: 'Counts its loads', w: 2, h: 3, everyMs: 300_000 },
    { id: 'memory', title: 'Memory', about: 'Memory in use and load on this computer', w: 1, h: 2, everyMs: 3_600_000 },
  ]);
  expect(info.problems).toEqual(['bad name.mjs: a widget file name uses only letters, digits, - and _', 'broken.mjs: load must be a function']);

  const first = await hos.client.homeWidget('counter');
  expect(first.error).toBeNull();
  expect(first.view).toEqual({
    text: 'loaded 1',
    rows: [{ text: 'token', meta: 'abc', tone: 'ok' }, { text: '<b>x</b>' }],
    gauges: [{ label: 'g', pct: 100 }],
  });
  expect((await hos.client.homeWidget('counter')).view?.text).toBe('loaded 1');
  await hos.clock.advance(120_000);
  expect((await hos.client.homeWidget('counter')).view?.text).toBe('loaded 1');
  expect((await hos.client.homeWidget('counter', true)).view?.text).toBe('loaded 2');
  await hos.clock.advance(300_000);
  const due = await hos.client.homeWidget('counter');
  expect(due.view?.text).toBe('loaded 3');
  expect(due.at).toBe(hos.clock.now());

  const memory = await hos.client.homeWidget('memory');
  expect(memory.error).toBeNull();
  expect(memory.view?.gauges?.[0]?.label).toBe('Memory in use');
  await expect(hos.client.homeWidget('broken')).rejects.toThrow(/no widget broken/);
});

test('two reads of a due widget share one load', async () => {
  const { hos, brainDir } = await world('version: 1\nhome:\n  widgets_dir: hos/widgets\n');
  const dir = join(brainDir, 'hos', 'widgets');
  await mkdir(dir);
  await writeFile(join(dir, 'slow.mjs'), `let n = 0;\nexport default { title: 'Slow', async load() { n += 1; await new Promise((r) => setTimeout(r, 200)); return 'load ' + n; } };\n`);
  const [a, b] = await Promise.all([hos.client.homeWidget('slow'), hos.client.homeWidget('slow', true)]);
  expect([a.view, b.view]).toEqual([{ text: 'load 1' }, { text: 'load 1' }]);
});

test('the widgets folder must sit in the brain’s hos folder, and a relative one is read from the brain even when the policy file lives elsewhere', async () => {
  const brainDir = await tempDir('hos-brain-');
  await mkdir(join(brainDir, 'hos', 'widgets'), { recursive: true });
  await copyFile(SAMPLE, join(brainDir, 'hos', 'widgets', 'memory.mjs'));
  const effective = join(await tempDir('hos-effective-'), 'policy.effective.yaml');
  await writeFile(effective, 'version: 1\nhome:\n  widgets_dir: hos/widgets\n');
  const hos = await startTestDaemon({ brainDir, policyFile: effective });
  const info = await hos.client.homeWidgets();
  expect([info.folder, info.widgets.map((w) => w.id), info.problems]).toEqual([join(brainDir, 'hos', 'widgets'), ['memory'], []]);

  const outside = await tempDir('hos-outside-');
  await copyFile(SAMPLE, join(outside, 'memory.mjs'));
  await writeFile(effective, `version: 1\nhome:\n  widgets_dir: ${outside}\n`);
  const refused = await hos.client.homeWidgets();
  expect(refused.widgets).toEqual([]);
  expect(refused.problems[0]).toMatch(/must be a folder inside .*hos, where an agent needs your approval/);
  await expect(hos.client.homeWidget('memory')).rejects.toThrow(/no widget memory/);

  await writeFile(effective, 'version: 1\nhome:\n  widgets_dir: hos/widgets\n');
  await symlink(join(outside, 'memory.mjs'), join(brainDir, 'hos', 'widgets', 'linked.mjs'));
  expect((await hos.client.homeWidgets()).problems).toEqual(['linked.mjs: the file points outside your widgets folder']);
});

test('a widget whose load fails keeps its last data and shows the error; a bad folder setting is a problem, not a crash', async () => {
  const { hos, brainDir } = await world('version: 1\nhome:\n  widgets_dir: hos/nowhere\n');
  expect((await hos.client.homeWidgets()).problems[0]).toMatch(/can't read .*nowhere: ENOENT/);
  await writeFile(join(brainDir, 'hos', 'policy.yaml'), 'version: 1\nhome:\n  widgets_dir: hos/w\n');
  const dir = join(brainDir, 'hos', 'w');
  await mkdir(dir);
  await writeFile(join(dir, 'flaky.mjs'), `let n = 0;\nexport default { title: 'Flaky', load() { n += 1; if (n > 1) throw new Error('upstream down\\nstack'); return 'ok ' + n; } };\n`);
  const first = await hos.client.homeWidget('flaky');
  expect(first.view).toEqual({ text: 'ok 1' });
  const failed = await hos.client.homeWidget('flaky', true);
  expect(failed.view).toEqual({ text: 'ok 1' });
  expect(failed.error).toBe('upstream down');
  expect(failed.at).toBe(first.at);
  expect((await hos.client.homeWidget('flaky')).error).toBe('upstream down');
  await hos.clock.advance(300_000);
  expect((await hos.client.homeWidget('flaky')).error).toBe('upstream down');
  await writeFile(join(brainDir, 'hos', 'policy.yaml'), 'version: 1\nhome:\n  widgets_dir: 3\n');
  expect((await hos.client.homeWidgets()).problems[0]).toMatch(/home.widgets_dir must be a folder/);
});

test('Settings lists home.widgets_dir with its comment', async () => {
  const { hos } = await world('version: 1\nhome:  # the Home page\n  widgets_dir: my-widgets  # your own widgets\n');
  const page = (await hos.client.request('GET', '/api/settings')) as SettingsPage;
  const rows = page.sections.find((s) => s.id === 'advanced')!.settings;
  expect(rows.find((r) => r.key === 'home.widgets_dir')).toEqual({ key: 'home.widgets_dir', value: 'my-widgets', description: 'your own widgets' });
});
