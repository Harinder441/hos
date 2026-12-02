import { client } from './lib.js';

const SLOW_MS = 300;
const QUIET_MS = 10_000;
const reported = new Map<string, number>();
let navigatedAt = 0;

addEventListener('hashchange', () => (navigatedAt = performance.now()), true);

export function slow(what: string, ms: number): void {
  if (ms < SLOW_MS) return;
  const now = Date.now();
  if (now - (reported.get(what) ?? 0) < QUIET_MS) return;
  reported.set(what, now);
  console.warn(`hos: ${what} took ${Math.round(ms)} ms`);
  void client.reportTiming(what, ms).catch(() => {});
}

export function untilPainted(what: string, started: number): void {
  requestAnimationFrame(() => setTimeout(() => slow(what, performance.now() - started)));
}

export function sinceNavigation(what: string): void {
  if (navigatedAt) untilPainted(what, navigatedAt);
  navigatedAt = 0;
}

export function watchInput(): (() => void) | undefined {
  if (!PerformanceObserver.supportedEntryTypes?.includes('event')) return;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) slow(`${entry.name} to paint`, entry.duration);
  });
  observer.observe({ type: 'event', durationThreshold: SLOW_MS } as PerformanceObserverInit);
  return () => observer.disconnect();
}
