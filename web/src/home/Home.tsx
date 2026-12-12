import { useEffect, useRef, useState } from 'react';
import type { HomeLayoutItem, HomeWidgetsInfo } from '../../../src/api/types.js';
import { client, errorText, PHONE_QUERY, useMediaQuery } from '../lib.js';
import { useSources } from '../sources.js';
import { needsYou, topicRows, type NeedsItem, type TopicRow, type WorkspaceChip } from '../model/index.js';
import { Icon, IconButton, ShapeMark } from '../shell/icons.js';
import { nextNeedsHref, useShell } from '../shell/Layout.js';
import { NameText } from '../shell/Naming.js';
import { useOwner } from '../topic/catalog.js';
import { Notifications } from '../shell/Notifications.js';
import { topicHref } from '../shell/routes.js';
import { NowLine } from '../shell/NowLine.js';
import type { State } from '../state.js';
import '../styles/home.css';
import { AlertBanner, CalendarToday, CaptureBox, TodayTasks, UsageGauges } from './sections.js';
import { AddWidget, defaultLayout, WidgetGrid, type HomeParts } from './widgets.js';

const KIND: Record<NeedsItem['kind'], string> = { plan: 'Plan', question: 'Question', approval: 'Approval', step: 'Step', task: 'Task' };

const NO_WIDGETS: HomeWidgetsInfo = { layout: null, folder: null, widgets: [], problems: [] };

function today(timeZone: string | undefined): string {
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone }).format(new Date()).replace(',', '');
}

