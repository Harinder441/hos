import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { hosRoot } from '../src/cli/common.js';

type Step = { ch: number; chat: string; type: string; to?: string; text?: string; time: string; turns: number; cost: number; caption: string; items?: string[]; pass?: number; total?: number; state?: string };
type Run = { sample: string; topic: string; repo: string; chats: Record<string, { name: string; kind: string; full: string }>; chapters: string[]; steps: Step[] };

const run: Run = JSON.parse(readFileSync(join(hosRoot(), 'docs/site/src/data/demo-run.json'), 'utf8'));
const TYPES = new Set(['user', 'tool', 'text', 'done', 'spawn', 'plan', 'approve', 'tests', 'send', 'finding', 'pr']);
const minutes = (t: string) => {
  const m = /^Day (\d+) · (\d\d):(\d\d)$/.exec(t);
  if (!m) throw new Error(`bad time ${t}`);
  return (Number(m[1]) * 24 + Number(m[2])) * 60 + Number(m[3]);
};

test('the demo run says it is a scripted sample', () => {
  expect(run.sample).toMatch(/scripted sample/i);
  expect(run.sample).toMatch(/made up/i);
});

test('every demo step names a known chat and type, in chapter and time order, with a caption', () => {
  const started = new Set(['lead']);
  let lastCh = 0;
  let lastTime = 0;
  for (const [i, s] of run.steps.entries()) {
    expect(TYPES.has(s.type), `step ${i} type ${s.type}`).toBe(true);
    expect(run.chats[s.chat], `step ${i} chat`).toBeDefined();
    expect(started.has(s.chat), `step ${i}: ${s.chat} speaks before it is spawned`).toBe(true);
    if (s.type === 'spawn' || s.type === 'send') expect(run.chats[s.to ?? ''], `step ${i} target`).toBeDefined();
    if (s.type === 'spawn') started.add(s.to!);
    expect(s.ch, `step ${i} chapter`).toBeGreaterThanOrEqual(lastCh);
    expect(s.ch).toBeLessThan(run.chapters.length);
    expect(minutes(s.time), `step ${i} time`).toBeGreaterThanOrEqual(lastTime);
    expect(s.turns).toBeGreaterThanOrEqual(0);
    expect(s.cost).toBeGreaterThanOrEqual(0);
    expect(s.caption.length, `step ${i} caption`).toBeGreaterThan(0);
    lastCh = s.ch;
    lastTime = minutes(s.time);
  }
  run.chapters.forEach((_, c) => expect(run.steps.some((s) => s.ch === c), `chapter ${c} has a step`).toBe(true));
  expect(started.size).toBe(Object.keys(run.chats).length);
});

test('the player can draw every step: plans, tests and PR states carry their fields', () => {
  for (const s of run.steps) {
    if (s.type === 'plan') expect(s.items?.length).toBeGreaterThan(0);
    if (s.type === 'tests') expect(s.pass! <= s.total!).toBe(true);
    if (s.type === 'pr') expect(['checks', 'green', 'merged']).toContain(s.state);
    if (['user', 'tool', 'text', 'finding', 'send', 'tests'].includes(s.type)) expect(s.text?.length).toBeGreaterThan(0);
  }
  expect(run.steps.filter((s) => s.type === 'approve').length).toBe(1);
  expect(run.steps.at(-1)!.chat).toBe('lead');
});
