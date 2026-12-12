import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { VIDEO_HASH, videoHref, videoTime } from '../../../src/api/types.js';
import type { PageNote, VideoReview as Review } from '../../../src/pages/types.js';
import { client, errorText } from '../lib.js';
import { topicHref } from '../shell/routes.js';
import '../styles/page-view.css';

export { VIDEO_HASH };

const FRAME_S = 1 / 30;
const short = (id: string) => id.slice(0, 8);
const stamp = (at: number) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const timeOf = (n: PageNote) => n.anchor?.at ?? 0;

export function VideoReview() {
  const query = new URLSearchParams(location.hash.slice(VIDEO_HASH.length).replace(/^\?/, ''));
  const topicId = query.get('topic') ?? '';
  const path = query.get('path') ?? '';
  const chat = query.get('chat') ?? undefined;
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(0);
  const [length, setLength] = useState(0);
  const [adding, setAdding] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [sent, setSent] = useState<{ chatId: string; spawned: boolean }>();
  const video = useRef<HTMLVideoElement>(null);
  const probing = useRef(false);
  const resume = useRef<number | null>(null);
  const retried = useRef(false);

  useEffect(() => {
    client.topicVideo(topicId, path, chat).then(
      (r) => {
        document.title = `${r.page.name} · hos`;
        setReview(r);
      },
      (e: unknown) => setError(errorText(e)),
    );
  }, [topicId, path, chat]);

  const act = async (fn: () => Promise<void>) => {
    setError(undefined);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!review) {
    return (
      <main className="gate" aria-label="Opening the video">
        <div className="gate-card">
          {error ? (
            <>
              <p className="error" role="alert">
                Could not open the video: {error}
              </p>
              <a href="/">Go to hos</a>
            </>
          ) : (
            <p className="meta">Opening the video…</p>
          )}
        </div>
      </main>
    );
  }

  const { page } = review;
  const comments = page.notes.filter((n) => n.kind === 'comment' && n.anchor?.at !== undefined).sort((a, b) => timeOf(a) - timeOf(b));
  const drafts = comments.filter((n) => n.sentAt === null).length;
  const seek = (t: number) => {
    const v = video.current;
    if (!v) return;
    v.pause();
    v.currentTime = Math.max(0, Math.min(t, Number.isFinite(v.duration) ? v.duration : t));
    setNow(v.currentTime);
  };
  const step = (delta: number) => seek((video.current?.currentTime ?? now) + delta);
  const startComment = () => {
    const v = video.current;
    v?.pause();
    setAdding(v?.currentTime ?? 0);
    setText('');
  };
  const showPage = (next: Review['page']) => setReview((cur) => cur && { ...cur, page: next });
  const pin = () =>
    !busy &&
    adding !== null &&
    text.trim() &&
    act(async () => {
      const at = Math.round(adding * 1000) / 1000;
      showPage(await client.addPageNote(page.id, { kind: 'comment', text: text.trim(), anchor: { quote: videoTime(at), prefix: '', suffix: '', at } }));
      setAdding(null);
      setText('');
    });
  const remove = (ref: string) => act(async () => showPage(await client.deletePageNote(page.id, ref)));
  const send = () =>
    act(async () => {
      const r = await client.sendPage(page.id, fresh);
      showPage(r.page);
      setSent({ chatId: r.chatId, spawned: r.spawned });
      setFresh(false);
      setSubmitting(false);
    });
  const onMeta = () => {
    const v = video.current;
    if (!v) return;
    if (resume.current !== null) {
      v.currentTime = resume.current;
      resume.current = null;
    }
    if (Number.isFinite(v.duration)) return setLength(v.duration);
    probing.current = true;
    v.currentTime = 1e9;
    setTimeout(() => {
      if (!probing.current) return;
      probing.current = false;
      v.currentTime = 0;
    }, 3000);
  };
  const onFail = () => {
    if (retried.current) return setError('The video could not play here. Reload the page to try again.');
    retried.current = true;
    resume.current = video.current?.currentTime ?? now;
    client.topicVideo(topicId, path, chat).then(
      (r) => setReview((cur) => cur && { ...cur, url: r.url }),
      (e: unknown) => setError(errorText(e)),
    );
  };
  const onDuration = () => {
    const v = video.current;
    if (!v || !Number.isFinite(v.duration)) return;
    setLength(v.duration);
    if (probing.current) {
      probing.current = false;
      v.currentTime = 0;
    }
  };
  const saveKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void pin();
    }
  };
  const pct = (t: number) => `${length ? Math.min(100, (t / length) * 100) : 0}%`;

  return (
    <div className="pv">
      <header className="pv-bar">
        <a className="pv-home" href={page.topic ? `/${topicHref(page.topic.id)}` : '/'} title="Back to hos">
          hos
        </a>
        <span className="pv-file" title={page.file}>
          {page.name}
        </span>
        <span className="pv-where">{page.topic ? page.topic.title : 'no topic'}</span>
        <span className="pv-gap" />
        {review.versions.length > 1 && (
          <span className="vr-vers" role="group" aria-label="Versions">
            {review.versions.map((v) => (
              <a key={v.path} className={`vr-ver${v.label === review.version ? ' vr-on' : ''}`} href={videoHref(topicId, v.path, chat)} aria-current={v.label === review.version ? 'page' : undefined}>
                {v.label}
              </a>
            ))}
          </span>
        )}
        {review.versions.length <= 1 && <span className="vr-ver vr-on">{review.version}</span>}
      </header>
      {error && (
        <p className="pv-error" role="alert">
          {error}
        </p>
      )}
      <div className="vr-body">
        <section className="vr-stage" aria-label="Video">
          <video
            ref={video}
            className="vr-video"
            src={review.url}
            controls
            playsInline
            preload="metadata"
            onLoadedMetadata={onMeta}
            onLoadedData={() => (retried.current = false)}
            onError={onFail}
            onDurationChange={onDuration}
            onTimeUpdate={(e) => !probing.current && setNow(e.currentTarget.currentTime)}
            onSeeking={(e) => !probing.current && setNow(e.currentTarget.currentTime)}
            onSeeked={(e) => !probing.current && setNow(e.currentTarget.currentTime)}
          />
          <div className="vr-track" aria-label="Comment pins">
            <span className="vr-line" />
            <span className="vr-head" style={{ left: pct(now) }} />
            {comments.map((n) => (
              <button
                key={n.ref}
                type="button"
                className={`vr-pin${n.sentAt === null ? '' : ' vr-sent'}`}
                style={{ left: pct(timeOf(n)) }}
                title={`${n.ref} at ${videoTime(timeOf(n))}: ${n.text}`}
                aria-label={`Go to ${n.ref} at ${videoTime(timeOf(n))}`}
                onClick={() => seek(timeOf(n))}
              />
            ))}
          </div>
          <div className="vr-ctl">
            <span className="vr-time" role="status" aria-label="Time">
              {videoTime(now)} / {videoTime(length)}
            </span>
            <button type="button" className="pv-btn" title="Back one frame" aria-label="Back one frame" onClick={() => step(-FRAME_S)}>
              ‹ frame
            </button>
            <button type="button" className="pv-btn" title="Forward one frame" aria-label="Forward one frame" onClick={() => step(FRAME_S)}>
              frame ›
            </button>
            <span className="pv-gap" />
            <button type="button" className="pv-btn pv-primary" onClick={startComment}>
              + Comment here
            </button>
          </div>
        </section>
        <aside className="pv-drawer vr-side" aria-label="Comments on this video">
          <h3>Comments{drafts ? ` · ${drafts} not sent` : ''}</h3>
          {adding !== null && (
            <div className="pv-note vr-add">
              <div className="pv-note-meta">
                At <b className="vr-t">{videoTime(adding)}</b> · {review.version}
              </div>
              <textarea autoFocus value={text} placeholder="What should change at this moment…" aria-label="Your comment" onChange={(e) => setText(e.target.value)} onKeyDown={saveKey} />
              <div className="pv-row">
                <button type="button" className="pv-btn" onClick={() => setAdding(null)}>
                  Cancel
                </button>
                <button type="button" className="pv-btn pv-primary" disabled={busy || !text.trim()} onClick={() => void pin()}>
                  Pin comment
                </button>
              </div>
            </div>
          )}
          {!comments.length && adding === null && <p className="pv-muted">Pause where something should change, then press + Comment here.</p>}
          {comments.map((n) => (
            <div key={n.ref} className="pv-note vr-note" data-ref={n.ref}>
              <div className="pv-note-meta">
                <button type="button" className="vr-t vr-seek" onClick={() => seek(timeOf(n))} aria-label={`Go to ${videoTime(timeOf(n))}`}>
                  {videoTime(timeOf(n))}
                </button>
                {n.ref} · {n.sentAt === null ? 'not sent' : `sent ${stamp(n.sentAt)}`}
                {n.sentAt === null && (
                  <button type="button" className="pv-link" disabled={busy} onClick={() => remove(n.ref)}>
                    delete
                  </button>
                )}
              </div>
              <div>{n.text}</div>
            </div>
          ))}
          <div className="vr-submit">
            {!page.topic ? (
              <p className="pv-muted">This video was opened outside a topic, so it has no chat to send to.</p>
            ) : submitting ? (
              <>
                <h3>Send to chat</h3>
                <p className="pv-muted">
                  {page.follow && !fresh ? `Goes to chat ${page.follow.title ?? short(page.follow.id)}, which took the last Submit.` : `Starts a new chat in ${page.topic.title}.`}
                </p>
                {page.follow && (
                  <label className="pv-check">
                    <input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> Start a new chat instead
                  </label>
                )}
                {page.pending && <pre className="pv-preview">{page.pending}</pre>}
                <div className="pv-row">
                  <button type="button" className="pv-btn" onClick={() => setSubmitting(false)}>
                    Cancel
                  </button>
                  <button type="button" className="pv-btn pv-primary" disabled={busy || !page.pending} onClick={() => void send()}>
                    Send
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                className="pv-btn pv-primary vr-go"
                disabled={!page.pending}
                onClick={() => {
                  setSent(undefined);
                  setSubmitting(true);
                }}
              >
                Submit comments to the chat
              </button>
            )}
            {sent && page.topic && (
              <p className="pv-muted" role="status">
                Sent to {sent.spawned ? 'a new chat' : 'chat'} {short(sent.chatId)}. <a href={`/${topicHref(page.topic.id, sent.chatId)}`}>Open the chat</a>
              </p>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
