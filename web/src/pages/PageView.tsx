import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Anchor, PageNote, PageView as Page } from '../../../src/pages/types.js';
import { client, errorText, PHONE_QUERY, useMediaQuery } from '../lib.js';
import { topicHref } from '../shell/routes.js';
import '../styles/page-view.css';

export const VIEW_HASH = '#/view/';

type Msg = Record<string, unknown> & { hos?: unknown; grant?: unknown; inst?: unknown; type?: unknown; req?: unknown };
type Pick = Anchor & { rect: { x: number; y: number; w: number; h: number } };
type Section = 'notes' | 'feedback' | 'send';

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const short = (id: string) => id.slice(0, 8);
const stamp = (at: number) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const anchors = (p: Page) => p.notes.flatMap((n) => (n.anchor ? [{ ref: n.ref, ...n.anchor, sent: n.sentAt !== null }] : []));
const answersOf = (p: Page) =>
  Object.fromEntries(Object.entries(p.asks).flatMap(([id, a]) => (a.value === undefined ? [] : [[id, { value: a.value, at: new Date(a.at ?? 0).toISOString(), via: a.via }]])));
const metaOf = (p: Page) => ({ topic: p.topic, chat: p.chat, follow: p.follow, file: p.file });
const listed = (p: Page, kind: unknown) =>
  p.notes.filter((n) => n.kind === kind).map((n) => ({ ref: n.ref, kind: n.kind, at: new Date(n.createdAt).toISOString(), quote: n.anchor?.quote, sent: n.sentAt !== null }));

