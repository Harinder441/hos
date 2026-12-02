import { expect, test } from 'vitest';
import { canonicalTool as openCodeTool, permissionRequest } from '../src/harnesses/opencode/tools.js';
import { canonicalTool as piTool, PI_DEFERRED_PLACEHOLDER } from '../src/harnesses/pi/tools.js';
import { EDIT_TOOL_FIELDS, SHELL_TOOLS } from '../src/harnesses/tools.js';

const PI: Array<[string, Record<string, unknown>, string, Record<string, unknown>]> = [
  ['read', { path: 'a.ts', offset: 1, limit: 20 }, 'Read', { file_path: 'a.ts', offset: 1, limit: 20 }],
  ['write', { path: 'a.ts', content: 'x' }, 'Write', { file_path: 'a.ts', content: 'x' }],
  ['edit', { path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] }, 'Edit', { file_path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] }],
  ['bash', { command: 'ls', timeout: 5 }, 'Bash', { command: 'ls', timeout: 5 }],
  ['powershell', { command: 'dir' }, 'Bash', { command: 'dir' }],
  ['grep', { pattern: 'x', path: 'src', glob: '*.ts', ignoreCase: true }, 'Grep', { pattern: 'x', path: 'src', glob: '*.ts', ignoreCase: true }],
  ['find', { pattern: '*.ts', path: 'src', limit: 5 }, 'Glob', { pattern: '*.ts', path: 'src', limit: 5 }],
  ['ls', { path: 'src', limit: 5 }, 'LS', { path: 'src', limit: 5 }],
  ['mcp__hos__progress_read', {}, 'mcp__hos__progress_read', {}],
  ['mcp__github__list_prs', { repo: 'x' }, 'mcp__github__list_prs', { repo: 'x' }],
];

test.each(PI)('Pi %s maps to its hos tool name and input fields', (native, input, name, mapped) => {
  expect(piTool(native, input)).toEqual({ name, input: mapped });
});

test("Pi's deferred-tool placeholder maps to null, and an unknown tool keeps its name", () => {
  expect(piTool(PI_DEFERRED_PLACEHOLDER, {})).toBeNull();
  expect(piTool('codemode', { code: '1' })).toEqual({ name: 'codemode', input: { code: '1' } });
  expect(piTool('read', undefined)).toEqual({ name: 'Read', input: {} });
});

const OPENCODE: Array<[string, Record<string, unknown>, string, Record<string, unknown>]> = [
  ['read', { path: 'a.ts', offset: 1, limit: 9 }, 'Read', { file_path: 'a.ts', offset: 1, limit: 9 }],
  ['write', { path: 'a.ts', content: 'x' }, 'Write', { file_path: 'a.ts', content: 'x' }],
  ['edit', { path: 'a.ts', oldString: 'a', newString: 'b', replaceAll: true }, 'Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b', replace_all: true }],
  ['patch', { path: 'a.ts', patch: '@@' }, 'Edit', { file_path: 'a.ts', patch: '@@' }],
  ['glob', { pattern: '*.ts', path: 'src', hidden: true, limit: 3 }, 'Glob', { pattern: '*.ts', path: 'src', hidden: true, limit: 3 }],
  ['grep', { pattern: 'x', path: 'src', include: '*.ts', literal: true, caseSensitive: false, limit: 3 }, 'Grep', { pattern: 'x', path: 'src', glob: '*.ts', literal: true, caseSensitive: false, limit: 3 }],
  ['shell', { command: 'env', workdir: 'src', timeout: 5, background: true }, 'Bash', { command: 'env', workdir: 'src', timeout: 5, run_in_background: true }],
  ['webfetch', { url: 'https://x.dev', format: 'markdown', timeout: 5 }, 'WebFetch', { url: 'https://x.dev', format: 'markdown', timeout: 5 }],
  ['websearch', { query: 'pi sdk' }, 'WebSearch', { query: 'pi sdk' }],
  ['subagent', { agent: 'general', description: 'd', prompt: 'p' }, 'Agent', { subagent_type: 'general', description: 'd', prompt: 'p' }],
  ['question', { questions: [] }, 'AskUserQuestion', { questions: [] }],
  ['skill', { id: 'handoff' }, 'Skill', { skill: 'handoff' }],
  ['hos_progress_read', {}, 'mcp__hos__progress_read', {}],
  ['hos_task_claim', { task: 'T4' }, 'mcp__hos__task_claim', { task: 'T4' }],
  ['execute', { code: '1' }, 'execute', { code: '1' }],
  ['generate_image', { prompt: 'p' }, 'generate_image', { prompt: 'p' }],
  ['generate_video', { prompt: 'p' }, 'generate_video', { prompt: 'p' }],
  ['automation_list', {}, 'automation_list', {}],
  ['opencode_models', { query: 'x' }, 'opencode_models', { query: 'x' }],
  ['opencode_read_mcp_resource', { server: 'hos', uri: 'u' }, 'opencode_read_mcp_resource', { server: 'hos', uri: 'u' }],
];

