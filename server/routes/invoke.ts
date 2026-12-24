import { parseHardenedJsonRequest, parseOrCreateTraceparent } from '@c2pig/lab-runtime';
import { buildAgentContent, buildDecisionEvent, emitDecisionEvent, exportAgentContent } from '../../services/telemetry/decisionEvent.ts';
import {
  AGENT_ACTIONS,
  AGENT_USERS,
  type AgentActionId,
  type AgentUserId,
  type InvokeActionResponse
} from '../../src/contracts/agenticAiContract.ts';
import {
  executeAgentActionVia7Planes,
  type AgentRuntimeEnv
} from '../../services/agent-runtime/orchestrator.ts';
import {
  GATEWAY_UNAVAILABLE_CODE,
  GatewayUnavailableError
} from '../../services/agent-runtime/gatewayErrors.ts';
import { loadSessionState, saveSessionState } from '../engine/gatewayEngine.ts';

export async function onRequestPost({
  request,
  env
}: {
  request: Request;
  env: AgentRuntimeEnv;
}): Promise<Response> {
  const parsed = await parseHardenedJsonRequest(request, { requireSessionId: true });
  if (!parsed.ok) {
    return parsed.response;
  }

  const userId = String(parsed.body.userId || '').trim() as AgentUserId;
  const rawActionId = typeof parsed.body.actionId === 'string' ? parsed.body.actionId.trim() : '';
  const prompt = typeof parsed.body.prompt === 'string' ? parsed.body.prompt.trim().slice(0, 500) : '';
  const serverId =
    typeof parsed.body.serverId === 'string' && parsed.body.serverId.trim().length > 0
      ? parsed.body.serverId.trim()
      : undefined;

  if (!(userId in AGENT_USERS)) {
    return Response.json({ error: 'INVALID_USER_ID', userId }, { status: 400 });
  }

  const actionId = rawActionId ? (rawActionId as AgentActionId) : undefined;
  if (actionId && !AGENT_ACTIONS.some((a) => a.id === actionId)) {
    return Response.json({ error: 'INVALID_ACTION_ID', actionId }, { status: 400 });
  }
  if (!actionId && !prompt) {
    return Response.json({ error: 'MISSING_ACTION_OR_PROMPT' }, { status: 400 });
  }

  const trace = parseOrCreateTraceparent(request.headers.get('traceparent'));
  const state = await loadSessionState(env.STATE_KV, parsed.sessionId);
  let result: InvokeActionResponse;
  try {
    result = await executeAgentActionVia7Planes({
      state,
      userId,
      actionId,
      prompt: prompt || undefined,
      serverId,
      traceparent: trace.traceparent,
      env,
      kv: env.STATE_KV
    });
  } catch (err) {
    if (!(err instanceof GatewayUnavailableError)) throw err;
    console.warn(`invoke: ${GATEWAY_UNAVAILABLE_CODE} (${err.cause instanceof Error ? err.cause.name : String(err.cause)})`);
    return Response.json(
      { error: GATEWAY_UNAVAILABLE_CODE, message: err.message },
      { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '5', traceparent: trace.traceparent } }
    );
  }
  await saveSessionState(env.STATE_KV, result.state);

  await emitDecisionEvent(
    buildDecisionEvent({ type: 'agent.invoke', system: 'agentic-ai', action: String(actionId ?? 'custom_chat_prompt'), sessionId: parsed.sessionId, traceparent: trace.traceparent, httpStatus: result.httpStatus, outcomeCode: String((result as { outcomeCode?: string }).outcomeCode ?? 'OK') }),
    typeof process !== 'undefined' ? process.env : {}
  );
  {
    const r = result as { httpStatus: number; outcomeCode?: string; userPrompt?: string; assistantReply?: string; message?: string; payload?: unknown };
    await exportAgentContent(
      buildAgentContent({ sessionId: parsed.sessionId, traceparent: trace.traceparent, actorUser: String(userId), action: String(actionId ?? 'custom_chat_prompt'), httpStatus: r.httpStatus, outcomeCode: String(r.outcomeCode ?? 'OK'), prompt: r.userPrompt ?? (prompt || undefined), response: r.assistantReply ?? r.message, toolResult: r.payload }),
      typeof process !== 'undefined' ? process.env : {}
    );
  }
  return Response.json(result, {
    status: result.httpStatus,
    headers: {
      'Cache-Control': 'no-store',
      traceparent: trace.traceparent
    }
  });
}