export function PageView() {
  const token = location.hash.slice(VIEW_HASH.length).split(/[?/]/)[0] ?? '';
  const [view, setView] = useState<{ url: string; key: string }>();
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState<Section | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [pick, setPick] = useState<Pick | null>(null);
  const [missing, setMissing] = useState<string[]>([]);
  const [fresh, setFresh] = useState(false);
  const [sent, setSent] = useState<{ chatId: string; spawned: boolean }>();
  const [busy, setBusy] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const inst = useRef<string | null>(null);
  const latest = useRef(page);
  latest.current = page;
  const picking = useRef(pick);
  picking.current = pick;
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const toPage = (m: Record<string, unknown>) => {
    if (inst.current) frame.current?.contentWindow?.postMessage({ hos: 'page', v: 1, ...m }, '*');
  };
  const serial = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(fn, fn);
    queue.current = next.catch(() => undefined);
    return next;
  };
  const update = (p: Page) => {
    setPage(p);
    toPage({ type: 'paint', notes: anchors(p) });
    return p;
  };
  const act = async (fn: () => Promise<unknown>) => {
    setError(undefined);
    setBusy(true);
    try {
      await serial(fn);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    client.pageView(token).then(
      (r) => {
        if (!r.chrome) return location.replace(r.url);
        document.title = `${r.page.name} · hos`;
        setPage(r.page);
        setView({ url: r.url, key: r.key });
      },
      (e: unknown) => setError(errorText(e)),
    );
  }, [token]);

  useEffect(() => {
    if (!view) return;
    const onMessage = (e: MessageEvent) => {
      const d = e.data as Msg | null;
      const p = latest.current;
      if (!p || !d || e.source !== frame.current?.contentWindow || d.hos !== 'page' || d.grant !== view.key) return;
      if (d.type === 'ready') {
        inst.current = str(d.inst);
        return toPage({ type: 'init', meta: metaOf(p), answers: answersOf(p), notes: anchors(p) });
      }
      if (d.inst !== inst.current) return;
      const reply = (value: unknown) => toPage({ type: 'result', req: d.req, value });
      const fail = (err: unknown) => (typeof d.req === 'number' ? toPage({ type: 'result', req: d.req, error: errorText(err) }) : setError(errorText(err)));
      const run = (fn: () => Promise<unknown>) => void serial(fn).catch(fail);
      if (d.type === 'storage') run(async () => reply(await client.pageStorage(p.id, { op: d.op, ...(d.key === undefined ? {} : { key: d.key }), ...('value' in d ? { value: d.value } : {}), ...(d.prefix === undefined ? {} : { prefix: d.prefix }) })));
      else if (d.type === 'notes') reply({ notes: listed(p, d.kind) });
      else if (d.type === 'anchor') {
        const rect = d.rect as Pick['rect'] | undefined;
        setPick({ quote: str(d.quote), prefix: str(d.prefix), suffix: str(d.suffix), rect: rect && typeof rect.x === 'number' ? rect : { x: 0, y: 0, w: 0, h: 0 } });
      } else if (d.type === 'escape') {
        if (picking.current) setPick(null);
        else setOpen(null);
      } else if (d.type === 'feedback') setOpen('feedback');
      else if (d.type === 'submit') setOpen('send');
      else if (d.type === 'open') {
        setFocus(str(d.ref));
        setOpen('notes');
      } else if (d.type === 'painted') setMissing(Array.isArray(d.missing) ? d.missing.map(String) : []);
      else if (d.type === 'ask')
        run(async () =>
          setPage(
            await client.pageAsk(p.id, {
              id: str(d.id),
              q: str(d.q),
              ...(Array.isArray(d.options) ? { options: d.options.map(String) } : {}),
              ...(typeof d.recommend === 'number' ? { recommend: d.recommend } : {}),
              ...(d.free === true ? { free: true } : {}),
            }),
          ),
        );
      else if (d.type === 'answer') run(async () => setPage(await client.pageAnswer(p.id, { id: str(d.id), value: str(d.value), via: 'page' })));
      else if (d.type === 'report' && d.patch && typeof d.patch === 'object') run(async () => setPage(await client.pageReport(p.id, d.patch as Record<string, unknown>)));
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, [view]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pick) setPick(null);
      else setOpen(null);
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [pick]);

  if (!page || !view) {
    return (
      <main className="gate" aria-label="Opening the page">
        <div className="gate-card">
          {error ? (
            <>
              <p className="error" role="alert">
                Could not open the page: {error}
              </p>
              <a href="/">Go to hos</a>
            </>
          ) : (
            <p className="meta">Opening the page…</p>
          )}
        </div>
      </main>
    );
  }

  const drafts = page.notes.filter((n) => n.sentAt === null).length;
  const answer = (id: string, value: string) =>
    act(async () => {
      const p = update(await client.pageAnswer(page.id, { id, value, via: 'shell' }));
      const a = p.asks[id]!;
      toPage({ type: 'answered', id, value: a.value, at: new Date(a.at ?? 0).toISOString(), via: 'shell' });
    });
  const send = () =>
    act(async () => {
      const r = await client.sendPage(page.id, fresh);
      update(r.page);
      setSent({ chatId: r.chatId, spawned: r.spawned });
      setFresh(false);
      toPage({ type: 'sent', chatId: r.chatId, spawned: r.spawned });
      toPage({ type: 'meta', meta: metaOf(r.page) });
    });

  return (
    <div className="pv">
      <header className="pv-bar">
        <a className="pv-home" href={page.topic ? `/${topicHref(page.topic.id, page.chat?.id)}` : '/'} title="Back to hos">
          hos
        </a>
        <span className="pv-file" title={page.file}>
          {page.name}
        </span>
        <span className="pv-where">{page.topic ? page.topic.title : 'no topic'}</span>
        <span className="pv-gap" />
        <button type="button" className="pv-btn" onClick={() => setOpen('feedback')}>
          Feedback
        </button>
        <button type="button" className="pv-btn" aria-expanded={open !== null} onClick={() => setOpen(open ? null : 'notes')}>
          Notes{drafts ? ` · ${drafts}` : ''}
        </button>
        <button type="button" className="pv-btn pv-primary" disabled={!page.pending || !page.topic} onClick={() => setOpen('send')}>
          Send to chat
        </button>
      </header>
      {error && (
        <p className="pv-error" role="alert">
          {error}
        </p>
      )}
      <div className="pv-body">
        <iframe ref={frame} className="pv-frame" title={page.name} sandbox="allow-scripts allow-popups allow-forms allow-modals" src={view.url} />
        {open && (
          <Drawer
            page={page}
            open={open}
            focus={focus}
            missing={missing}
            busy={busy}
            fresh={fresh}
            sent={sent}
            onClose={() => setOpen(null)}
            onFresh={setFresh}
            onFeedback={(text) => act(async () => update(await client.addPageNote(page.id, { kind: 'feedback', text })))}
            onDelete={(ref) => act(async () => update(await client.deletePageNote(page.id, ref)))}
            onAnswer={answer}
            onSend={send}
          />
        )}
      </div>
      {pick && (
        <CommentBox
          pick={pick}
          frame={frame.current}
          busy={busy}
          onCancel={() => setPick(null)}
          onSave={(text) =>
            act(async () => {
              update(await client.addPageNote(page.id, { kind: 'comment', text, anchor: { quote: pick.quote, prefix: pick.prefix, suffix: pick.suffix } }));
              setPick(null);
            })
          }
        />
      )}
    </div>
  );
}

