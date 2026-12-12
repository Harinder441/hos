import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Clock } from './adapters/clock.js';
import type { SecretReader } from './adapters/script-secrets.js';
import type { HomeLayoutItem, HomeWidgetsInfo, PrivateWidgetInfo, WidgetData, WidgetView } from './api/types.js';
import { HosError } from './core.js';
import { canonical, inside } from './policy.js';
import type { Store } from './store.js';

const LAYOUT_KEY = 'home.layout';
const CACHE_KEY = 'home.widget.';
const DAY_MS = 86_400_000;
const MIN_EVERY_MS = 5 * 60_000;
const LOAD_TIMEOUT_MS = 30_000;
const IMPORT_TIMEOUT_MS = 10_000;
const RETRY_MS = 5 * 60_000;
const MAX_VIEW_CHARS = 64_000;
const MAX_ITEMS = 50;
const NAME = /^[A-Za-z0-9_-]{1,60}$/;
const LAYOUT_ID = /^(?:[a-z][a-z0-9-]{0,40}|mine:[A-Za-z0-9_-]{1,60})$/;
const EVERY = /^(\d+)\s*(m|h|d)$/;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: DAY_MS };

interface WidgetModule {
  title?: unknown;
  about?: unknown;
  size?: { w?: unknown; h?: unknown };
  every?: unknown;
  load?: unknown;
}

interface Loaded {
  info: PrivateWidgetInfo;
  load: (ctx: WidgetContext) => unknown;
}

export interface WidgetContext {
  fetch: typeof fetch;
  secret(name: string): Promise<string | null>;
}

interface Cached {
  at: number | null;
  view: WidgetView | null;
  error: string | null;
  failedAt?: number;
}

export class HomeWidgets {
  private readonly running = new Map<string, Promise<WidgetData>>();
  private readonly files = new Map<string, { mtime: number; result: Promise<Loaded | string> }>();

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly folder: () => string | null,
    private readonly brainDir: string | undefined,
    private readonly secrets?: SecretReader,
  ) {}

  async info(): Promise<HomeWidgetsInfo> {
    const { dir, widgets, problems } = await this.scan();
    return { layout: this.layout(), folder: dir, widgets: widgets.map((w) => w.info), problems };
  }

  layout(): HomeLayoutItem[] | null {
    const raw = this.store.meta(LAYOUT_KEY);
    if (!raw) return null;
    try {
      const items = cleanLayout(JSON.parse(raw));
      return items.length ? items : null;
    } catch {
      return null;
    }
  }

  saveLayout(value: unknown): HomeLayoutItem[] | null {
    if (value === null || (Array.isArray(value) && value.length === 0)) {
      this.store.deleteMeta(LAYOUT_KEY);
      return null;
    }
    const items = cleanLayout(value);
    this.store.setMeta(LAYOUT_KEY, JSON.stringify(items));
    return items;
  }

  async data(id: string, force = false): Promise<WidgetData> {
    const widget = await this.find(id);
    const cached = this.cached(id);
    const now = this.clock.now();
    const fresh = cached?.at != null && now - cached.at < widget.info.everyMs;
    const backingOff = cached?.failedAt !== undefined && now - cached.failedAt < RETRY_MS;
    if (!force && cached && (fresh || backingOff)) return view(id, cached);
    const running = this.running.get(id);
    if (running) return running;
    const next = this.run(widget, cached).finally(() => this.running.delete(id));
    this.running.set(id, next);
    return next;
  }

  private async run(widget: Loaded, cached: Cached | null): Promise<WidgetData> {
    const id = widget.info.id;
    let result: Cached;
    try {
      const value = await withTimeout(
        Promise.resolve(widget.load({ fetch: globalThis.fetch, secret: (name) => this.secrets?.read(name) ?? Promise.resolve(null) })),
        LOAD_TIMEOUT_MS,
      );
      result = { at: this.clock.now(), view: cleanView(value), error: null };
    } catch (error) {
      result = { at: cached?.at ?? null, view: cached?.view ?? null, error: oneLine((error as Error)?.message ?? String(error)), failedAt: this.clock.now() };
    }
    this.store.setMeta(CACHE_KEY + id, JSON.stringify(result));
    return view(id, result);
  }

  private cached(id: string): Cached | null {
    const raw = this.store.meta(CACHE_KEY + id);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Cached;
    } catch {
      return null;
    }
  }

  private async find(id: string): Promise<Loaded> {
    if (!NAME.test(id)) throw new HosError(404, `no widget ${id}`);
    const widget = (await this.scan()).widgets.find((w) => w.info.id === id);
    if (!widget) throw new HosError(404, `no widget ${id} in your widgets folder`);
    return widget;
  }

  private async scan(): Promise<{ dir: string | null; widgets: Loaded[]; problems: string[] }> {
    let dir: string | null;
    try {
      dir = this.folder();
    } catch (error) {
      return { dir: null, widgets: [], problems: [(error as Error).message] };
    }
    if (!dir) return { dir, widgets: [], problems: [] };
    const home = this.brainDir ? canonical(join(this.brainDir, 'hos')) : null;
    const root = canonical(dir);
    if (!home || !inside(home, root)) return { dir, widgets: [], problems: [`home.widgets_dir must be a folder inside ${home ?? 'the brain’s hos folder'}, where an agent needs your approval to change files`] };
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith('.mjs')).sort();
    } catch (error) {
      return { dir, widgets: [], problems: [`can't read ${dir}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`] };
    }
    const widgets: Loaded[] = [];
    const problems: string[] = [];
    for (const name of names) {
      const id = name.slice(0, -'.mjs'.length);
      if (!NAME.test(id)) {
        problems.push(`${name}: a widget file name uses only letters, digits, - and _`);
        continue;
      }
      const result = await this.load(join(root, name), id, root);
      if (typeof result === 'string') problems.push(`${name}: ${result}`);
      else widgets.push(result);
    }
    return { dir, widgets, problems };
  }

  private load(file: string, id: string, root: string): Promise<Loaded | string> {
    let mtime: number;
    try {
      mtime = statSync(file).mtimeMs;
    } catch (error) {
      return Promise.resolve((error as NodeJS.ErrnoException).code ?? 'unreadable');
    }
    const known = this.files.get(file);
    if (known?.mtime === mtime) return known.result;
    const result = inside(root, canonical(file))
      ? withTimeout(import(`${pathToFileURL(file).href}?v=${mtime}`) as Promise<{ default?: WidgetModule }>, IMPORT_TIMEOUT_MS, 'loading the file').then(
          (mod) => readWidget(id, mod.default),
          (error: unknown) => oneLine((error as Error)?.message ?? String(error)),
        )
      : Promise.resolve('the file points outside your widgets folder');
    const safe = result.catch((error: unknown) => oneLine((error as Error)?.message ?? String(error)));
    this.files.set(file, { mtime, result: safe });
    return safe;
  }
}

