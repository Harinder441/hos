import { useEffect, useState } from 'react';
import { videoHref, type HosEvent, type PanelWorkspace, type TopicFile, type TopicFileKind, type TopicFileList } from '../../../src/api/types.js';
import { chatLabel, client, errorText } from '../lib.js';
import type { State } from '../state.js';
import { Markdown } from './markdown.js';
import { fileRoots } from './timeline.js';

const FILE_OPEN_EVENT = 'hos:file-open';
const LIST_POLL_MS = 10_000;
const FILE_POLL_MS = 4_000;

export interface OpenedFile {
  path: string;
  by: string | null;
  at: number;
}

interface Row {
  key: string;
  path: string;
  label: string;
  kind: TopicFileKind | 'other';
  meta: string;
  code?: { root: string; file: string };
  deleted?: boolean;
}

export function onFileOpenEvent(event: HosEvent): void {
  if (event.type === 'file.open') dispatchEvent(new CustomEvent(FILE_OPEN_EVENT, { detail: event }));
}

export function useFileOpened(topicId: string, listener: (opened: OpenedFile) => void): void {
  useEffect(() => {
    const handle = (e: Event) => {
      const event = (e as CustomEvent<Extract<HosEvent, { type: 'file.open' }>>).detail;
      if (event.topicId === topicId) listener({ path: event.path, by: event.chatId, at: Date.now() });
    };
    addEventListener(FILE_OPEN_EVENT, handle);
    return () => removeEventListener(FILE_OPEN_EVENT, handle);
  });
}

export function useTopicFiles(topicId: string, reload: number, shown: boolean): { list: TopicFileList | undefined; error: string | undefined } {
  const [list, setList] = useState<TopicFileList>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    const load = () =>
      client.topicFiles(topicId).then(
        (next) => {
          if (!live) return;
          setList(next);
          setError(undefined);
        },
        (e) => live && setError(errorText(e)),
      );
    void load();
    const timer = shown ? setInterval(() => document.visibilityState === 'visible' && void load(), LIST_POLL_MS) : undefined;
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [topicId, reload, shown]);
  return { list, error };
}

export function changedRows(workspaces: PanelWorkspace[]): Row[] {
  return workspaces.flatMap((ws) =>
    ws.changed.files.map((file) => ({
      key: `${ws.workspaceId}:${file.path}`,
      path: `${ws.path}/${file.path}`,
      label: `${ws.repo} · ${file.path}`,
      kind: kindOf(file.path),
      meta: file.status === 'deleted' ? 'deleted' : `+${file.additions} −${file.deletions}`,
      code: { root: ws.path, file: file.path },
      deleted: file.status === 'deleted',
    })),
  );
}

function kindOf(path: string): TopicFileKind | 'other' {
  const ext = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'csv') return 'csv';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'mp4' || ext === 'm4v' || ext === 'webm' || ext === 'mov') return 'video';
  return 'other';
}

function badge(row: Pick<Row, 'kind' | 'path'>): string {
  if (row.kind === 'markdown') return 'md';
  return /\.([^./]+)$/.exec(row.path)?.[1]?.toLowerCase().slice(0, 4) ?? 'file';
}

