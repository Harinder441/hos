import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, relative, sep } from 'node:path';
import { z } from 'zod';
import type { Clock } from '../adapters/clock.js';
import { videoTime, type Chat } from '../api/types.js';
import { HosError } from '../core.js';
import { owner, ownerStart } from '../owner.js';
import type { Store } from '../store.js';
import { fileKind, videoVersion } from '../topic-files.js';
import type { Ask, Page, PageNote, PageView } from './types.js';

export const PAGE_STORAGE_MAX = 64 * 1024;
export const PAGE_REPORT_MAX = 16 * 1024;
const MAX_ASKS = 50;
const GONE = new Set<Chat['state']>(['archived', 'killed', 'failed']);

export interface PageChats {
  start(topicId: string, profile: string | undefined): Promise<Chat>;
  send(chatId: string, text: string): Promise<void>;
}

const KEY = z.string().min(1).max(200);
const STORAGE = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('get'), key: KEY }),
  z.strictObject({ op: z.literal('set'), key: KEY, value: z.unknown() }),
  z.strictObject({ op: z.literal('delete'), key: KEY }),
  z.strictObject({ op: z.literal('list'), prefix: z.string().max(200).optional() }),
  z.strictObject({ op: z.literal('all') }),
]);
const ANCHOR = z.strictObject({ quote: z.string().trim().min(1).max(1000), prefix: z.string().max(200), suffix: z.string().max(200), at: z.number().min(0).max(86_400).optional() });
const NOTE = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('comment'), text: z.string().trim().min(1).max(4000), anchor: ANCHOR }),
  z.strictObject({ kind: z.literal('feedback'), text: z.string().trim().min(1).max(4000) }),
]);
const ASK_ID = z.string().regex(/^[\w.:-]{1,40}$/, 'an id is 1–40 letters, digits, _ . : -');
const ASK = z.strictObject({
  id: ASK_ID,
  q: z.string().trim().min(1).max(500),
  options: z.array(z.string().trim().min(1).max(300)).max(12).optional(),
  recommend: z.number().int().min(0).max(11).optional(),
  free: z.boolean().optional(),
});
const ANSWER = z.strictObject({ id: ASK_ID, value: z.string().trim().min(1).max(2000), via: z.enum(['page', 'shell']) });
const REPORT = z.strictObject({ patch: z.record(z.string().max(64), z.unknown()) });
const SEND = z.strictObject({ fresh: z.boolean().optional() });