test.each(OPENCODE)('OpenCode %s maps to its hos tool name and input fields', (native, input, name, mapped) => {
  expect(openCodeTool(native, input)).toEqual({ name, input: mapped });
});

test('OpenCode splits <server>_<tool> only for configured MCP servers, longest name first, with unsupported characters as _', () => {
  expect(openCodeTool('docs_search', { q: 1 }, ['hos', 'docs'])).toEqual({ name: 'mcp__docs__search', input: { q: 1 } });
  expect(openCodeTool('docs_search', { q: 1 })).toEqual({ name: 'docs_search', input: { q: 1 } });
  expect(openCodeTool('my_docs_search', {}, ['my', 'my_docs'])).toEqual({ name: 'mcp__my_docs__search', input: {} });
  expect(openCodeTool('dev_radius_ping', {}, ['dev-radius'])).toEqual({ name: 'mcp__dev-radius__ping', input: {} });
});

test("every mapped edit tool carries hos's write-scope field and every shell maps to a hos shell tool", () => {
  for (const [native, input] of [['write', { path: 'a' }], ['edit', { path: 'a' }]] as const) {
    for (const mapped of [piTool(native, input)!, openCodeTool(native, input)]) expect(mapped.input[EDIT_TOOL_FIELDS[mapped.name]!]).toBe('a');
  }
  expect(SHELL_TOOLS).toContain(piTool('bash', {})!.name);
  expect(SHELL_TOOLS).toContain(openCodeTool('shell', {}).name);
});

const asked = (action: string, resources: string[], id = 'toolu_2') => ({ id: 'per_1', sessionID: 'ses_1', action, resources, source: { type: 'tool', messageID: 'msg_1', id } });

test('a permission.asked edit plus its session.tool.called write becomes a Write request with file_path, keyed by the tool call id', () => {
  const request = permissionRequest(asked('edit', ['blocked.txt']), { id: 'toolu_2', name: 'write', input: { path: 'blocked.txt', content: 'x' } });
  expect(request).toEqual({ toolUseId: 'toolu_2', tool: 'Write', input: { file_path: 'blocked.txt', content: 'x' }, title: 'edit: blocked.txt' });
});

test('a shell ask uses the called input, an MCP ask maps to mcp__hos__*, and an unmatched or missing call falls back to the action and resources', () => {
  expect(permissionRequest(asked('shell', ['env'], 'toolu_3'), { id: 'toolu_3', name: 'shell', input: { command: 'env' } })).toMatchObject({ tool: 'Bash', input: { command: 'env' } });
  expect(permissionRequest(asked('hos_progress_read', ['*'], 'toolu_1'), { id: 'toolu_1', input: {} })).toMatchObject({ toolUseId: 'toolu_1', tool: 'mcp__hos__progress_read', input: {} });
  expect(permissionRequest(asked('edit', ['a.ts']), { id: 'toolu_other', name: 'write', input: { path: 'b.ts' } })).toMatchObject({ tool: 'Edit', input: { file_path: 'a.ts' } });
  expect(permissionRequest(asked('shell', ['git status', 'git diff']))).toMatchObject({ tool: 'Bash', input: { command: 'git status\ngit diff' } });
  expect(permissionRequest({ id: 'per_9', sessionID: 'ses_1', action: 'external_directory', resources: ['/etc/*'] })).toEqual({
    toolUseId: 'per_9',
    tool: 'external_directory',
    input: { resources: ['/etc/*'] },
    title: 'external_directory: /etc/*',
  });
});

test('F1: an edit or shell ask from a native tool the map does not know still becomes Edit with file_path or Bash with command', () => {
  expect(permissionRequest(asked('edit', ['/repo/a.ts']), { id: 'toolu_2', name: 'mystery_patch', input: { patchText: '@@' } })).toMatchObject({ tool: 'Edit', input: { file_path: '/repo/a.ts', patchText: '@@' } });
  expect(permissionRequest(asked('edit', ['/repo/b.ts']), { id: 'toolu_2', input: {} })).toMatchObject({ tool: 'Edit', input: { file_path: '/repo/b.ts' } });
  expect(permissionRequest(asked('shell', ['rm -rf x'], 'toolu_9'), { id: 'toolu_9', name: 'terminal_run', input: { cmd: 'rm -rf x' } })).toMatchObject({ tool: 'Bash', input: { command: 'rm -rf x', cmd: 'rm -rf x' } });
  expect(permissionRequest(asked('shell', ['ls'], 'toolu_9'), { id: 'toolu_9', name: 'shell', input: { command: 'ls -la' } })).toMatchObject({ tool: 'Bash', input: { command: 'ls -la' } });
});
