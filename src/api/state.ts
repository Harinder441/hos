import type {
  ActionClass,
  ActionRun,
  ApprovalDecision,
  BusOutcome,
  Chat,
  ChatLink,
  ChatState,
  ContextSlice,
  DiffAction,
  HosEvent,
  InboxItem,
  Lock,
  DevServer,
  Project,
  ShellEnd,
  SubagentEnd,
  Task,
  Topic,
  Workspace,
  Worktree,
} from './types.js';

export type TimelineItem =
  | {
      kind: 'message';
      id: string;
      role: 'user' | 'hos' | 'chat' | 'assistant' | 'error';
      text: string;
      done: boolean;
      at: number;
      attachments?: Array<{ name: string; path: string }>;
      canvas?: string;
    }
  | { kind: 'thinking'; id: string; text: string; done: boolean }
  | { kind: 'tool'; id: string; name: string; input: string; output?: string; isError?: boolean; parent?: string }
  | {
      kind: 'approval';
      id: string;
      tool: string;
      title?: string;
      input: string;
      actionClass: ActionClass | null;
      reason: string;
      createdAt: number;
      decision?: ApprovalDecision | 'cancelled';
    }
  | { kind: 'policy'; id: string; tool: string; decision: 'approve' | 'deny'; reason: string }
  | { kind: 'bus'; id: string; tool: string; outcome: BusOutcome; tokens: number; message?: string }
  | { kind: 'lifecycle'; id: string; text: string }
  | { kind: 'divider'; id: string; text: string; at: number }
  | { kind: 'watch'; id: string; description: string; status: Shell['status']; reason?: 'restart'; took?: number; at: number };

export interface Shell {
  chatId: string;
  description: string;
  toolUseId?: string;
  outputFile?: string;
  status: 'running' | ShellEnd | 'ended';
  reason?: 'restart';
  summary?: string;
  startedAt: number;
  endedAt?: number;
  midTurn?: boolean;
  lastLine?: string;
  lastLineAt?: number;
}

export interface Subagent {
  chatId: string;
  description: string;
  agentType: string | null;
  depth: number;
  prompt: string;
  status: 'running' | SubagentEnd;
  startedAt: number;
  endedAt?: number;
  tokens: number;
  tools: number;
  durationMs: number;
  lastTool: string | null;
  summary: string;
}

export interface DiffActionNote {
  seq: number;
  action: DiffAction;
  state: 'done' | 'failed' | 'denied';
  detail: string;
}

export interface State {
  lastSeq: number;
  projects: Project[];
  worktrees: Record<string, Worktree>;
  topics: Record<string, Topic>;
  workspaces: Record<string, Workspace>;
  chats: Record<string, Chat>;
  timeline: Record<string, TimelineItem[]>;
  subagents: Record<string, Subagent>;
  shells: Record<string, Shell>;
  inbox: Record<string, InboxItem>;
  diffActions: Record<string, DiffActionNote>;
  terminals: Record<string, string>;
  servers: DevServer[];
  actionRuns: Record<string, ActionRun>;
  holds: Record<string, { priority: number; reason: string }>;
  pending: Record<string, string>;
  refreshing: Record<string, true>;
  locks: Record<string, Lock>;
  tasks: Record<string, Task>;
  workspaceGitSeq: Record<string, number>;
  diagramSeq: number;
  canvasSeq: Record<string, number>;
  links: Record<string, ChatLink[]>;
  context: Record<string, { tokens: number; handoff: number; breakdown?: ContextSlice[] }>;
}

export interface Snapshot {
  seq: number;
  state: State;
}

export const initialState: State = {
  lastSeq: 0,
  projects: [],
  worktrees: {},
  topics: {},
  workspaces: {},
  chats: {},
  timeline: {},
  subagents: {},
  shells: {},
  inbox: {},
  diffActions: {},
  terminals: {},
  servers: [],
  actionRuns: {},
  holds: {},
  pending: {},
  refreshing: {},
  locks: {},
  tasks: {},
  workspaceGitSeq: {},
  diagramSeq: 0,
  canvasSeq: {},
  links: {},
  context: {},
};