function saveKey(save: () => void) {
  return (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      save();
    }
  };
}

function CommentBox({ pick, frame, busy, onCancel, onSave }: { pick: Pick; frame: HTMLIFrameElement | null; busy: boolean; onCancel: () => void; onSave: (text: string) => void }) {
  const [text, setText] = useState('');
  const phone = useMediaQuery(PHONE_QUERY);
  const box = frame?.getBoundingClientRect();
  const left = Math.max(8, Math.min(innerWidth - 336, (box?.left ?? 0) + pick.rect.x));
  const below = (box?.top ?? 0) + pick.rect.y + pick.rect.h + 8;
  const top = below + 230 > innerHeight ? Math.max(8, (box?.top ?? 0) + pick.rect.y - 238) : below;
  const save = () => text.trim() && onSave(text.trim());
  return (
    <div className="pv-comment" role="dialog" aria-label="Comment on the selection" style={phone ? undefined : { left, top }}>
      <blockquote className="pv-quote">{pick.quote.length > 220 ? `${pick.quote.slice(0, 219)}…` : pick.quote}</blockquote>
      <textarea autoFocus value={text} placeholder="Your comment…" aria-label="Your comment" onChange={(e) => setText(e.target.value)} onKeyDown={saveKey(save)} />
      <div className="pv-row">
        <button type="button" className="pv-btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="pv-btn pv-primary" disabled={busy || !text.trim()} onClick={save}>
          Save comment
        </button>
      </div>
    </div>
  );
}

interface DrawerProps {
  page: Page;
  open: Section;
  focus: string | null;
  missing: string[];
  busy: boolean;
  fresh: boolean;
  sent: { chatId: string; spawned: boolean } | undefined;
  onClose: () => void;
  onFresh: (fresh: boolean) => void;
  onFeedback: (text: string) => Promise<void>;
  onDelete: (ref: string) => void;
  onAnswer: (id: string, value: string) => void;
  onSend: () => void;
}

