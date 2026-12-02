import type { PermissionRequest } from '../../adapters/agent-runtime.js';
import { asInput } from '../pi/tools.js';
import { EDIT_TOOL_FIELDS, HOS_TOOL_PREFIX, mcpTool, SHELL_TOOLS, TOOL, type CanonicalTool } from '../tools.js';

type Input = Record<string, unknown>;

const same = (input: Input): Input => input;

function rename(fields: Record<string, string>): (input: Input) => Input {
  return (input) => Object.fromEntries(Object.entries(input).map(([key, value]) => [fields[key] ?? key, value]));
}

const filePath = rename({ path: 'file_path' });

const OPENCODE_TOOLS: Record<string, [string, (input: Input) => Input]> = {
  read: [TOOL.read, filePath],
  write: [TOOL.write, filePath],
  edit: [TOOL.edit, rename({ path: 'file_path', oldString: 'old_string', newString: 'new_string', replaceAll: 'replace_all' })],
  patch: [TOOL.edit, filePath],
  glob: [TOOL.glob, same],
  grep: [TOOL.grep, rename({ include: 'glob' })],
  shell: [TOOL.bash, rename({ background: 'run_in_background' })],
  webfetch: [TOOL.webFetch, same],
  websearch: [TOOL.webSearch, same],
  subagent: [TOOL.agent, rename({ agent: 'subagent_type' })],
  question: ['AskUserQuestion', same],
  skill: ['Skill', rename({ id: 'skill' })],
};

const ACTION_TOOLS: Record<string, string> = {
  read: 'read',
  edit: 'edit',
  glob: 'glob',
  grep: 'grep',
  shell: 'shell',
  webfetch: 'webfetch',
  websearch: 'websearch',
  subagent: 'subagent',
  skill: 'skill',
  question: 'question',
};

export const HOS_MCP_SERVER = HOS_TOOL_PREFIX.slice('mcp__'.length, -'__'.length);

// OpenCode names an MCP tool `<server>_<tool>`, so only configured server names can be split off safely.
export function canonicalTool(nativeName: string, input: unknown, mcpServers: readonly string[] = [HOS_MCP_SERVER]): CanonicalTool {
  const known = OPENCODE_TOOLS[nativeName];
  if (known) return { name: known[0], input: known[1](asInput(input)) };
  const server = [...mcpServers].sort((a, b) => b.length - a.length).find((s) => nativeName.startsWith(`${mcpName(s)}_`));
  if (server) return { name: mcpTool(server, nativeName.slice(mcpName(server).length + 1)), input: asInput(input) };
  return { name: nativeName, input: asInput(input) };
}

function mcpName(server: string): string {
  return server.replace(/[^A-Za-z0-9_]/g, '_');
}

export interface OpenCodePermissionAsked {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  metadata?: Record<string, unknown>;
  source?: { type: string; messageID?: string; id: string };
}

export interface OpenCodeToolCall {
  id: string;
  name?: string;
  input: unknown;
}

function fallbackInput(asked: OpenCodePermissionAsked): Input {
  const first = asked.resources[0];
  if (asked.action === 'edit' || asked.action === 'read') return first ? { path: first } : {};
  if (asked.action === 'shell') return { command: asked.resources.join('\n') };
  if (asked.action === 'webfetch') return first ? { url: first } : {};
  return { resources: asked.resources };
}

// An edit or shell ask whose tool the map doesn't know still reaches hos's write-scope and shell rules.
function failClosed(asked: OpenCodePermissionAsked, tool: CanonicalTool): CanonicalTool {
  if (asked.action === 'edit') {
    const field = EDIT_TOOL_FIELDS[tool.name];
    if (!field) return { name: TOOL.edit, input: { ...tool.input, file_path: asked.resources[0] ?? '' } };
    if (typeof tool.input[field] !== 'string' || !tool.input[field]) return { name: tool.name, input: { ...tool.input, [field]: asked.resources[0] ?? '' } };
  }
  if (asked.action === 'shell' && (!SHELL_TOOLS.includes(tool.name) || typeof tool.input.command !== 'string')) {
    const command = typeof tool.input.command === 'string' ? tool.input.command : asked.resources.join('\n');
    return { name: TOOL.bash, input: { ...tool.input, command } };
  }
  return tool;
}

export function permissionRequest(asked: OpenCodePermissionAsked, call?: OpenCodeToolCall, mcpServers?: readonly string[]): PermissionRequest {
  const matched = call && asked.source?.id === call.id ? call : undefined;
  const native = matched?.name ?? ACTION_TOOLS[asked.action] ?? asked.action;
  const tool = failClosed(asked, canonicalTool(native, matched ? matched.input : fallbackInput(asked), mcpServers));
  return {
    toolUseId: asked.source?.id ?? asked.id,
    tool: tool.name,
    input: tool.input,
    title: `${asked.action}: ${asked.resources.join(', ')}`,
  };
}