export function applyEvents(state: State, events: readonly HosEvent[]): State {
  return events.reduce(applyEvent, state);
}

export function applyEvent(state: State, event: HosEvent): State {
  if (event.seq <= state.lastSeq) return state;
  const next = applyToRest(state, event);
  const entry = timelineEntry(state, event, (chatId, id) => find(state, chatId, id));
  return entry ? upsert(next, entry.chatId, entry.item) : next;
}

// Same timeline as applyEvents(initialState, events).timeline[chatId], in time linear in the events.
export function foldChatTimeline(events: readonly HosEvent[], chatId: string): TimelineItem[] {
  const lists = new Map<string, { items: TimelineItem[]; at: Map<string, number> }>();
  const listFor = (id: string) => {
    let list = lists.get(id);
    if (!list) lists.set(id, (list = { items: [], at: new Map() }));
    return list;
  };
  let state = initialState;
  for (const event of events) {
    if (event.seq <= state.lastSeq) continue;
    const entry = timelineEntry(state, event, (id, itemId) => {
      const list = lists.get(id);
      const index = list?.at.get(itemId);
      return index === undefined ? undefined : list!.items[index];
    });
    state = applyToRest(state, event);
    if (!entry) continue;
    const list = listFor(entry.chatId);
    const index = list.at.get(entry.item.id);
    if (index === undefined) {
      list.at.set(entry.item.id, list.items.length);
      list.items.push(entry.item);
    } else list.items[index] = entry.item;
  }
  return lists.get(chatId)?.items ?? [];
}

type Lookup = (chatId: string, id: string) => TimelineItem | undefined;