function readWidget(id: string, mod: WidgetModule | undefined): Loaded {
  if (!mod || typeof mod !== 'object') throw new Error('export default { title, load } is missing');
  if (typeof mod.load !== 'function') throw new Error('load must be a function');
  const title = typeof mod.title === 'string' && mod.title.trim() ? mod.title.trim().slice(0, 60) : id;
  const about = typeof mod.about === 'string' ? mod.about.trim().slice(0, 120) : '';
  return {
    info: { id, title, about, w: span(mod.size?.w, 1, 4, 1), h: span(mod.size?.h, 1, 8, 2), everyMs: every(mod.every) },
    load: mod.load as Loaded['load'],
  };
}

function span(value: unknown, min: number, max: number, fallback: number): number {
  return Number.isInteger(value) ? Math.min(max, Math.max(min, value as number)) : fallback;
}

function every(value: unknown): number {
  const match = typeof value === 'string' ? EVERY.exec(value.trim()) : null;
  const ms = match ? Number(match[1]) * UNIT_MS[match[2]!]! : DAY_MS;
  return Math.max(MIN_EVERY_MS, ms);
}

export function cleanLayout(value: unknown): HomeLayoutItem[] {
  if (!Array.isArray(value)) throw new HosError(400, 'layout must be a list of widgets');
  if (value.length > MAX_ITEMS) throw new HosError(400, `layout holds at most ${MAX_ITEMS} widgets`);
  const seen = new Set<string>();
  return value.map((item: unknown) => {
    const { id, w, h } = (item ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || !LAYOUT_ID.test(id)) throw new HosError(400, `layout: ${String(id)} is not a widget id`);
    if (seen.has(id)) throw new HosError(400, `layout: ${id} is there twice`);
    seen.add(id);
    if (!Number.isInteger(w) || (w as number) < 1 || (w as number) > 4) throw new HosError(400, `layout: ${id} width must be 1 to 4 columns`);
    if (!Number.isInteger(h) || (h as number) < 1 || (h as number) > 8) throw new HosError(400, `layout: ${id} height must be 1 to 8 rows`);
    return { id, w: w as number, h: h as number };
  });
}

const str = (value: unknown, max: number): string | undefined => (typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, max) : undefined);

export function cleanView(value: unknown): WidgetView {
  if (value === null || value === undefined) return {};
  if (typeof value === 'string' || typeof value === 'number') return { text: String(value).slice(0, 2000) };
  if (typeof value !== 'object') throw new Error('load must return text or { text, gauges, rows, note }');
  const raw = value as Record<string, unknown>;
  const view: WidgetView = {};
  const text = str(raw.text, 2000);
  if (text) view.text = text;
  if (Array.isArray(raw.gauges)) {
    view.gauges = raw.gauges.slice(0, 20).flatMap((g: unknown) => {
      const { label, pct, value: shown } = (g ?? {}) as Record<string, unknown>;
      const name = str(label, 80);
      if (!name || typeof pct !== 'number' || !Number.isFinite(pct)) return [];
      const v = str(shown, 40);
      return [{ label: name, pct: Math.round(Math.min(100, Math.max(0, pct))), ...(v ? { value: v } : {}) }];
    });
  }
  if (Array.isArray(raw.rows)) {
    view.rows = raw.rows.slice(0, 100).flatMap((r: unknown) => {
      const row = typeof r === 'string' ? { text: r } : ((r ?? {}) as Record<string, unknown>);
      const t = str(row.text, 200);
      if (!t) return [];
      const meta = str(row.meta, 80);
      const tone = row.tone === 'ok' || row.tone === 'warn' || row.tone === 'off' ? row.tone : undefined;
      return [{ text: t, ...(meta ? { meta } : {}), ...(tone ? { tone } : {}) }];
    });
  }
  const note = str(raw.note, 300);
  if (note) view.note = note;
  if (JSON.stringify(view).length > MAX_VIEW_CHARS) throw new Error(`the result is over ${MAX_VIEW_CHARS} characters`);
  return view;
}

function view(id: string, cached: Cached): WidgetData {
  return { id, at: cached.at, view: cached.view, error: cached.error };
}

function oneLine(text: string): string {
  return text.split('\n')[0]!.slice(0, 300);
}

function withTimeout<T>(promise: Promise<T>, ms: number, what = 'load'): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took over ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
