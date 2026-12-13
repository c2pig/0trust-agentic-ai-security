import {
  type BaseCloudRunEnv,
  parseHardenedJsonRequest,
  parseOrCreateTraceparent
} from '@c2pig/lab-runtime';
import { verifyRouterAuth } from '@c2pig/lab-runtime/routerToken';
import {
  AGENT_ACTIONS,
  AGENT_USERS,
  MCP_TOOL_REGISTRY,
  type AgentActionId,
  type AgentUserId,
  type McpToolName
} from '../../../src/contracts/agenticAiContract.ts';
import {
  invokeAgentAction,
  loadSessionState,
  saveSessionState,
  updateKillSwitch
} from '../../../server/engine/gatewayEngine.ts';
import { onRequestPost as policyPost } from '../../../server/routes/policy.ts';
import { onRequestPost as resetPost } from '../../../server/routes/reset.ts';
import { onRequestGet as stateGet } from '../../../server/routes/state.ts';

/**
 * Cloudflare Pages Functions deterministic fallback adapter (used ONLY when
 * CLOUD_RUN_ORIGIN_AGENTIC_AI is unset). Stays Workers-safe with zero Node fs imports.
 */
export async function onRequest(context: {
  request: Request;
  env: BaseCloudRunEnv;
}): Promise<Response> {
  const { request, env } = context;
  if (env.ENVIRONMENT === 'production' || Boolean(env.LAB_ROUTER_SECRET) || Boolean(env.ROUTER_JWKS_URL)) {
    const auth = await verifyRouterAuth({
      headers: request.headers,
      labSlug: 'agentic-ai',
      expectedSecret: env.LAB_ROUTER_SECRET,
      jwksUrl: env.ROUTER_JWKS_URL,
      expectedIssuer: env.ROUTER_TOKEN_ISSUER
    });
    if (!auth.ok) {
      return Response.json({ error: 'FORBIDDEN_DIRECT_ORIGIN' }, { status: 403 });
    }
  }
  const pathname = new URL(request.url).pathname.replace(/\/+$/, '');

  if (pathname === '/api/agentic-ai/state' && request.method === 'GET') {
    return stateGet({ request, env });
  }
  if (pathname === '/api/agentic-ai/invoke' && request.method === 'POST') {
    const parsed = await parseHardenedJsonRequest(request, { requireSessionId: true });
    if (!parsed.ok) return parsed.response;
    const userId = String(parsed.body.userId || '').trim() as AgentUserId;
    const actionId = String(parsed.body.actionId || '').trim() as AgentActionId;
    if (!(userId in AGENT_USERS)) {
      return Response.json({ error: 'INVALID_USER_ID', userId }, { status: 400 });
    }
    if (!AGENT_ACTIONS.some((a) => a.id === actionId)) {
      return Response.json({ error: 'INVALID_ACTION_ID', actionId }, { status: 400 });
    }
    const trace = parseOrCreateTraceparent(request.headers.get('traceparent'));
    const state = await loadSessionState(env.STATE_KV, parsed.sessionId);
    const result = invokeAgentAction(state, { userId, actionId }, trace.traceparent);
    await saveSessionState(env.STATE_KV, result.state);
    return Response.json(result, {
      status: result.httpStatus,
      headers: { 'Cache-Control': 'no-store', traceparent: trace.traceparent }
    });
  }
  if (pathname === '/api/agentic-ai/policy' && request.method === 'POST') {
    return policyPost({ request, env });
  }
  if (pathname === '/api/agentic-ai/kill-switch' && request.method === 'POST') {
    const parsed = await parseHardenedJsonRequest(request, { requireSessionId: true });
    if (!parsed.ok) return parsed.response;
    const level = Number(parsed.body.level);
    const active = parsed.body.active;
    if (![1, 2, 3].includes(level) || typeof active !== 'boolean') {
      return Response.json({ error: 'INVALID_KILL_SWITCH_PAYLOAD' }, { status: 400 });
    }
    const toolName = typeof parsed.body.toolName === 'string' ? (parsed.body.toolName as McpToolName) : undefined;
    const userId = typeof parsed.body.userId === 'string' ? (parsed.body.userId as AgentUserId) : undefined;
    if (level === 1 && (!toolName || !(toolName in MCP_TOOL_REGISTRY))) {
      return Response.json({ error: 'INVALID_TOOL_NAME' }, { status: 400 });
    }
    if (level === 2 && (!userId || !(userId in AGENT_USERS))) {
      return Response.json({ error: 'INVALID_USER_ID' }, { status: 400 });
    }
    const state = await loadSessionState(env.STATE_KV, parsed.sessionId);
    const nextState = updateKillSwitch(state, { level: level as 1 | 2 | 3, toolName, userId, active });
    await saveSessionState(env.STATE_KV, nextState);
    return Response.json(nextState, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  }
  if (pathname === '/api/agentic-ai/reset' && request.method === 'POST') {
    return resetPost({ request, env });
  }

  return Response.json({ error: 'NOT_FOUND', path: pathname }, { status: 404 });
}