function ago(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function FilesPanel(props: {
  topicId: string;
  state: State;
  list: TopicFileList | undefined;
  error: string | undefined;
  workspaces: PanelWorkspace[];
  opened: OpenedFile | null;
  onOpen: (opened: OpenedFile | null) => void;
}) {
  const { list, opened, onOpen } = props;
  const [filter, setFilter] = useState('');
  const brain = props.state.projects.find((project) => project.brain)?.path;
  const now = Date.now();
  const workRows: Row[] = (list?.files ?? []).map((file) => ({
    key: file.path,
    path: `${list!.root}/${file.path}`,
    label: file.path,
    kind: file.kind === 'text' ? 'other' : file.kind,
    meta: ago(file.mtime, now),
    ...(brain && list?.root?.startsWith(`${brain}/`) ? { code: { root: brain, file: `${list.root.slice(brain.length + 1)}/${file.path}` } } : {}),
  }));
  const wsRows = changedRows(props.workspaces);
  if (opened) {
    const row = [...workRows, ...wsRows].find((candidate) => candidate.path === opened.path);
    return <FileView topicId={props.topicId} state={props.state} opened={opened} code={row?.code} label={row?.label} onBack={() => onOpen(null)} />;
  }
  const q = filter.trim().toLowerCase();
  const match = (row: Row) => !q || row.label.toLowerCase().includes(q);
  const shownWork = workRows.filter(match);
  const shownWs = wsRows.filter(match);
  const rowButton = (row: Row) => {
    const cells = (
      <>
        <span className="files-type">{badge(row)}</span>
        <span className="path">{row.label}</span>
        <span className="files-meta">{row.meta}</span>
      </>
    );
    return (
      <li key={row.key}>
        {row.deleted ? (
          <div className="panel-file files-row files-gone" title="Deleted in this workspace">
            {cells}
          </div>
        ) : (
          <button type="button" className="panel-file files-row" aria-label={`Open ${row.label}`} onClick={() => onOpen({ path: row.path, by: null, at: Date.now() })}>
            {cells}
          </button>
        )}
      </li>
    );
  };
  return (
    <div className="panel-body files">
      <div className="files-filter">
        <input type="search" aria-label="Filter files" placeholder="Filter files" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="panel-sub files-group">
        <span>Work folder{list?.workDir ? ` · ${list.workDir}/` : ''}</span>
      </div>
      {!list ? (
        props.error ? (
          <p className="panel-error error">{props.error}</p>
        ) : (
          <p className="panel-none" role="status">
            Loading…
          </p>
        )
      ) : !list.root ? (
        <p className="panel-none">This topic has no work folder.</p>
      ) : shownWork.length ? (
        <ul className="files-list" aria-label="Work folder files">
          {shownWork.map(rowButton)}
        </ul>
      ) : (
        <p className="panel-none">{q ? 'No match.' : 'No files yet.'}</p>
      )}
      {list?.more && <p className="panel-none">Showing the newest 500 files.</p>}
      <div className="panel-sub files-group">
        <span>Changed in workspaces</span>
      </div>
      {shownWs.length ? (
        <ul className="files-list" aria-label="Changed workspace files">
          {shownWs.map(rowButton)}
        </ul>
      ) : (
        <p className="panel-none">{q && wsRows.length ? 'No match.' : 'No changes against the base.'}</p>
      )}
    </div>
  );
}

function FileView(props: { topicId: string; state: State; opened: OpenedFile; code: Row['code']; label: string | undefined; onBack: () => void }) {
  const { topicId, opened } = props;
  const [file, setFile] = useState<TopicFile>();
  const [updated, setUpdated] = useState<number>();
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  useEffect(() => {
    let live = true;
    let mtime: number | undefined;
    setFile(undefined);
    setUpdated(undefined);
    setError(undefined);
    setNote(undefined);
    const load = () =>
      client.topicFile(topicId, opened.path).then(
        (next) => {
          if (!live) return;
          if (mtime !== undefined && next.mtime !== mtime) setUpdated(Date.now());
          if (mtime !== next.mtime) setFile(next);
          mtime = next.mtime;
          setError(undefined);
        },
        (e) => live && setError(errorText(e)),
      );
    void load();
    const timer = setInterval(() => document.visibilityState === 'visible' && void load(), FILE_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [topicId, opened.path, opened.at]);
  const act = (run: () => Promise<unknown>) => {
    setNote(undefined);
    run().catch((e: unknown) => setNote(errorText(e)));
  };
  const copy = () => act(() => navigator.clipboard.writeText(opened.path).then(() => setNote('Copied')));
  const codeView = (code: NonNullable<Row['code']>) =>
    act(async () => {
      const tab = window.open('', '_blank');
      try {
        const { url } = await client.openCodeView(code.root, code.file);
        if (tab) {
          tab.opener = null;
          tab.location.href = url;
        } else window.open(url, '_blank', 'noopener');
      } catch (e) {
        tab?.close();
        throw e;
      }
    });
  const openTab = () =>
    act(async () => {
      const tab = window.open('', '_blank');
      try {
        const page = await client.openFile(opened.path, { topic: topicId });
        const url = new URL(page.view ?? page.url, location.href).href;
        if (tab) {
          tab.opener = null;
          tab.location.href = url;
        } else window.open(url, '_blank', 'noopener');
      } catch (e) {
        tab?.close();
        throw e;
      }
    });
  const by = updated
    ? `updated ${ago(updated, Date.now())}`
    : opened.by
      ? `opened by ${chatLabel(props.state, opened.by)} · ${ago(opened.at, Date.now())}`
      : null;
  const name = props.label ?? opened.path.split('/').pop()!;
  return (
    <div className="panel-body files">
      <div className="files-head">
        <div className="files-tools">
          <button type="button" className="btn files-btn" onClick={props.onBack}>
            ← All files
          </button>
          <button type="button" className="btn files-btn" title={opened.path} onClick={copy}>
            Copy path
          </button>
          {props.code && file?.kind !== 'html' && file?.kind !== 'video' && (
            <button type="button" className="btn files-btn" onClick={() => codeView(props.code!)}>
              Open in Code view
            </button>
          )}
        </div>
        <span className="files-name mono" title={opened.path}>
          {name}
        </span>
        {by && (
          <span className="files-by" role="status">
            {by}
          </span>
        )}
        {note && (
          <span className="files-note" role="status">
            {note}
          </span>
        )}
      </div>
      {error ? (
        <p className="panel-error error">{error}</p>
      ) : !file ? (
        <p className="panel-none" role="status">
          Loading…
        </p>
      ) : file.kind === 'html' ? (
        <div className="files-html">
          <p>HTML pages open in their own tab.</p>
          <button type="button" className="btn" onClick={openTab}>
            Open in a new tab ↗
          </button>
        </div>
      ) : file.kind === 'video' ? (
        <div className="files-html">
          <p>Videos open on their review page: pin comments at a moment, then submit them to a chat.</p>
          <a className="btn" href={videoHref(topicId, opened.path)} target="_blank" rel="noopener">
            Open the review page ↗
          </a>
        </div>
      ) : file.text === null ? (
        <p className="panel-none">This file is {file.note ?? 'not shown here'}.</p>
      ) : file.kind === 'markdown' ? (
        <div className="files-doc prose" key={file.mtime}>
          <Markdown text={file.text} files={{ ...fileRoots(props.state, topicId), topic: topicId }} />
        </div>
      ) : file.kind === 'csv' ? (
        <div className="files-doc prose" key={file.mtime}>
          <CsvTable text={file.text} />
        </div>
      ) : (
        <pre className="files-doc files-text mono" key={file.mtime}>
          {file.text}
        </pre>
      )}
    </div>
  );
}

const CSV_ROWS = 500;

function CsvTable({ text }: { text: string }) {
  const rows = parseCsv(text);
  const [head, ...body] = rows;
  if (!head) return <p className="panel-none">Empty file.</p>;
  return (
    <div className="md-table">
      <table>
        <thead>
          <tr>
            {head.map((cell, i) => (
              <th key={i}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.slice(0, CSV_ROWS).map((row, r) => (
            <tr key={r}>
              {row.map((cell, i) => (
                <td key={i}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {body.length > CSV_ROWS && <p className="panel-none">Showing the first {CSV_ROWS} of {body.length} rows.</p>}
    </div>
  );
}

export function parseCsv(raw: string): string[][] {
  const text = raw.replace(/^﻿/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}