function timelineEntry(state: State, event: HosEvent, existingItem: Lookup): { chatId: string; item: TimelineItem } | null {
  const at = (chatId: string, item: TimelineItem) => ({ chatId, item });
  const noted = (chatId: string, text: string) => at(chatId, { kind: 'lifecycle', id: `lifecycle-${event.seq}`, text });
  switch (event.type) {
    case 'chat.error':
      return at(event.chatId, { kind: 'message', id: `error-${event.seq}`, role: 'error', text: event.message, done: true, at: event.ts });
    case 'message.user':
      return at(event.chatId, {
        kind: 'message',
        id: event.messageId,
        role: event.from ?? 'user',
        text: event.text,
        done: true,
        at: event.ts,
        ...(event.attachments?.length ? { attachments: event.attachments } : {}),
        ...(event.canvas ? { canvas: event.canvas } : {}),
      });
    case 'message.delta': {
      const existing = existingItem(event.chatId, event.messageId);
      const text = (existing?.kind === 'message' ? existing.text : '') + event.text;
      return at(event.chatId, { kind: 'message', id: event.messageId, role: 'assistant', text, done: false, at: event.ts });
    }
    case 'message.completed':
      return at(event.chatId, { kind: 'message', id: event.messageId, role: 'assistant', text: event.text, done: true, at: event.ts });
    case 'thinking.delta': {
      const existing = existingItem(event.chatId, event.thinkingId);
      const text = (existing?.kind === 'thinking' ? existing.text : '') + event.text;
      return at(event.chatId, { kind: 'thinking', id: event.thinkingId, text, done: false });
    }
    case 'thinking.completed':
      return at(event.chatId, { kind: 'thinking', id: event.thinkingId, text: event.text, done: true });
    case 'tool.started':
      return at(event.chatId, {
        kind: 'tool',
        id: event.toolUseId,
        name: event.name,
        input: event.input,
        ...(event.parentToolUseId ? { parent: event.parentToolUseId } : {}),
      });
    case 'tool.completed': {
      const existing = existingItem(event.chatId, event.toolUseId);
      if (existing?.kind !== 'tool') return null;
      return at(event.chatId, { ...existing, output: event.output, isError: event.isError });
    }
    case 'approval.requested':
      if (event.chatId === null) return null;
      return at(event.chatId, {
        kind: 'approval',
        id: event.approvalId,
        tool: event.tool,
        ...(event.title ? { title: event.title } : {}),
        input: event.input,
        actionClass: event.actionClass,
        reason: event.reason,
        createdAt: event.ts,
      });
    case 'approval.resolved': {
      if (event.chatId === null) return null;
      const existing = existingItem(event.chatId, event.approvalId);
      if (existing?.kind !== 'approval') return null;
      return at(event.chatId, { ...existing, decision: event.decision });
    }
    case 'approval.policy':
      if (event.chatId === null) return null;
      return at(event.chatId, {
        kind: 'policy',
        id: event.approvalId,
        tool: event.tool,
        decision: event.decision,
        reason: event.reason,
      });
    case 'bus.call':
      return at(event.chatId, {
        kind: 'bus',
        id: `bus-${event.seq}`,
        tool: event.tool,
        outcome: event.outcome,
        tokens: event.tokens,
        ...(event.message ? { message: event.message } : {}),
      });
    case 'chat.restarted':
      return noted(event.chatId, 'Restarted by you');
    case 'chat.browser':
      return noted(event.chatId, `Browser turned ${event.on ? 'on' : 'off'} by you · applies from the chat’s next call`);
    case 'chat.profile':
      return noted(
        event.chatId,
        event.queued ? `Profile switch to ${event.to} queued · after this turn` : `Profile: ${event.from} → ${event.to} · by you · restarted on the same session`,
      );
    case 'context.refresh_failed':
      return noted(event.chatId, `Context refresh cancelled: ${event.problems.join('; ')}`);
    case 'context.refreshed':
      return at(event.chatId, { kind: 'divider', id: `divider-${event.seq}`, text: 'Context refreshed', at: event.ts });
    case 'handoff.requested':
      return noted(event.chatId, `Handoff requested · into ${event.dir}`);
    case 'handoff.rejected':
      return noted(event.chatId, `Handoff rejected${event.final ? ' again; salvaging' : ''}: ${event.problems.join('; ')}`);
    case 'handoff.completed': {
      const { handoff } = event;
      const how = handoff.kind === 'agent' ? 'written by the chat' : `salvaged by hos (${handoff.reason})`;
      return noted(event.chatId, `Handed off to generation ${handoff.generation + 1}, ${how} · ${handoff.path}`);
    }
    case 'context.compacted':
      return noted(event.chatId, event.blocked ? 'Native compaction blocked by hos' : 'Native compaction ran');
    case 'workspace.picked': {
      if (!event.chatId) return null;
      const where = `${event.purpose === 'read' ? 'Reading' : 'Working in'} ${event.repo} · ${event.branch ?? state.workspaces[event.workspaceId]?.name ?? 'detached'}`;
      const setting = event.setup === 'pending' || event.setup === 'running' ? ' · setting up…' : '';
      return noted(event.chatId, `${where}${setting}${event.rule ? ` · Brain rule: ${event.rule}` : ''}`);
    }
    case 'chat.links':
      return event.chatId && event.note ? noted(event.chatId, event.note) : null;
    case 'shell.started':
      return at(event.chatId, { kind: 'watch', id: `watch-${event.seq}`, description: event.description, status: 'running', at: event.ts });
    case 'shell.finished': {
      const shell = state.shells[event.taskId];
      return at(event.chatId, {
        kind: 'watch',
        id: `watch-${event.seq}`,
        description: shell?.description ?? event.taskId,
        status: event.status ?? 'ended',
        ...(event.reason ? { reason: event.reason } : {}),
        ...(shell ? { took: event.ts - shell.startedAt } : {}),
        at: event.ts,
      });
    }
  }
  return null;
}

