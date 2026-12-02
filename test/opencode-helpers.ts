import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export function serversUnder(dir: string): string[] {
  const out = execFileSync('ps', ['eww', '-ax', '-o', 'pid=,command='], { encoding: 'utf8' });
  return out
    .split('\n')
    .filter((line) => line.includes(join(dir, 'opencode')) && /opencode/.test(line))
    .map((line) => line.trim().split(/\s+/)[0]!);
}
