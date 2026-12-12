import { randomBytes } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, normalize, sep } from 'node:path';
import type { Clock } from './adapters/clock.js';
import { HosError } from './core.js';
import { VIDEO_TYPES } from './topic-files.js';

const TTL_MS = 60 * 60_000;
const HTML = /\.html?$/i;

export const FILE_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export class HtmlFiles {
  private grants = new Map<string, { dir: string; file: string; expires: number; canvas: boolean; page?: string; key?: string; video?: boolean }>();

  constructor(private clock: Clock) {}

  isCanvas(token: string): boolean {
    return this.grants.get(token)?.canvas === true;
  }

  async open(path: string, canvas = false, page?: (file: string) => string): Promise<{ url: string; view?: string }> {
    if (!isAbsolute(path) || !HTML.test(path)) throw new HosError(400, 'only an absolute path to an .html or .htm file opens in a tab');
    const file = await realpath(path).catch(() => null);
    if (!file || !HTML.test(file) || !(await stat(file)).isFile()) throw new HosError(404, `no such HTML file: ${path}`);
    const now = this.clock.now();
    for (const [token, grant] of this.grants) if (grant.expires <= now) this.grants.delete(token);
    const token = randomBytes(16).toString('hex');
    const url = `/files/${token}/${encodeURIComponent(basename(file))}`;
    if (!page) {
      this.grants.set(token, { dir: dirname(file), file, expires: now + TTL_MS, canvas });
      return { url };
    }
    this.grants.set(token, { dir: dirname(file), file, expires: now + TTL_MS, canvas, page: page(file), key: randomBytes(16).toString('hex') });
    return { url, view: `/#/view/${token}` };
  }

  openVideo(file: string): string {
    if (!isAbsolute(file) || !VIDEO_TYPES[extname(file).toLowerCase()]) throw new HosError(400, 'only an absolute path to a video file plays here');
    const now = this.clock.now();
    for (const [token, grant] of this.grants) if (grant.expires <= now) this.grants.delete(token);
    const token = randomBytes(16).toString('hex');
    this.grants.set(token, { dir: dirname(file), file, expires: now + TTL_MS, canvas: false, video: true });
    return `/files/${token}/${encodeURIComponent(basename(file))}`;
  }

  view(token: string): { url: string; file: string; page: string; key: string } | null {
    const grant = this.grants.get(token);
    if (!grant?.page || !grant.key || grant.expires <= this.clock.now()) return null;
    return { url: `/files/${token}/${encodeURIComponent(basename(grant.file))}`, file: grant.file, page: grant.page, key: grant.key };
  }

  keyFor(token: string, file: string): string | null {
    const grant = this.grants.get(token);
    return grant?.key && grant.file === file ? grant.key : null;
  }

  async resolve(token: string, rest: string): Promise<string | null> {
    const grant = this.grants.get(token);
    if (!grant || grant.expires <= this.clock.now()) return null;
    if (grant.video) {
      const file = await realpath(join(grant.dir, rest)).catch(() => null);
      return file === grant.file && (await stat(file).catch(() => null))?.isFile() ? file : null;
    }
    const inside = (path: string) => path.startsWith(grant.dir + sep);
    const wanted = normalize(join(grant.dir, rest));
    if (!inside(wanted)) return null;
    const file = await realpath(wanted).catch(() => null);
    if (!file || !inside(file) || !FILE_TYPES[extname(file).toLowerCase()]) return null;
    return (await stat(file)).isFile() ? file : null;
  }
}
