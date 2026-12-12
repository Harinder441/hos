import { useState } from 'react';
import type { Task, TaskPatch, TaskPriority } from '../../../src/api/types.js';
import { client, useAction } from '../lib.js';
import { needsYou, topicTabs, type NeedsItem } from '../model/index.js';
import { ShapeMark, type SignShape } from '../shell/icons.js';
import { MoreButton, useMenu } from '../shell/Menu.js';
import { topicHref } from '../shell/routes.js';
import type { State } from '../state.js';

type Status = 'blocked' | 'open' | 'done';

interface Step {
  key: string;
  status: Status;
  priority: TaskPriority;
  kind: string;
  text: string;
  chatId: string | null;
  at: number;
  task?: Task;
}

const ORDER: Record<Status, number> = { blocked: 0, open: 1, done: 2 };
const SHAPE: Record<Status, SignShape> = { blocked: 's-needs', open: 's-queued', done: 's-rest' };
const STATUS: Record<Status, string> = { blocked: 'Blocked', open: 'Open', done: 'Done' };
const KIND: Record<NeedsItem['kind'], string> = { plan: 'Plan', question: 'Question', approval: 'Approval', step: 'Step', task: 'Task' };

export function topicSteps(state: State, topicId: string, tasks: Task[]): Step[] {
  const asks = needsYou(state)
    .filter((item) => item.topicId === topicId && item.kind !== 'step' && item.kind !== 'task')
    .map((item): Step => ({ key: item.id, status: 'blocked', priority: 1, kind: KIND[item.kind], text: item.text, chatId: item.chatId, at: item.at }));
  const fromTasks = tasks.flatMap((task): Step[] => {
    if (task.step && task.state !== 'dropped') {
      const status: Status = task.state === 'blocked' ? 'blocked' : task.state === 'done' ? 'done' : 'open';
      return [{ key: task.ref, status, priority: task.priority, kind: 'Step', text: task.title, chatId: task.createdByChat, at: task.createdAt, task }];
    }
    if (!task.step && task.state === 'blocked') {
      return [{ key: task.ref, status: 'blocked', priority: task.priority, kind: `Task ${task.ref}`, text: task.question ?? task.title, chatId: task.claimedBy ?? task.createdByChat, at: task.createdAt, task }];
    }
    return [];
  });
  return [...asks, ...fromTasks].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.priority - b.priority || a.at - b.at);
}

export function stepCounts(steps: Step[]): { blocked: number; open: number } {
  return { blocked: steps.filter((s) => s.status === 'blocked').length, open: steps.filter((s) => s.status === 'open').length };
}

export function StepsPanel({ topicId, state, steps }: { topicId: string; state: State; steps: Step[] }) {
  const [openKey, setOpenKey] = useState<string>();
  const [showDone, setShowDone] = useState(false);
  const tabs = topicTabs(state, topicId);
  const who = (chatId: string | null) => {
    const lineage = chatId ? state.chats[chatId]?.lineageId : undefined;
    return tabs.find((tab) => lineage && state.chats[tab.chatId]?.lineageId === lineage)?.title ?? 'A chat';
  };
  const { blocked, open } = stepCounts(steps);
  const done = steps.filter((s) => s.status === 'done').length;
  const shown = steps.filter((s) => showDone || s.status !== 'done');
  return (
    <div className="panel-body tasks steps">
      <div className="tasks-sum">
        <span>
          {blocked} blocked · {open} open
        </span>
        <label className="steps-done" title="Show steps you have done">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
          Show done{done > 0 ? ` (${done})` : ''}
        </label>
      </div>
      {shown.length === 0 ? (
        <p className="panel-none">Nothing for you here. A chat files a step when it needs you.</p>
      ) : (
        <ul className="tasks-list" aria-label="Your steps">
          {shown.map((step) => (
            <StepRow key={step.key} topicId={topicId} step={step} by={who(step.chatId)} open={openKey === step.key} onToggle={() => setOpenKey(openKey === step.key ? undefined : step.key)} onDone={() => setOpenKey(undefined)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function StepRow(props: { topicId: string; step: Step; by: string; open: boolean; onToggle: () => void; onDone: () => void }) {
  const { topicId, step, by, open } = props;
  const { error, busy, run } = useAction();
  const [note, setNote] = useState('');
  const task = step.task;
  const patch = (body: TaskPatch) => run(() => client.updateTask(topicId, task!.ref, body));
  const menu = useMenu(`Step ${step.key}`, [{ label: 'Priority', choices: ([1, 2, 3] as const).map((p) => ({ label: `P${p}`, on: step.priority === p, onSelect: () => void patch({ priority: p }) })) }]);
  const sub = step.status === 'blocked' ? `${by} is waiting` : step.status === 'open' ? `from ${by}, nothing waits` : 'done';
  const first = step.text.split('\n')[0]!;
  const finish = async (body: TaskPatch) => {
    if (await patch(body)) props.onDone();
  };
  return (
    <li className={`task step st-${step.status}${open ? ' open' : ''}`} aria-label={`${STATUS[step.status]} P${step.priority} ${first}`}>
      <div className="task-row">
        <button type="button" className="task-main" aria-expanded={open} title={`${STATUS[step.status]}: ${first}`} onClick={props.onToggle}>
          <span className={`task-pri mono${step.priority === 1 ? ' p1' : ''}`} title={task ? 'Priority, P1 is highest' : 'A chat is waiting: P1'}>
            P{step.priority}
          </span>
          <ShapeMark shape={SHAPE[step.status]} />
          <span className="step-txt">
            <span className="task-title">{first}</span>
            <small>
              {STATUS[step.status]} · {step.kind} · {sub}
            </small>
          </span>
        </button>
        {task && step.status !== 'done' ? <MoreButton label={`More for ${first}`} tip="Change the priority" menu={menu} /> : <span />}
      </div>
      {menu.element}
      {error && <p className="error task-error">{error}</p>}
      {open && (
        <div className="task-detail" role="group" aria-label="Step details">
          {step.text !== first && <p className="step-full">{step.text}</p>}
          {!task && (
            <>
              <p className="muted">Answer it in the chat; the step closes when you do.</p>
              <div className="task-acts">
                <a className="btn go" href={topicHref(topicId, step.chatId)} onClick={props.onDone}>
                  Open in chat
                </a>
              </div>
            </>
          )}
          {task?.step && step.status !== 'done' && (
            <>
              {step.status === 'blocked' && (
                <label className="task-evidence">
                  <span className="task-l">Reply to {by} (optional)</span>
                  <input value={note} autoComplete="off" placeholder="A result or a code; it goes to the chat, not onto the step" onChange={(e) => setNote(e.target.value)} />
                </label>
              )}
              <div className="task-acts">
                <button type="button" className="btn go" disabled={busy} title={step.status === 'blocked' ? `Wakes ${by} with your reply` : 'Nothing waits on it'} onClick={() => void finish({ state: 'done', ...(note.trim() ? { note: note.trim() } : {}) })}>
                  Mark done
                </button>
              </div>
            </>
          )}
          {task && !task.step && (
            <div className="task-acts">
              <button type="button" className="btn go" title="Mark answered; the task resumes" disabled={busy} onClick={() => void finish({ state: task.claimedBy ? 'claimed' : 'open' })}>
                Answered → back to work
              </button>
              {step.chatId && (
                <a className="btn" href={topicHref(topicId, step.chatId)}>
                  Open in chat
                </a>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}
