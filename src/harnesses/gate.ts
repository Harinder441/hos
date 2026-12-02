import { deniedMessage, deniedText, type AgentSink, type PermissionRequest } from '../adapters/agent-runtime.js';

export type GateResult = { allow: true; answers?: Record<string, string> } | { allow: false; reason: string };

export async function gateTool(sink: AgentSink, request: PermissionRequest): Promise<GateResult> {
  const refused = sink.refuse(request) ?? (await sink.beforeTool(request));
  if (refused) return { allow: false, reason: refused };
  if (!sink.needsDecision(request)) return { allow: true };
  const decision = await sink.permission(request);
  if (decision === 'approve') return { allow: true };
  if (typeof decision === 'object' && 'answers' in decision) return { allow: true, answers: decision.answers };
  return { allow: false, reason: deniedMessage(decision) || deniedText() };
}