function applyToRest(state: State, event: HosEvent): State {
  const next = { ...state, lastSeq: event.seq };
  switch (event.type) {
    case 'project.created':
      return { ...next, projects: [...state.projects, event.project] };
    case 'project.updated':
      return { ...next, projects: state.projects.map((p) => (p.id === event.project.id ? event.project : p)) };
    case 'project.removed':
      return {
        ...next,
        projects: state.projects.filter((p) => p.id !== event.projectId),
        worktrees: Object.fromEntries(Object.entries(state.worktrees).filter(([, w]) => w.projectId !== event.projectId)),
      };
    case 'worktree.updated':
      return { ...next, worktrees: { ...state.worktrees, [event.worktree.path]: event.worktree } };
    case 'worktree.removed': {
      const { [event.path]: _removed, ...worktrees } = state.worktrees;
      return { ...next, worktrees };
    }
    case 'topic.created':
    case 'topic.updated':
      return { ...next, topics: { ...state.topics, [event.topic.id]: event.topic } };
    case 'workspace.created':
    case 'workspace.updated':
      return { ...next, workspaces: { ...state.workspaces, [event.workspace.id]: event.workspace } };
    case 'chat.created':
      return { ...next, chats: { ...state.chats, [event.chat.id]: event.chat } };
    case 'chat.state': {
      const chat = state.chats[event.chatId];
      if (!chat) return next;
      const turnEnded = IN_TURN.has(chat.state) && !IN_TURN.has(event.state);
      const shells = turnEnded || CLOSED.has(event.state) ? readShells(state.shells, chat.id) : state.shells;
      return { ...next, chats: { ...state.chats, [chat.id]: { ...chat, state: event.state } }, shells };
    }
    case 'shell.started': {
      const shell: Shell = {
        chatId: event.chatId,
        description: event.description,
        ...(event.toolUseId ? { toolUseId: event.toolUseId } : {}),
        ...(event.outputFile ? { outputFile: event.outputFile } : {}),
        status: 'running',
        startedAt: event.ts,
      };
      return { ...next, shells: { ...state.shells, [event.taskId]: shell } };
    }
    case 'shell.finished': {
      const shell = state.shells[event.taskId];
      if (!shell) return next;
      const ended: Shell = {
        ...shell,
        status: event.status ?? 'ended',
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.summary ? { summary: event.summary } : {}),
        endedAt: event.ts,
        midTurn: IN_TURN.has(state.chats[event.chatId]?.state ?? 'idle'),
      };
      return { ...next, shells: { ...state.shells, [event.taskId]: ended } };
    }
    case 'shell.output': {
      const shell = state.shells[event.taskId];
      return shell ? { ...next, shells: { ...state.shells, [event.taskId]: { ...shell, lastLine: event.line, lastLineAt: event.ts } } } : next;
    }
    case 'subagent.started': {
      const subagent: Subagent = {
        chatId: event.chatId,
        description: event.description,
        agentType: event.agentType,
        depth: event.depth,
        prompt: event.prompt,
        status: 'running',
        startedAt: event.ts,
        tokens: 0,
        tools: 0,
        durationMs: 0,
        lastTool: null,
        summary: '',
      };
      return { ...next, subagents: { ...state.subagents, [event.toolUseId]: subagent } };
    }
    case 'subagent.progress': {
      const subagent = state.subagents[event.toolUseId];
      if (!subagent) return next;
      const { tokens, tools, durationMs, lastTool } = event;
      return { ...next, subagents: { ...state.subagents, [event.toolUseId]: { ...subagent, tokens, tools, durationMs, lastTool } } };
    }
    case 'subagent.finished': {
      const subagent = state.subagents[event.toolUseId];
      if (!subagent) return next;
      const ended = {
        ...subagent,
        status: event.status,
        summary: event.summary,
        endedAt: event.ts,
        tokens: event.tokens ?? subagent.tokens,
        tools: event.tools ?? subagent.tools,
        durationMs: event.durationMs ?? subagent.durationMs,
      };
      return { ...next, subagents: { ...state.subagents, [event.toolUseId]: ended } };
    }
    case 'approval.requested':
      if (event.chatId === null) {
        const item: InboxItem = {
          id: event.approvalId,
          kind: 'approval',
          chatId: null,
          ...(event.topicId ? { topicId: event.topicId } : {}),
          ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
          title: event.title ?? event.tool,
          detail: event.input,
          state: 'open',
          createdAt: event.ts,
          actionClass: event.actionClass,
        };
        return { ...next, inbox: { ...state.inbox, [item.id]: item } };
      }
      return next;
    case 'approval.resolved': {
      if (event.chatId === null) {
        const item = state.inbox[event.approvalId];
        return item ? { ...next, inbox: { ...state.inbox, [item.id]: { ...item, state: 'done' } } } : next;
      }
      return next;
    }
    case 'chat.takeover':
      return { ...next, terminals: { ...state.terminals, [event.chatId]: event.terminal } };
    case 'chat.handback': {
      const { [event.chatId]: _handedBack, ...terminals } = state.terminals;
      return { ...next, terminals };
    }
    case 'diff.action': {
      const note = { seq: event.seq, action: event.action, state: event.state, detail: event.detail };
      return { ...next, diffActions: { ...state.diffActions, [event.workspaceId]: note } };
    }
    case 'action.run':
      return { ...next, actionRuns: { ...state.actionRuns, [event.run.id]: event.run } };
    case 'action.output': {
      const run = state.actionRuns[event.runId];
      return run ? { ...next, actionRuns: { ...state.actionRuns, [run.id]: { ...run, output: run.output + event.text } } } : next;
    }
    case 'inbox.added':
    case 'inbox.updated':
      return { ...next, inbox: { ...state.inbox, [event.item.id]: event.item } };
    case 'servers.updated':
      return { ...next, servers: event.servers };
    case 'chat.queued':
      return { ...next, holds: { ...state.holds, [event.chatId]: { priority: event.priority, reason: event.reason } } };
    case 'chat.pending': {
      const lineageId = state.chats[event.chatId]?.lineageId ?? event.chatId;
      return { ...next, pending: event.text ? { ...state.pending, [lineageId]: event.text } : without(state.pending, lineageId) };
    }
    case 'chat.suspended': {
      const chat = state.chats[event.chatId];
      return chat ? { ...next, chats: { ...state.chats, [chat.id]: { ...chat, suspended: event.suspended } } } : next;
    }
    case 'context.refresh_requested':
      return { ...next, refreshing: { ...state.refreshing, [event.chatId]: true } };
    case 'context.refresh_failed':
    case 'context.refreshed':
      return { ...next, refreshing: without(state.refreshing, event.chatId) };
    case 'lock.acquired':
      return { ...next, locks: { ...state.locks, [event.lock.id]: event.lock } };
    case 'lock.released': {
      const { [event.lock.id]: _released, ...locks } = state.locks;
      return { ...next, locks };
    }
    case 'task.updated':
      return { ...next, tasks: { ...state.tasks, [`${event.task.topicId}:${event.task.ref}`]: event.task } };
    case 'workspace.deleted': {
      const workspaces = { ...state.workspaces };
      delete workspaces[event.workspaceId];
      return { ...next, workspaces };
    }
    case 'workspace.git':
      return { ...next, workspaceGitSeq: { ...state.workspaceGitSeq, [event.workspaceId]: event.seq } };
    case 'diagram.changed':
      return { ...next, diagramSeq: event.seq };
    case 'canvas.created':
    case 'canvas.updated':
    case 'canvas.submitted':
      return { ...next, canvasSeq: { ...state.canvasSeq, [`${event.topicId}/${event.ref}`]: event.seq } };
    case 'chat.pick': {
      const chat = state.chats[event.chatId];
      return chat ? { ...next, chats: { ...state.chats, [chat.id]: { ...chat, model: event.model, effort: event.effort } } } : next;
    }
    case 'chat.browser': {
      const chat = state.chats[event.chatId];
      return chat ? { ...next, chats: { ...state.chats, [chat.id]: { ...chat, chrome: event.on } } } : next;
    }
    case 'chat.profile': {
      const chat = state.chats[event.chatId];
      return chat && !event.queued ? { ...next, chats: { ...state.chats, [chat.id]: { ...chat, profile: event.to } } } : next;
    }
    case 'chat.titled': {
      const chat = state.chats[event.chatId];
      return chat ? { ...next, chats: { ...state.chats, [chat.id]: { ...chat, title: event.title, naming: event.naming } } } : next;
    }
    case 'chat.tab': {
      const chat = state.chats[event.chatId];
      return chat ? { ...next, chats: { ...state.chats, [chat.id]: { ...chat, tabClosed: event.closed } } } : next;
    }
    case 'chat.notify': {
      const chat = state.chats[event.chatId];
      return chat ? { ...next, chats: { ...state.chats, [chat.id]: { ...chat, notify: event.notify } } } : next;
    }
    case 'topic.tabs': {
      const topic = state.topics[event.topicId];
      return topic ? { ...next, topics: { ...state.topics, [topic.id]: { ...topic, tabOrder: event.order } } } : next;
    }
    case 'chat.links':
      return { ...next, links: { ...state.links, [event.lineageId]: event.links } };
    case 'context.usage':
      return { ...next, context: { ...state.context, [event.chatId]: { ...state.context[event.chatId], tokens: event.tokens, handoff: event.limits.handoff } } };
    case 'context.breakdown': {
      const known = state.context[event.chatId] ?? { tokens: 0, handoff: 0 };
      return { ...next, context: { ...state.context, [event.chatId]: { ...known, breakdown: event.categories } } };
    }
  }
  return next;
}

