import { useEffect, useState, type DragEvent, type ReactNode } from 'react';
import type { HomeLayoutItem, HomeWidgetsInfo, PrivateWidgetInfo, SourcesInfo, WidgetData } from '../../../src/api/types.js';
import { client, errorText, PHONE_QUERY, useMediaQuery } from '../lib.js';
import { IconButton } from '../shell/icons.js';
import { Notifications } from '../shell/Notifications.js';
import { NowLine } from '../shell/NowLine.js';
import type { State } from '../state.js';
import { Wrap } from '../topic/TopicHeader.js';
import { CalendarToday, CaptureBox, TodayTasks, UsageGauges } from './sections.js';

export const MINE = 'mine:';
const MAX_H = 8;

interface BuiltIn {
  title: string;
  about: string;
  w: number;
  h: number;
  bare?: boolean;
  needs?: (sources: SourcesInfo | undefined) => boolean;
  body: (state: State, parts: HomeParts) => ReactNode;
}

export interface HomeParts {
  needs: (always: boolean) => ReactNode;
  topics: () => ReactNode;
}

export const BUILT_IN: Record<string, BuiltIn> = {
  capture: { title: 'Capture', about: 'The capture box', w: 4, h: 1, bare: true, needs: (s) => !!s?.capture, body: (state) => <CaptureBox state={state} /> },
  needs: { title: 'Needs you', about: 'Blocked steps and questions waiting on you', w: 2, h: 3, body: (_, parts) => parts.needs(true) },
  today: { title: 'Today', about: 'Today’s tasks', w: 2, h: 4, needs: (s) => !!s?.tasks, body: (state) => <TodayTasks state={state} /> },
  topics: { title: 'Topics', about: 'Every topic, newest first', w: 2, h: 5, body: (_, parts) => parts.topics() },
  calendar: { title: 'Calendar', about: 'Today’s events', w: 2, h: 2, needs: (s) => !!s?.calendar, body: (state) => <CalendarToday state={state} /> },
  usage: { title: 'Usage', about: 'Claude limits', w: 2, h: 2, body: (state) => <UsageGauges state={state} /> },
  notifications: { title: 'Notifications', about: 'Notifications on this device', w: 2, h: 2, body: () => (
      <section className="home-blk" aria-labelledby="home-h-notify">
        <h2 id="home-h-notify">Notifications</h2>
        <Notifications />
      </section>
    ),
  },
  timetable: { title: 'Timetable', about: 'Now and next from your time blocks', w: 2, h: 1, needs: (s) => !!s?.calendar?.now, body: () => <NowLine variant="home" /> },
};

const ORDER = ['capture', 'needs', 'today', 'topics', 'calendar', 'usage', 'notifications'];

export function defaultLayout(sources: SourcesInfo | undefined): HomeLayoutItem[] {
  return ORDER.filter((id) => BUILT_IN[id]!.needs?.(sources) ?? true).map((id) => ({ id, w: BUILT_IN[id]!.w, h: BUILT_IN[id]!.h }));
}

function title(id: string, mine: PrivateWidgetInfo[]): string {
  if (id.startsWith(MINE)) return mine.find((w) => w.id === id.slice(MINE.length))?.title ?? id.slice(MINE.length);
  return BUILT_IN[id]?.title ?? id;
}