export function Home({ state }: { state: State }) {
  const shell = useShell();
  const phone = useMediaQuery(PHONE_QUERY);
  const zone = useOwner()?.timezone;
  const sources = useSources();
  const rows = topicRows(state);
  const titles = new Map(rows.map((row) => [row.id, row.title]));
  const needs = needsYou(state);
  const [info, setInfo] = useState<HomeWidgetsInfo>();
  const [draft, setDraft] = useState<HomeLayoutItem[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean }>();
  const addButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    client.homeWidgets().then(
      (next) => live && setInfo(next),
      () => live && setInfo(NO_WIDGETS),
    );
    return () => {
      live = false;
    };
  }, []);
  const editing = draft !== null;
  const layout = draft ?? info?.layout ?? null;
  const parts: HomeParts = {
    needs: (always) =>
      (always || needs.length > 0) && (
        <section className="home-blk" aria-labelledby="home-h-needs">
          <h2 id="home-h-needs">
            Needs you
            {needs.length > 0 && (
              <a className="home-r" href={nextNeedsHref(state)} title="Open the next thing waiting on you">
                Next one <kbd aria-hidden="true">⌘⌥L</kbd>
              </a>
            )}
          </h2>
          {needs.length === 0 ? (
            <p className="home-empty">Nothing waits on you.</p>
          ) : (
            <ul className="home-list" aria-label="Needs you">
              {needs.map((item) => (
                <li key={item.id}>
                  <a className="home-need" href={topicHref(item.topicId, item.chatId)}>
                    <ShapeMark shape="s-needs" className="home-sign" />
                    <span className="home-k">{KIND[item.kind]}</span>
                    <span className="home-txt">{item.text}</span>
                    <span className="home-in-topic">{titles.get(item.topicId) ?? ''}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      ),
    topics: () => (
      <section className="home-blk" aria-labelledby="home-h-topics">
        <h2 id="home-h-topics">Topics</h2>
        {rows.length === 0 ? (
          <p className="home-empty">
            No topics yet. <a href="#/new">Start a new chat</a> and hos names the topic from your prompt.
          </p>
        ) : (
          <ul className="home-list" aria-label="Topics">
            {rows.map((row) => (
              <TopicLine key={row.id} row={row} />
            ))}
          </ul>
        )}
      </section>
    ),
  };
  const save = (next: HomeLayoutItem[] | null, text: string) => {
    client.saveHomeLayout(next).then(
      (saved) => {
        setInfo((had) => ({ ...(had ?? NO_WIDGETS), layout: saved.layout }));
        setDraft(null);
        setNote({ text, error: false });
      },
      (e: unknown) => setNote({ text: errorText(e), error: true }),
    );
  };
  const startEdit = () => {
    setNote(undefined);
    setDraft(layout ?? defaultLayout(sources));
  };
  return (
    <div className="home">
      <AlertBanner state={state} />
      <div className="home-in">
        <div className="home-head">
          <IconButton className="icon-btn menu-btn" icon="i-menu" label="Open navigation" tip="Open the sidebar" onClick={shell.openSide} />
          <h1>{today(zone)}</h1>
          <span className="home-acts">
            {editing ? (
              <>
                <button type="button" className="btn quiet" title="Go back to the standard Home" onClick={() => save(null, 'Home is back to the standard layout.')}>
                  Reset
                </button>
                <button
                  ref={addButton}
                  type="button"
                  className="btn"
                  title="Add a widget to Home"
                  onClick={() => {
                    setAdding(true);
                    client.homeWidgets().then(setInfo, () => {});
                  }}
                >
                  Add widget
                </button>
                <button type="button" className="btn go" aria-pressed="true" title="Save this layout" onClick={() => save(draft, 'Layout saved for you.')}>
                  Done
                </button>
              </>
            ) : (
              <button type="button" className="btn quiet" aria-pressed="false" title="Move, resize, add or remove widgets on Home" disabled={!info || !sources} onClick={startEdit}>
                Edit
              </button>
            )}
          </span>
        </div>
        {note && (
          <p className={`home-capture-note${note.error ? ' error-text' : ''}`} role="status">
            {note.text}
          </p>
        )}
        {!info ? null : layout ? (
          <>
            {phone && !layout.some((item) => item.id === 'timetable') && <NowLine variant="home" />}
            <WidgetGrid state={state} parts={parts} layout={layout} info={info} sources={sources} editing={editing} onChange={setDraft} />
          </>
        ) : (
          <>
            {phone && <NowLine variant="home" />}
            <CaptureBox state={state} />
            <div className="home-grid">
              <div>
                {parts.needs(false)}
                {parts.topics()}
                <Notifications />
              </div>
              <div>
                <TodayTasks state={state} />
                <CalendarToday state={state} />
                <UsageGauges state={state} />
              </div>
            </div>
          </>
        )}
      </div>
      {adding && layout && (
        <AddWidget
          layout={layout}
          info={info}
          sources={sources}
          onClose={() => {
            setAdding(false);
            addButton.current?.focus();
          }}
          onAdd={(item) => {
            setDraft([...layout, item]);
            setAdding(false);
            addButton.current?.focus();
          }}
        />
      )}
    </div>
  );
}

const MAX_CHIPS = 6;

function TopicLine({ row }: { row: TopicRow }) {
  const shown = row.workspaces.length > MAX_CHIPS ? row.workspaces.slice(0, MAX_CHIPS - 1) : row.workspaces;
  const rest = row.workspaces.slice(shown.length);
  return (
    <li>
      <a className={`home-topic${row.unseen ? ' unseen' : ''}`} href={topicHref(row.id)}>
        <span className="home-dot" {...(row.unseen ? { role: 'img', 'aria-label': 'Unseen' } : { 'aria-hidden': true })} />
        <span className="home-t">
          <NameText text={row.title} naming={row.naming} />
        </span>
        <span className="home-chips">
          {shown.map((chip) => (
            <Chip key={chip.id} chip={chip} />
          ))}
          {rest.length > 0 && (
            <span className="home-chip" title={rest.map(chipTitle).join('\n')}>
              +{rest.length}
            </span>
          )}
        </span>
      </a>
    </li>
  );
}

function chipTitle(chip: WorkspaceChip): string {
  return `${chip.repo}${chip.kind === 'worktree' ? `, worktree ${chip.branch ?? ''}` : ', root checkout'}`;
}

function Chip({ chip }: { chip: WorkspaceChip }) {
  return (
    <span className="home-chip" title={chipTitle(chip)}>
      {chip.kind === 'worktree' && <Icon id="i-branch" />}
      {chip.repo}
    </span>
  );
}
