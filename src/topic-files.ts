import { open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { TopicFile, TopicFileKind, TopicFileList } from './api/types.js';

const MAX_LISTED = 500;
const MAX_READ_BYTES = 1_000_000;
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

export const VIDEO_TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' };

const KINDS: Record<string, TopicFileKind> = {
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.csv': 'csv',
  '.html': 'html',
  '.htm': 'html',
  ...Object.fromEntries(Object.keys(VIDEO_TYPES).map((ext) => [ext, 'video' as const])),
};

const VERSIONED = /^(.*?)[-_. ]?v(\d{1,4})$/i;

export interface TopicRoots {
  work: string | null;
  scratch: string | null;
  workspaces: string[];
}

export function fileKind(path: string): TopicFileKind {
  return KINDS[extname(path).toLowerCase()] ?? 'text';
}

function versionOf(file: string): { stem: string; n: number } | null {
  const match = VERSIONED.exec(basename(file, extname(file)));
  return match ? { stem: match[1]!, n: Number(match[2]) } : null;
}

export function videoVersion(file: string): string {
  return `v${versionOf(file)?.n ?? 1}`;
}

export async function videoVersions(file: string, roots: TopicRoots): Promise<Array<{ label: string; path: string }>> {
  const own = versionOf(file);
  if (!own) return [{ label: videoVersion(file), path: file }];
  const names = await readdir(dirname(file)).catch(() => [] as string[]);
  const found: Array<{ n: number; path: string }> = [];
  for (const name of names) {
    const other = versionOf(name);
    if (fileKind(name) !== 'video' || other?.stem !== own.stem) continue;
    const path = await insideTopic(join(dirname(file), name), roots);
    if (path) found.push({ n: other.n, path });
  }
  return found.sort((a, b) => a.n - b.n || a.path.localeCompare(b.path)).map(({ n, path }) => ({ label: `v${n}`, path }));
}

export async function insideTopic(path: string, roots: TopicRoots): Promise<string | null> {
  const file = await realpath(resolve(path)).catch(() => null);
  if (!file || !(await stat(file).catch(() => null))?.isFile()) return null;
  for (const root of [roots.work, roots.scratch, ...roots.workspaces]) {
    if (!root) continue;
    const real = await realpath(root).catch(() => null);
    if (real && file.startsWith(real.endsWith(sep) ? real : real + sep)) return file;
  }
  return null;
}

export async function listWorkFolder(dir: string | null, shown: string | null): Promise<TopicFileList> {
  if (!dir) return { workDir: shown, root: null, files: [], more: false };
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  const files: TopicFileList['files'] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const abs = join(entry.parentPath, entry.name);
    const rel = relative(dir, abs);
    if (rel.split(sep).some((part) => SKIPPED_DIRS.has(part))) continue;
    const info = await stat(abs).catch(() => null);
    if (info) files.push({ path: rel, size: info.size, mtime: info.mtimeMs, kind: fileKind(rel) });
  }
  files.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  return { workDir: shown, root: dir, files: files.slice(0, MAX_LISTED), more: files.length > MAX_LISTED };
}

export async function readTopicFile(file: string): Promise<TopicFile> {
  const info = await stat(file);
  const kind = fileKind(file);
  const base = { path: file, name: basename(file), kind, size: info.size, mtime: info.mtimeMs };
  if (kind === 'html' || kind === 'video') return { ...base, text: null, note: null };
  if (info.size > MAX_READ_BYTES) return { ...base, text: null, note: 'too big to show here' };
  const handle = await open(file, 'r');
  try {
    const bytes = await handle.readFile();
    if (bytes.subarray(0, 8000).includes(0)) return { ...base, text: null, note: 'not a text file' };
    return { ...base, text: bytes.toString('utf8'), note: null };
  } finally {
    await handle.close();
  }
}