function Drawer({ page, open, focus, missing, busy, fresh, sent, onClose, onFresh, onFeedback, onDelete, onAnswer, onSend }: DrawerProps) {
  const [feedback, setFeedback] = useState('');
  const [free, setFree] = useState<Record<string, string>>({});
  const feedbackBox = useRef<HTMLTextAreaElement>(null);
  const sendBox = useRef<HTMLHeadingElement>(null);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    if (open === 'feedback') feedbackBox.current?.focus();
    if (open === 'send') sendBox.current?.scrollIntoView({ block: 'start' });
    if (open === 'notes' && focus) root.current?.querySelector(`[data-ref="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: 'center' });
  }, [open, focus]);
  const saveFeedback = () => feedback.trim() && void onFeedback(feedback.trim()).then(() => setFeedback(''));
  const comments = page.notes.filter((n) => n.kind === 'comment');
  const notes = page.notes.filter((n) => n.kind === 'feedback');
  const asks = Object.entries(page.asks);
  const status = (n: PageNote) => (n.sentAt === null ? 'draft' : `sent ${stamp(n.sentAt)}`);
  return (
    <aside className="pv-drawer" ref={root} aria-label="Notes on this page">
      <div className="pv-row pv-head">
        <b>Notes on this page</b>
        <button type="button" className="pv-btn" onClick={onClose}>
          Close
        </button>
      </div>
      <h3>Feedback</h3>
      <textarea ref={feedbackBox} value={feedback} placeholder="Feedback on the whole page…" aria-label="Feedback on the whole page" onChange={(e) => setFeedback(e.target.value)} onKeyDown={saveKey(saveFeedback)} />
      <div className="pv-row">
        <button type="button" className="pv-btn" disabled={busy || !feedback.trim()} onClick={saveFeedback}>
          Save feedback
        </button>
      </div>
      {notes.map((n) => (
        <div key={n.ref} className="pv-note" data-ref={n.ref}>
          <div className="pv-note-meta">
            {n.ref} · {stamp(n.createdAt)} · {status(n)}
            {n.sentAt === null && (
              <button type="button" className="pv-link" onClick={() => onDelete(n.ref)}>
                delete
              </button>
            )}
          </div>
          <div>{n.text}</div>
        </div>
      ))}
      <h3>Comments</h3>
      {!comments.length && <p className="pv-muted">Select text in the page, then right-click it, press C or tap Comment.</p>}
      {comments.map((n) => (
        <div key={n.ref} className={`pv-note${focus === n.ref ? ' pv-focus' : ''}`} data-ref={n.ref}>
          <div className="pv-note-meta">
            {n.ref} · {stamp(n.createdAt)} · {status(n)}
            {missing.includes(n.ref) && <span className="pv-tag">text changed</span>}
            {n.sentAt === null && (
              <button type="button" className="pv-link" onClick={() => onDelete(n.ref)}>
                delete
              </button>
            )}
          </div>
          <blockquote className="pv-quote">{n.anchor?.quote}</blockquote>
          <div>{n.text}</div>
        </div>
      ))}
      {asks.length > 0 && <h3>Questions</h3>}
      {asks.map(([id, a]) => (
        <div key={id} className="pv-note">
          <div className="pv-note-meta">
            {id}
            {a.value !== undefined && ` · ${a.sentAt ? 'sent' : 'not sent yet'} · picked ${a.via === 'shell' ? 'here' : 'in the page'}`}
          </div>
          <div>{a.q}</div>
          <div className="pv-options">
            {(a.options ?? []).map((option, i) => (
              <button key={option} type="button" className={`pv-option${a.value === option ? ' pv-on' : ''}`} aria-pressed={a.value === option} disabled={busy} onClick={() => onAnswer(id, option)}>
                {option}
                {a.recommend === i && <span className="pv-rec"> recommended</span>}
              </button>
            ))}
          </div>
          {(a.free || !a.options?.length) && (
            <div className="pv-row">
              <input value={free[id] ?? (a.options?.includes(a.value ?? '') ? '' : (a.value ?? ''))} aria-label={`Answer ${id}`} placeholder="Your answer…" onChange={(e) => setFree({ ...free, [id]: e.target.value })} />
              <button type="button" className="pv-btn" disabled={busy || !(free[id] ?? '').trim()} onClick={() => onAnswer(id, (free[id] ?? '').trim())}>
                Save
              </button>
            </div>
          )}
        </div>
      ))}
      <h3 ref={sendBox}>Send</h3>
      {!page.topic ? (
        <p className="pv-muted">This page was opened outside a topic. Open it from a link in a chat to send notes.</p>
      ) : (
        <>
          <p className="pv-muted">
            {page.follow && !fresh ? `Goes to chat ${page.follow.title ?? short(page.follow.id)}, which took the last Send.` : `Starts a new chat in ${page.topic.title}.`}
          </p>
          {page.follow && (
            <label className="pv-check">
              <input type="checkbox" checked={fresh} onChange={(e) => onFresh(e.target.checked)} /> Start a new chat instead
            </label>
          )}
          {page.pending ? <pre className="pv-preview">{page.pending}</pre> : <p className="pv-muted">Nothing new to send.</p>}
          <div className="pv-row">
            <button type="button" className="pv-btn pv-primary" disabled={busy || !page.pending} onClick={onSend}>
              Send
            </button>
          </div>
        </>
      )}
      {sent && (
        <p className="pv-muted" role="status">
          Sent to {sent.spawned ? 'a new chat' : 'chat'} {short(sent.chatId)}.{' '}
          {page.topic && <a href={`/${topicHref(page.topic.id, sent.chatId)}`}>Open the chat</a>}
        </p>
      )}
    </aside>
  );
}