const IN_TURN = new Set<ChatState>(['running', 'handing_off']);
const CLOSED = new Set<ChatState>(['done', 'failed', 'killed', 'archived', 'handed_off']);

function readShells(shells: Record<string, Shell>, chatId: string): Record<string, Shell> {
  const read = Object.entries(shells).filter(([, shell]) => shell.chatId === chatId && shell.status !== 'running');
  if (!read.length) return shells;
  const kept = { ...shells };
  for (const [taskId] of read) delete kept[taskId];
  return kept;
}

export function chatShells(state: State, chatId: string): Array<Shell & { taskId: string }> {
  return Object.entries(state.shells)
    .filter(([, shell]) => shell.chatId === chatId)
    .map(([taskId, shell]) => ({ ...shell, taskId }))
    .sort((a, b) => a.startedAt - b.startedAt);
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _gone, ...rest } = record;
  return rest;
}

export function lineageHeads(state: State, topicId: string): Chat[] {
  return Object.values(state.chats).filter((c) => c.topicId === topicId && c.generation === 1);
}

const lineages = new WeakMap<State['chats'], Map<string, Chat[]>>();

export function lineageChats(state: State, chat: Chat): Chat[] {
  let index = lineages.get(state.chats);
  if (!index) {
    index = new Map();
    for (const c of Object.values(state.chats)) {
      const list = index.get(c.lineageId);
      if (list) list.push(c);
      else index.set(c.lineageId, [c]);
    }
    for (const list of index.values()) list.sort((a, b) => a.generation - b.generation);
    lineages.set(state.chats, index);
  }
  return index.get(chat.lineageId) ?? [];
}

