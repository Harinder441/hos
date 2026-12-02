import { TOOL, type CanonicalTool } from '../tools.js';

type Input = Record<string, unknown>;

export const PI_DEFERRED_PLACEHOLDER = '__pi_deferred_placeholder__';

const same = (input: Input): Input => input;

function withFilePath(input: Input): Input {
  const { path, ...rest } = input;
  return path === undefined ? rest : { file_path: path, ...rest };
}

const PI_TOOLS: Record<string, [string, (input: Input) => Input]> = {
  read: [TOOL.read, withFilePath],
  write: [TOOL.write, withFilePath],
  edit: [TOOL.edit, withFilePath],
  bash: [TOOL.bash, same],
  powershell: [TOOL.bash, same],
  grep: [TOOL.grep, same],
  find: [TOOL.glob, same],
  ls: ['LS', same],
};

export function asInput(input: unknown): Input {
  return input && typeof input === 'object' && !Array.isArray(input) ? { ...(input as Input) } : {};
}

// Returns null for Pi's deferred-tool placeholder, which is never a real call.
export function canonicalTool(nativeName: string, input: unknown): CanonicalTool | null {
  if (nativeName === PI_DEFERRED_PLACEHOLDER) return null;
  const known = PI_TOOLS[nativeName];
  if (known) return { name: known[0], input: known[1](asInput(input)) };
  return { name: nativeName, input: asInput(input) };
}
