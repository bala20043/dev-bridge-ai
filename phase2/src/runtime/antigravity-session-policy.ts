import { DevBridgeDomainError } from '../communication/schemas.js';

// Only these local messages may reach the UI. No provider output, account
// name, tool description, project path or permission payload is forwarded.
const messages = {
  AGY_OAUTH_UNVERIFIED: 'Google OAuth login could not be confirmed.',
  AGY_INIT_INVALID: 'Antigravity did not confirm a fresh session in the isolated folder.',
  AGY_TOOL_LIST_INVALID: 'Antigravity did not report a valid tool list. No project text was sent.',
  AGY_TOOLS_ADVERTISED: 'Antigravity did not confirm a tool-free session. No project text was sent.',
  AGY_PERMISSION_MODE: 'Antigravity did not confirm the requested permission mode. No project text was sent.',
  AGY_SESSION_CHANGED: 'Antigravity returned a response from a different or unidentified conversation.',
  AGY_UNEXPECTED_ACTION: 'Antigravity reported an unexpected action. The proposal was discarded.',
  AGY_INVALID_RESPONSE: 'Antigravity did not return a valid proposal for this session.'
};

export class AntigravitySessionError extends DevBridgeDomainError {
  constructor(reason: keyof typeof messages, count?: number) {
    const counted = reason === 'AGY_TOOLS_ADVERTISED' && count !== undefined;
    super('SECURE_PROVIDER_EXECUTION_UNAVAILABLE',
      (counted ? 'Google sign-in verified. Antigravity advertised ' + count + (count === 1 ? ' tool. ' : ' tools. ') : '') +
        messages[reason], counted ? { reason, toolCount: count } : { reason });
  }
}

type Frame = Record<string, unknown>;
const object = (x: unknown): x is Frame => x !== null && typeof x === 'object' && !Array.isArray(x);
const action = (frame: Frame) => [
  'tool_name','tool_info','tool_call','tool_calls','tool_use','subagent_info',
  'permission_request','request_permission','function_call','command_execution'
].some(field => frame[field] != null);

function hasAction(frame: Frame): boolean {
  if (action(frame)) return true;
  for (const value of [frame.message, frame.step_update, frame.result, frame.init, frame.usage]) {
    if (!object(value)) continue;
    if (action(value) || value.error != null || value.role === 'tool') return true;
    if (Array.isArray(value.content) && value.content.some(item =>
      !object(item) || item.type !== 'text' || action(item))) return true;
  }
  return false;
}

// An empty catalog is necessary for this protocol. Never infer effective
// denial from the number of entries, an "enabled" bit or a model's answer.
export function checkAntigravityInit(frame: Frame, agent: string, matchesCwd: (value: unknown) => boolean): string {
  const init = frame.init;
  if (frame.event !== 'init' || frame.error != null || !object(init) ||
      init.agent !== agent || !matchesCwd(init.cwd) || hasAction(frame)) {
    throw new AntigravitySessionError('AGY_INIT_INVALID');
  }
  if (!Array.isArray(init.tools)) throw new AntigravitySessionError('AGY_TOOL_LIST_INVALID');
  if (init.tools.length !== 0) throw new AntigravitySessionError('AGY_TOOLS_ADVERTISED', init.tools.length);
  if (init.permission_mode !== 'request-review') throw new AntigravitySessionError('AGY_PERMISSION_MODE');
  const id = frame.conversation_id;
  if (typeof id !== 'string' || !id.trim() || id.length > 256 ||
      (init.conversation_id !== undefined && init.conversation_id !== id)) {
    throw new AntigravitySessionError('AGY_INIT_INVALID');
  }
  return id;
}

// A result must positively identify this exact conversation. Optional
// progress events may omit the ID, but may never change it.
export function checkAntigravityResponse(frame: Frame, conversation: string): Frame | undefined {
  if (!conversation || frame.error != null || frame.event === 'error') {
    throw new AntigravitySessionError('AGY_INVALID_RESPONSE');
  }
  if (hasAction(frame)) throw new AntigravitySessionError('AGY_UNEXPECTED_ACTION');
  const event = frame.event;
  if (event !== 'result' && event !== 'step_update' && event !== 'message' && event !== 'usage') {
    throw new AntigravitySessionError('AGY_UNEXPECTED_ACTION');
  }
  const payload = frame[event];
  if (!object(payload)) throw new AntigravitySessionError('AGY_INVALID_RESPONSE');
  if ([frame.conversation_id, payload.conversation_id].some(id => id !== undefined && id !== conversation) ||
      (event === 'result' && payload.conversation_id !== conversation && frame.conversation_id !== conversation)) {
    throw new AntigravitySessionError('AGY_SESSION_CHANGED');
  }
  if (event === 'step_update' && (typeof payload.step_type !== 'string' ||
      !['user_input','agent_response','checkpoint'].includes(payload.step_type))) {
    throw new AntigravitySessionError('AGY_UNEXPECTED_ACTION');
  }
  if (event !== 'result') return;
  if (payload.status !== 'SUCCESS' || !object(payload.structured_output)) {
    throw new AntigravitySessionError('AGY_INVALID_RESPONSE');
  }
  return payload.structured_output;
}