const openInboxes = new WeakMap<State['timeline'], { inbox: State['inbox']; open: InboxItem[] }>();

export function openInbox(state: State): InboxItem[] {
  const known = openInboxes.get(state.timeline);
  if (known?.inbox === state.inbox) return known.open;
  const open = findOpenInbox(state);
  openInboxes.set(state.timeline, { inbox: state.inbox, open });
  return open;
}

function findOpenInbox(state: State): InboxItem[] {
  const approvals = Object.entries(state.timeline).flatMap(([chatId, items]) =>
    items.flatMap((item): InboxItem[] =>
      item.kind === 'approval' && !item.decision
        ? [
            {
              id: item.id,
              kind: 'approval',
              chatId,
              title: item.title ?? item.tool,
              detail: item.input,
              state: 'open',
              createdAt: item.createdAt,
              actionClass: item.actionClass,
            },
          ]
        : [],
    ),
  );
  const others = Object.values(state.inbox).filter((item) => item.state === 'open');
  return [...approvals, ...others].sort((a, b) => b.createdAt - a.createdAt);
}

function find(state: State, chatId: string, id: string): TimelineItem | undefined {
  return state.timeline[chatId]?.findLast((item) => item.id === id);
}

function upsert(state: State, chatId: string, item: TimelineItem): State {
  const items = state.timeline[chatId] ?? [];
  const index = items.findLastIndex((i) => i.id === item.id);
  const updated = index === -1 ? [...items, item] : items.with(index, item);
  return { ...state, timeline: { ...state.timeline, [chatId]: updated } };
}