function parse<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new HosError(400, `${what}: ${parsed.error.issues[0]!.path.join('.') || 'body'} ${parsed.error.issues[0]!.message}`);
  return parsed.data;
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export class Pages {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly chats: PageChats,
    private readonly brainDir: () => string | undefined = () => undefined,
  ) {}

  open(file: string, from: { topic?: string | undefined; chat?: string | undefined }): Page {
    const topicId = from.topic && this.store.getTopic(from.topic) ? from.topic : '';
    const chatId = topicId && from.chat && this.store.getChat(from.chat)?.topicId === topicId ? from.chat : null;
    const now = this.clock.now();
    const known = this.store.pageFor(file, topicId);
    if (known) {
      if (!chatId || chatId === known.chatId) return known;
      const next = { ...known, chatId, updatedAt: now };
      this.store.savePage(next);
      return next;
    }
    const page: Page = { id: `p${randomBytes(8).toString('hex')}`, file, topicId, chatId, followChatId: null, sends: 0, asks: {}, report: {}, sentReport: null, createdAt: now, updatedAt: now };
    this.store.savePage(page);
    return page;
  }

  openVideo(file: string, topicId: string, versions: string[], chat?: string): Page {
    const page = this.open(file, { topic: topicId, chat });
    if (this.followed(page)) return page;
    const follow = versions
      .flatMap((other) => (other === file ? [] : [this.store.pageFor(other, page.topicId)].filter((p): p is Page => !!p)))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((p) => this.followed(p))
      .find((chat) => chat);
    if (!follow) return page;
    const next = { ...page, followChatId: follow.id, updatedAt: this.clock.now() };
    this.store.savePage(next);
    return next;
  }

  private require(id: string): Page {
    const page = this.store.page(id);
    if (!page) throw new HosError(404, `no page ${id}`);
    return page;
  }

  private shown(file: string): string {
    const brain = this.brainDir();
    let root: string | null = null;
    try {
      root = brain ? realpathSync(brain) : null;
    } catch {
      root = null;
    }
    return root && file.startsWith(root + sep) ? relative(root, file) : file;
  }

  view(id: string): PageView {
    const page = this.require(id);
    const topic = page.topicId ? this.store.getTopic(page.topicId) : undefined;
    const chat = page.chatId ? this.store.getChat(page.chatId) : undefined;
    const follow = this.followed(page);
    return {
      id: page.id,
      file: this.shown(page.file),
      name: basename(page.file),
      topic: topic ? { id: topic.id, title: topic.title } : null,
      chat: chat ? { id: chat.id, title: chat.title } : null,
      follow: follow ? { id: follow.id, title: follow.title } : null,
      sends: page.sends,
      notes: this.store.pageNotes(page.id),
      asks: page.asks,
      report: page.report,
      pending: this.bundle(page)?.text ?? null,
    };
  }

  storage(id: string, body: unknown): { value?: unknown; keys?: string[]; items?: Record<string, unknown> } {
    const page = this.require(id);
    const op = parse(STORAGE, body, 'storage');
    const rows = this.store.pageStorage(page.id);
    if (op.op === 'get') {
      const row = rows.find((r) => r.key === op.key);
      return row ? { value: JSON.parse(row.value) } : {};
    }
    if (op.op === 'list') return { keys: rows.map((r) => r.key).filter((k) => k.startsWith(op.prefix ?? '')) };
    if (op.op === 'all') return { items: Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)])) };
    const value = op.op === 'set' && op.value !== undefined ? JSON.stringify(op.value) : null;
    if (value !== null) {
      const used = rows.filter((r) => r.key !== op.key).reduce((sum, r) => sum + r.key.length + r.value.length, 0);
      if (used + op.key.length + value.length > PAGE_STORAGE_MAX) throw new HosError(413, `hos.storage is full: a page keeps at most ${PAGE_STORAGE_MAX / 1024} KB`);
    }
    this.store.setPageStorage(page.id, op.key, value);
    return {};
  }

  addNote(id: string, body: unknown): PageView {
    const page = this.require(id);
    const note = parse(NOTE, body, 'note');
    this.store.addPageNote(page.id, { kind: note.kind, text: note.text, anchor: note.kind === 'comment' ? note.anchor : null, createdAt: this.clock.now() });
    return this.view(page.id);
  }

  deleteNote(id: string, ref: string): PageView {
    const page = this.require(id);
    if (!this.store.deletePageNote(page.id, ref)) throw new HosError(404, `no note ${ref} on this page`);
    return this.view(page.id);
  }

  ask(id: string, body: unknown): PageView {
    const page = this.require(id);
    const { id: askId, ...spec } = parse(ASK, body, 'ask');
    if (!page.asks[askId] && Object.keys(page.asks).length >= MAX_ASKS) throw new HosError(413, `a page asks at most ${MAX_ASKS} questions`);
    const before = page.asks[askId];
    const ask: Ask = { ...spec, ...(before?.value !== undefined ? { value: before.value, via: before.via!, at: before.at! } : {}), ...(before?.sentAt ? { sentAt: before.sentAt } : {}) };
    this.store.savePage({ ...page, asks: { ...page.asks, [askId]: ask }, updatedAt: this.clock.now() });
    return this.view(page.id);
  }

  answer(id: string, body: unknown): PageView {
    const page = this.require(id);
    const { id: askId, value, via } = parse(ANSWER, body, 'answer');
    const before = page.asks[askId];
    if (!before && Object.keys(page.asks).length >= MAX_ASKS) throw new HosError(413, `a page asks at most ${MAX_ASKS} questions`);
    const now = this.clock.now();
    const { sentAt: _sent, ...kept } = before ?? { q: askId };
    const ask: Ask = { ...kept, value, via, at: now };
    this.store.savePage({ ...page, asks: { ...page.asks, [askId]: ask }, updatedAt: now });
    return this.view(page.id);
  }

  report(id: string, body: unknown): PageView {
    const page = this.require(id);
    const { patch } = parse(REPORT, body, 'report');
    const report = { ...page.report, ...patch };
    if (JSON.stringify(report).length > PAGE_REPORT_MAX) throw new HosError(413, `the page's report is over ${PAGE_REPORT_MAX / 1024} KB, so hos kept the last one`);
    this.store.savePage({ ...page, report, updatedAt: this.clock.now() });
    return this.view(page.id);
  }

  notesFor(topicId: string, which?: string): string {
    const pages = this.store.topicPages(topicId);
    const answered = (page: Page) => Object.entries(page.asks).filter(([, a]) => a.value !== undefined);
    if (!which) {
      const lines = pages.flatMap((page) => {
        const notes = this.store.pageNotes(page.id);
        const answers = answered(page);
        if (!notes.length && !answers.length) return [];
        const count = (n: number, unsent: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'} (${unsent} unsent)`;
        const parts = [
          ...(notes.length ? [count(notes.length, notes.filter((n) => n.sentAt === null).length, 'note')] : []),
          ...(answers.length ? [count(answers.length, answers.filter(([, a]) => a.sentAt === undefined).length, 'answer')] : []),
        ];
        return [`- ${page.id} · ${this.shown(page.file)} · ${parts.join(' · ')}`];
      });
      return lines.length ? lines.join('\n') : 'No comments, feedback or answers on pages in your topic.';
    }
    const exact = pages.find((p) => p.id === which);
    const found = exact ? [exact] : pages.filter((p) => p.file === which || this.shown(p.file) === which || p.file.endsWith(sep + which));
    if (!found.length) throw new HosError(404, `no page ${which} in your topic; call page_notes with no page to list them`);
    if (found.length > 1) throw new HosError(409, `${which} matches ${found.length} pages: ${found.map((p) => `${p.id} (${this.shown(p.file)})`).join(', ')}; pass a page id`);
    const page = found[0]!;
    const sent = (to: string | null | undefined, at: number | null | undefined) => (at == null ? 'unsent' : to ? `sent to chat ${to.slice(0, 8)}` : 'sent');
    const notes = this.store.pageNotes(page.id).map((n) => `- ${n.ref} · ${n.kind}${n.anchor?.at !== undefined ? ` at ${videoTime(n.anchor.at)}` : n.anchor ? ` on "${oneLine(n.anchor.quote, 200)}"` : ''}: ${n.text} · ${sent(n.sentTo, n.sentAt)}`);
    const answers = answered(page).map(([id, a]) => `- ${id} "${oneLine(a.q, 120)}": ${a.value} · ${a.sentAt === undefined ? 'unsent' : 'sent'}`);
    const from = page.chatId ? `, opened from chat ${page.chatId.slice(0, 8)}` : '';
    return [
      `${this.shown(page.file)} (page ${page.id}${from}, sent ${page.sends} time${page.sends === 1 ? '' : 's'})`,
      ...(notes.length ? [`Notes (${owner()}'s words):`, ...notes] : ['No notes.']),
      ...(answers.length ? ['Answers:', ...answers] : []),
    ].join('\n');
  }

  private followed(page: Page): Chat | null {
    const chat = page.followChatId ? this.store.getChat(page.followChatId) : undefined;
    if (!chat) return null;
    const head = this.store.chatsInLineage(chat.lineageId).at(-1) ?? chat;
    return head.topicId === page.topicId && !GONE.has(head.state) ? head : null;
  }

  private bundle(page: Page): { text: string; refs: string[]; answered: string[]; report: string | null } | null {
    const notes = this.store.pageNotes(page.id).filter((n) => n.sentAt === null);
    const answers = Object.entries(page.asks).filter(([, a]) => a.value !== undefined && a.sentAt === undefined);
    const report = Object.keys(page.report).length ? JSON.stringify(page.report) : null;
    const newReport = report !== null && report !== page.sentReport ? report : null;
    if (!notes.length && !answers.length && !newReport) return null;
    const topic = this.store.getTopic(page.topicId);
    const where = [topic ? `topic ${topic.title}` : '', page.chatId ? `opened from chat ${page.chatId.slice(0, 8)}` : '', `send #${page.sends + 1}`].filter(Boolean).join(' · ');
    const section = (title: string, lines: string[]) => (lines.length ? [title, ...lines] : []);
    const line = (n: PageNote) =>
      n.anchor?.at !== undefined ? `- ${n.ref} at ${videoTime(n.anchor.at)}: ${n.text}` : n.anchor ? `- ${n.ref} on "${oneLine(n.anchor.quote, 80)}": ${n.text}` : `- ${n.ref}: ${n.text}`;
    const video = fileKind(page.file) === 'video';
    const comments = notes.filter((n) => n.kind === 'comment');
    if (video) comments.sort((a, b) => (a.anchor?.at ?? 0) - (b.anchor?.at ?? 0));
    const text = [
      video
        ? `[hos] ${ownerStart()} sent comments on the video ${this.shown(page.file)} (version ${videoVersion(page.file)} · ${where}):`
        : `[hos] ${ownerStart()} sent notes on ${this.shown(page.file)} (${where}):`,
      ...section(video ? `Comments at a time in the video (${owner()}'s words):` : `Comments (${owner()}'s words):`, comments.map(line)),
      ...section(`Feedback (${owner()}'s words):`, notes.filter((n) => n.kind === 'feedback').map(line)),
      ...section(
        'Answers:',
        answers.map(([id, a]) => `- ${id} "${oneLine(a.q, 120)}": ${a.value} (${a.via === 'shell' ? 'picked in the hos bar' : "picked in the page; its script can set this"})`),
      ),
      ...(newReport ? [`Page-reported (the page's own script, not ${owner()}'s words): ${newReport}`] : []),
      'Reply here; later notes from this page come to this chat.',
    ].join('\n');
    return { text, refs: notes.map((n) => n.ref), answered: answers.map(([id]) => id), report: newReport };
  }

  async send(id: string, body: unknown): Promise<{ chatId: string; spawned: boolean; text: string; page: PageView }> {
    const page = this.require(id);
    const { fresh } = parse(SEND, body ?? {}, 'send');
    if (!page.topicId) throw new HosError(409, 'this page was not opened from a topic, so it has no chat to send to; open it from a link in a chat');
    const bundle = this.bundle(page);
    if (!bundle) throw new HosError(400, 'nothing to send: no unsent note, answer or page value');
    let target = fresh ? null : this.followed(page);
    const spawned = !target;
    if (!target) target = await this.chats.start(page.topicId, page.chatId ? this.store.getChat(page.chatId)?.profile : undefined);
    await this.chats.send(target.id, bundle.text);
    const at = this.clock.now();
    const asks = Object.fromEntries(Object.entries(page.asks).map(([k, a]) => [k, bundle.answered.includes(k) ? { ...a, sentAt: at } : a]));
    this.store.markPageSent({ ...page, followChatId: target.id, sends: page.sends + 1, asks, sentReport: bundle.report ?? page.sentReport, updatedAt: at }, bundle.refs, target.id, at);
    return { chatId: target.id, spawned, text: bundle.text, page: this.view(page.id) };
  }
}
