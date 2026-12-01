// The page's only channel is postMessage to the trusted shell; it holds no token and can't send to a chat by itself.
const SDK = String.raw`(()=>{
if (window.hos) return;
const KEY = __KEY__;
const shell = !!KEY && window.parent !== window;
const inst = Math.random().toString(36).slice(2);
const listeners = {};
const on = (ev, fn) => { (listeners[ev] = listeners[ev] || new Set()).add(fn); return () => listeners[ev].delete(fn); };
const emit = (ev, x) => (listeners[ev] || []).forEach((fn) => { try { fn(x); } catch (e) { console.error(e); } });
const post = (m) => { if (shell) parent.postMessage(Object.assign({ hos: 'page', v: 1, grant: KEY, inst }, m), '*'); };
let seq = 0;
const waiting = new Map();
const call = (type, body) => new Promise((resolve, reject) => { const req = ++seq; waiting.set(req, { resolve, reject }); post(Object.assign({ type, req }, body)); });
const mem = new Map();
const local = {
  get: async (k) => (mem.has(String(k)) ? JSON.parse(mem.get(String(k))) : undefined),
  set: async (k, v) => {
    k = String(k);
    if (v === undefined) return void mem.delete(k);
    const s = JSON.stringify(v);
    let used = 0;
    mem.forEach((val, key) => { if (key !== k) used += key.length + val.length; });
    if (used + k.length + s.length > 65536) throw new Error('hos.storage is full: a page keeps at most 64 KB');
    mem.set(k, s);
  },
  delete: async (k) => void mem.delete(String(k)),
  list: async (p) => [...mem.keys()].filter((k) => k.startsWith(p ? String(p) : '')),
};
const remote = {
  get: (k) => call('storage', { op: 'get', key: String(k) }).then((r) => r.value),
  set: (k, v) => call('storage', { op: 'set', key: String(k), value: v }).then(() => undefined),
  delete: (k) => call('storage', { op: 'delete', key: String(k) }).then(() => undefined),
  list: (p) => call('storage', { op: 'list', prefix: p ? String(p) : '' }).then((r) => r.keys || []),
};
const storage = shell ? remote : local;
storage.remove = storage.delete;
const answers = {};
const waiters = {};
const settle = (id) => { if (answers[id] && waiters[id]) { waiters[id].forEach((r) => r(answers[id])); delete waiters[id]; } };
let report = {};
let notes = [];
let alias = null;
const hos = {
  version: 1,
  mode: shell ? 'hos' : 'shim',
  meta: { topic: null, chat: null, follow: null, file: '' },
  storage,
  feedback: {
    open: () => post({ type: 'feedback' }),
    list: () => (shell ? call('notes', { kind: 'feedback' }).then((r) => r.notes || []) : Promise.resolve([])),
  },
  comments: {
    list: () => (shell ? call('notes', { kind: 'comment' }).then((r) => r.notes || []) : Promise.resolve([])),
    open: (ref) => post({ type: 'open', ref: String(ref) }),
    on: (fn) => on('notes', fn),
  },
  ask: (id, spec) => {
    id = String(id);
    spec = spec || {};
    post({ type: 'ask', id, q: String(spec.q || id), options: Array.isArray(spec.options) ? spec.options.map(String) : undefined, recommend: typeof spec.recommend === 'number' ? spec.recommend : undefined, free: spec.free === true || undefined });
    if (answers[id]) return Promise.resolve(answers[id]);
    return new Promise((r) => (waiters[id] = waiters[id] || []).push(r));
  },
  answer: (id, value) => {
    id = String(id);
    answers[id] = { value: String(value), at: new Date().toISOString(), via: 'page' };
    post({ type: 'answer', id, value: String(value) });
    emit('answers', Object.assign({}, answers));
    settle(id);
  },
  answers: () => Object.assign({}, answers),
  report: (patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
    report = Object.assign({}, report, patch);
    if (shell) post({ type: 'report', patch });
    else if (window.hosCanvas && window.hosCanvas !== alias) window.hosCanvas.set(patch);
  },
  submit: () => {
    if (shell) post({ type: 'submit' });
    else if (window.hosCanvas && window.hosCanvas !== alias) window.hosCanvas.request();
  },
  on,
  size: () => {},
};
window.hos = hos;
if (!window.hosCanvas) window.hosCanvas = alias = { get state() { return report; }, set: hos.report, request: hos.submit, size: hos.size };
if (!shell) return;

const editable = (t) => !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''));
const anchorOf = () => {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const quote = sel.toString().trim();
  if (!quote) return null;
  const r = sel.getRangeAt(0);
  const before = document.createRange();
  const after = document.createRange();
  before.selectNodeContents(document.body);
  after.selectNodeContents(document.body);
  try { before.setEnd(r.startContainer, r.startOffset); after.setStart(r.endContainer, r.endOffset); } catch (e) {}
  const flat = (s) => s.replace(/\s+/g, ' ');
  const rect = r.getBoundingClientRect();
  return { quote: quote.slice(0, 1000), prefix: flat(before.toString()).slice(-32), suffix: flat(after.toString()).slice(0, 32), rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height } };
};
let chip = null;
const hideChip = () => { if (chip) chip.style.display = 'none'; };
const comment = () => {
  const a = anchorOf();
  if (!a) return false;
  hideChip();
  post(Object.assign({ type: 'anchor' }, a));
  return true;
};
const showChip = () => {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.toString().trim()) return hideChip();
  if (!chip) {
    chip = document.createElement('hos-chip');
    chip.style.cssText = 'position:fixed;z-index:2147483647;top:0;left:0;display:none';
    const root = chip.attachShadow({ mode: 'closed' });
    root.innerHTML = '<button type="button" style="font:600 12px/1 system-ui,sans-serif;padding:7px 11px;border-radius:999px;border:1px solid #2f5878;background:#14202b;color:#e6e9ee;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.45)">Comment (C)</button>';
    const button = root.querySelector('button');
    button.addEventListener('pointerdown', (e) => e.preventDefault());
    button.addEventListener('mousedown', (e) => e.preventDefault());
    button.addEventListener('click', comment);
    document.documentElement.appendChild(chip);
  }
  const range = sel.getRangeAt(0);
  const rects = range.getClientRects();
  const last = rects[rects.length - 1] || range.getBoundingClientRect();
  chip.style.left = Math.max(4, Math.min(innerWidth - 120, last.right - 40)) + 'px';
  chip.style.top = Math.max(4, Math.min(innerHeight - 40, last.bottom + 8)) + 'px';
  chip.style.display = 'block';
};
let chipTimer = 0;
const chipSoon = () => { clearTimeout(chipTimer); chipTimer = setTimeout(showChip, 150); };
document.addEventListener('selectionchange', chipSoon);
addEventListener('scroll', chipSoon, true);
addEventListener('contextmenu', (e) => { if (comment()) e.preventDefault(); });
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') post({ type: 'escape' });
  if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey && !editable(e.target) && comment()) e.preventDefault();
});

let painted = [];
const index = () => {
  let text = '';
  const nodes = [];
  const offs = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.parentNode.nodeName) ? 2 : 1) });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const s = n.data;
    for (let i = 0; i < s.length; i++) if (!/\s/.test(s[i])) { text += s[i]; nodes.push(n); offs.push(i); }
  }
  return { text, nodes, offs };
};
const find = (ix, a) => {
  const q = a.quote.replace(/\s+/g, '');
  if (!q) return null;
  const pre = (a.prefix || '').replace(/\s+/g, '');
  const suf = (a.suffix || '').replace(/\s+/g, '');
  let best = -1;
  let score = -1;
  for (let i = ix.text.indexOf(q); i >= 0; i = ix.text.indexOf(q, i + 1)) {
    let s = 0;
    while (s < pre.length && ix.text[i - 1 - s] === pre[pre.length - 1 - s]) s++;
    let t = 0;
    while (t < suf.length && ix.text[i + q.length + t] === suf[t]) t++;
    if (s + t > score) { score = s + t; best = i; }
  }
  if (best < 0) return null;
  const end = best + q.length - 1;
  const r = document.createRange();
  r.setStart(ix.nodes[best], ix.offs[best]);
  r.setEnd(ix.nodes[end], ix.offs[end] + 1);
  return r;
};
let styled = false;
const paint = () => {
  const ix = index();
  const found = [];
  const missing = [];
  painted = [];
  notes.forEach((n) => {
    if (!n.quote) return;
    const r = find(ix, n);
    if (r) { painted.push({ ref: n.ref, range: r }); found.push(n.ref); } else missing.push(n.ref);
  });
  if (window.CSS && CSS.highlights && window.Highlight) {
    if (!styled) {
      const style = document.createElement('style');
      style.textContent = '::highlight(hos-note){background-color:rgba(255,196,0,.32)}';
      document.head.appendChild(style);
      styled = true;
    }
    CSS.highlights.set('hos-note', new Highlight(...painted.map((p) => p.range)));
  }
  post({ type: 'painted', found, missing });
  return missing.length;
};
const paintSoon = () => {
  const run = () => { if (paint()) [600, 2000].forEach((ms) => setTimeout(paint, ms)); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
};
addEventListener('click', (e) => {
  if (!painted.length || !getSelection().isCollapsed) return;
  let at = null;
  if (document.caretRangeFromPoint) at = document.caretRangeFromPoint(e.clientX, e.clientY);
  else if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(e.clientX, e.clientY);
    if (p) { at = document.createRange(); at.setStart(p.offsetNode, p.offset); }
  }
  if (!at) return;
  const hit = painted.find((p) => { try { return p.range.isPointInRange(at.startContainer, at.startOffset); } catch (err) { return false; } });
  if (hit) post({ type: 'open', ref: hit.ref });
});

addEventListener('message', (e) => {
  const d = e.data;
  if (e.source !== parent || !d || d.hos !== 'page') return;
  if (d.type === 'result') {
    const w = waiting.get(d.req);
    if (!w) return;
    waiting.delete(d.req);
    if (d.error) w.reject(new Error(d.error));
    else w.resolve(d.value || {});
  } else if (d.type === 'init' || d.type === 'meta') {
    Object.assign(hos.meta, d.meta || {});
    emit('meta', hos.meta);
    if (d.answers) {
      Object.keys(d.answers).forEach((k) => { answers[k] = d.answers[k]; settle(k); });
      emit('answers', Object.assign({}, answers));
    }
    if (d.notes) { notes = d.notes; paintSoon(); emit('notes', notes); }
  } else if (d.type === 'paint') {
    notes = d.notes || [];
    paintSoon();
    emit('notes', notes);
  } else if (d.type === 'answered') {
    answers[d.id] = { value: d.value, at: d.at, via: d.via };
    emit('answers', Object.assign({}, answers));
    settle(d.id);
  } else if (d.type === 'sent') emit('sent', { chatId: d.chatId, spawned: d.spawned });
});
post({ type: 'ready' });
})();`;

const CHROME_OFF = /<meta\b(?=[^>]*\bname\s*=\s*["']?hos:chrome["'\s>])(?=[^>]*\bcontent\s*=\s*["']?off["'\s/>])[^>]*>/i;

export function chromeOff(html: string): boolean {
  const end = /<\/head\s*>|<body[\s>]/i.exec(html);
  return CHROME_OFF.test(end ? html.slice(0, end.index) : html);
}

export function withSdk(html: string, key: string | null): string {
  const script = `<script>${SDK.replace('__KEY__', JSON.stringify(key))}</script>`;
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? doctype[0] + script + html.slice(doctype[0].length) : script + html;
}