export function WidgetGrid({
  state,
  parts,
  layout,
  info,
  sources,
  editing,
  onChange,
}: {
  state: State;
  parts: HomeParts;
  layout: HomeLayoutItem[];
  info: HomeWidgetsInfo | undefined;
  sources: SourcesInfo | undefined;
  editing: boolean;
  onChange: (next: HomeLayoutItem[]) => void;
}) {
  const phone = useMediaQuery(PHONE_QUERY);
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const mine = info?.widgets ?? [];
  const shown = layout.filter((item) => item.id.startsWith(MINE) || (BUILT_IN[item.id] && (BUILT_IN[item.id]!.needs?.(sources) ?? true)));
  const move = (item: HomeLayoutItem, by: number) => {
    const other = shown[shown.indexOf(item) + by];
    if (!other) return;
    const next = [...layout];
    const [i, j] = [layout.indexOf(item), layout.indexOf(other)];
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange(next);
  };
  const resize = (i: number, dw: number, dh: number) =>
    onChange(layout.map((item, k) => (k === i ? { ...item, w: Math.min(4, Math.max(1, item.w + dw)), h: Math.min(MAX_H, Math.max(1, item.h + dh)) } : item)));
  const drop = (e: DragEvent, target: string) => {
    e.preventDefault();
    if (!drag || drag === target) return;
    const next = layout.filter((item) => item.id !== drag);
    next.splice(
      next.findIndex((item) => item.id === target),
      0,
      layout.find((item) => item.id === drag)!,
    );
    setDrag(null);
    setOver(null);
    onChange(next);
  };
  return (
    <div className={`home-widgets${editing ? ' editing' : ''}`} role="group" aria-label="Widgets">
      {shown.map((item) => {
        const i = layout.indexOf(item);
        const name = title(item.id, mine);
        const own = item.id.startsWith(MINE);
        const builtIn = BUILT_IN[item.id];
        return (
          <section
            key={item.id}
            className={`hw${builtIn?.bare ? ' bare' : ''}${drag === item.id ? ' dragging' : ''}${over === item.id && drag !== item.id ? ' drop' : ''}`}
            style={{ gridColumn: `span ${item.w}`, gridRow: `span ${item.h}` }}
            aria-label={`${name} widget`}
            data-widget={item.id}
            draggable={editing && !phone}
            onDragStart={(e) => {
              setDrag(item.id);
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', item.id);
            }}
            onDragOver={(e) => {
              if (!drag) return;
              e.preventDefault();
              setOver(item.id);
            }}
            onDrop={(e) => drop(e, item.id)}
            onDragEnd={() => {
              setDrag(null);
              setOver(null);
            }}
          >
            <div className="hw-body">{own ? <MineWidget id={item.id.slice(MINE.length)} info={mine.find((w) => w.id === item.id.slice(MINE.length))} /> : builtIn?.body(state, parts)}</div>
            {editing && (
              <div className="hw-edit" role="group" aria-label={`Edit ${name}`}>
                <IconButton className="hw-ib" label={`Move ${name} earlier`} tip="Move earlier" disabled={item === shown[0]} onClick={() => move(item, -1)}>
                  ←
                </IconButton>
                <IconButton className="hw-ib" label={`Move ${name} later`} tip="Move later" disabled={item === shown.at(-1)} onClick={() => move(item, 1)}>
                  →
                </IconButton>
                {phone ? (
                  <span className="hw-note">Sizes apply on a laptop</span>
                ) : (
                  <>
                    <IconButton className="hw-ib" label={`${name} narrower`} tip="Narrower" disabled={item.w === 1} onClick={() => resize(i, -1, 0)}>
                      −
                    </IconButton>
                    <span className="hw-sz">{item.w}/4</span>
                    <IconButton className="hw-ib" label={`${name} wider`} tip="Wider" disabled={item.w === 4} onClick={() => resize(i, 1, 0)}>
                      +
                    </IconButton>
                    <IconButton className="hw-ib" label={`${name} shorter`} tip="Shorter" disabled={item.h === 1} onClick={() => resize(i, 0, -1)}>
                      ▴
                    </IconButton>
                    <span className="hw-sz">h{item.h}</span>
                    <IconButton className="hw-ib" label={`${name} taller`} tip="Taller" disabled={item.h === MAX_H} onClick={() => resize(i, 0, 1)}>
                      ▾
                    </IconButton>
                  </>
                )}
                <IconButton className="hw-ib hw-x" icon="i-x" label={`Remove ${name}`} tip="Remove from Home" onClick={() => onChange(layout.filter((_, k) => k !== i))} />
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function span(ms: number): string {
  if (ms % 86_400_000 === 0) return ms === 86_400_000 ? 'a day' : `${ms / 86_400_000} days`;
  if (ms % 3_600_000 === 0) return ms === 3_600_000 ? 'an hour' : `${ms / 3_600_000} hours`;
  return `${Math.round(ms / 60_000)} min`;
}

function checked(at: number): string {
  const time = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return new Date(at).toDateString() === new Date().toDateString() ? `today ${time}` : `${new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

function MineWidget({ id, info }: { id: string; info: PrivateWidgetInfo | undefined }) {
  const [data, setData] = useState<WidgetData>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!info) return;
    let live = true;
    client.homeWidget(id).then(
      (next) => live && setData(next),
      (e: unknown) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [id, info]);
  const refresh = () => {
    setBusy(true);
    setError(undefined);
    client
      .homeWidget(id, true)
      .then(setData, (e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  const view = data?.view;
  return (
    <section className="home-blk" aria-labelledby={`home-h-w-${id}`}>
      <h2 id={`home-h-w-${id}`}>
        {info?.title ?? id}
        <span className="hw-mine" title="Your own widget, from your widgets folder">
          yours
        </span>
        {info && <IconButton className={`hw-ib hw-refresh${busy ? ' spin' : ''}`} icon="i-sync" label={`Refresh ${info.title}`} tip={`Refresh now. Opening Home also refreshes it once its data is older than ${span(info.everyMs)}.`} disabled={busy} onClick={refresh} />}
      </h2>
      {!info ? (
        <p className="home-empty">This widget is no longer in your widgets folder.</p>
      ) : !data && !error ? (
        <p className="home-empty">Loading…</p>
      ) : (
        <>
          {view?.text && <p className="hw-text">{view.text}</p>}
          {view?.gauges?.map((g, k) => (
            <div key={k} className="hw-gauge" aria-label={g.label}>
              <span>{g.label}</span>
              <b>{g.value ?? `${g.pct}%`}</b>
              <span className="home-bar" aria-hidden="true">
                <i className={g.pct >= 80 ? 'warn' : undefined} style={{ width: `${g.pct}%` }} />
              </span>
            </div>
          ))}
          {view?.rows && view.rows.length > 0 && (
            <ul className="home-list hw-rows">
              {view.rows.map((row, k) => (
                <li key={k}>
                  {row.tone && <span className={`hw-dot ${row.tone}`} aria-hidden="true" />}
                  <span className="hw-t">{row.text}</span>
                  {row.meta && <span className="hw-m">{row.meta}</span>}
                </li>
              ))}
            </ul>
          )}
          {view?.note && <p className="home-empty">{view.note}</p>}
          {data?.error && <p className="error-text">Last refresh failed: {data.error}</p>}
          {error && <p className="error-text">{error}</p>}
          {data?.at && (
            <p className="hw-foot">
              Checked {checked(data.at)} · refreshes after {span(info.everyMs)}
            </p>
          )}
        </>
      )}
    </section>
  );
}

export function AddWidget({
  layout,
  info,
  sources,
  onAdd,
  onClose,
}: {
  layout: HomeLayoutItem[];
  info: HomeWidgetsInfo | undefined;
  sources: SourcesInfo | undefined;
  onAdd: (item: HomeLayoutItem) => void;
  onClose: () => void;
}) {
  const on = new Set(layout.map((item) => item.id));
  const pick = (id: string, name: string, about: string, w: number, h: number, missing?: string) => (
    <button
      key={id}
      type="button"
      disabled={on.has(id) || !!missing}
      title={on.has(id) ? `${name} is on Home already` : (missing ?? `Add ${name} at the end of Home`)}
      onClick={() => onAdd({ id, w, h })}
    >
      <b>{name}</b>
      <small>{on.has(id) ? 'On Home already' : (missing ?? about)}</small>
    </button>
  );
  return (
    <Wrap onClose={onClose} role="dialog" label="Add a widget" className="home-gallery">
      <h2>
        Add a widget
        <IconButton className="icon-btn" icon="i-x" label="Close" tip="Close" autoFocus onClick={onClose} />
      </h2>
      <p className="home-empty">Widgets already on Home are greyed out. Remove one in edit mode and it comes back here.</p>
      <h3>Built in</h3>
      <div className="hw-gal">
        {Object.entries(BUILT_IN).map(([id, w]) => pick(id, w.title, w.about, w.w, w.h, (w.needs?.(sources) ?? true) ? undefined : 'Needs a source hos doesn’t have here'))}
      </div>
      <h3>Yours (private, only on this hos)</h3>
      <div className="hw-gal">{info?.widgets.map((w) => pick(`${MINE}${w.id}`, w.title, w.about || 'Your own widget', w.w, w.h))}</div>
      {!info?.folder ? (
        <p className="home-empty">
          Set <code>home.widgets_dir</code> in your settings file to add your own widgets, one <code>.mjs</code> file each.
        </p>
      ) : (
        info.widgets.length === 0 && (
          <p className="home-empty">
            No widgets in <code>{info.folder}</code> yet. Each <code>.mjs</code> file there is one widget.
          </p>
        )
      )}
      {info?.problems.map((problem) => (
        <p key={problem} className="error-text">
          {problem}
        </p>
      ))}
    </Wrap>
  );
}
