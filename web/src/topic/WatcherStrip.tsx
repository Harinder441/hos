import { useState } from 'react';
import { PHONE_QUERY, useMediaQuery } from '../lib.js';
import { chatShells, type Shell, type State } from '../state.js';
import { clockTime, elapsed, useNow, watchEnd, watchTone, WatchSign } from './timeline.js';

type Watcher = Shell & { taskId: string };

function note(shell: Watcher): string | undefined {
  if (shell.status === 'running' || shell.endedAt === undefined) return undefined;
  const when = `${watchEnd(shell)} at ${clockTime(shell.endedAt, true)}`;
  return shell.midTurn ? `${when} · the chat is mid-turn and reads it when the current step ends` : `${when} · the chat reads it on its next turn`;
}

function Row({ shell, now }: { shell: Watcher; now: number }) {
  const tone = watchTone(shell.status);
  const status = shell.status === 'running' ? 'running' : watchEnd(shell).toLowerCase();
  const told = note(shell);
  return (
    <div className={`wrow ${tone}`} title={[told, shell.outputFile && `Output: ${shell.outputFile}`].filter(Boolean).join('\n') || undefined}>
      <WatchSign tone={tone} label={status} />
      <span className="desc">{shell.description}</span>
      <span className="took">{elapsed((shell.endedAt ?? now) - shell.startedAt)}</span>
      <span className={`st ${tone}`}>{status}</span>
      {shell.lastLine && (
        <span className="wout" title={shell.lastLine}>
          <code>{shell.lastLine}</code>
          {shell.status === 'running' && shell.lastLineAt !== undefined && <span className="age">{elapsed(now - shell.lastLineAt)} ago</span>}
        </span>
      )}
      {told && <span className="wnote">{told}</span>}
    </div>
  );
}

export function WatcherStrip({ chatId, state }: { chatId: string; state: State }) {
  const shells = chatShells(state, chatId);
  const running = shells.filter((shell) => shell.status === 'running').length;
  const now = useNow(running > 0);
  const phone = useMediaQuery(PHONE_QUERY);
  const [open, setOpen] = useState(false);
  if (!shells.length) return null;
  const folds = shells.length >= 3 || (phone && shells.length > 1);
  const longest = Math.max(...shells.map((shell) => (shell.endedAt ?? now) - shell.startedAt));
  const ended = shells.length - running;
  return (
    <section className="watch" aria-label="Watching">
      {folds && (
        <button type="button" className="wsum" aria-expanded={open} onClick={() => setOpen(!open)}>
          <WatchSign tone={running ? 'run' : watchTone(shells.at(-1)!.status)} label={running ? 'running' : 'ended'} />
          <span>
            <b>{running} watching</b>
            {ended ? ` · ${ended} ended` : ''} · longest {elapsed(longest)}
          </span>
          <span className="st run">{open ? 'fold' : 'expand'}</span>
        </button>
      )}
      {(!folds || open) && shells.map((shell) => <Row key={shell.taskId} shell={shell} now={now} />)}
    </section>
  );
}
