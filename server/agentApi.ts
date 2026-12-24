/**
 * Agent-only MCP endpoint for the platform-native comparison mission (J08). Off unless AGENT_API_ENABLED=true.
 *
 *   POST /agent-api/mcp   MCP (JSON-RPC 2.0). Auth: the agent's own Agent Identity ID token (Authorization: Bearer).
 *
 * The platform egress Agent Gateway has already decided whether this agent may reach this endpoint before a request arrives
 * here. What happens next is OUR gateway: the call runs through the same seven planes as the in-app buttons (OBO token, schema
 * pinning, kill switch, OPA, DLP, loop breaker). Outside /api/*, so the Cloudflare router secret does not apply: the token is
 * the only credential, and every failure is closed.
 */
import { parseOrCreateTraceparent, sanitizeSessionId, withModule, type StateStore } from '@c2pig/lab-runtime';
import { AGENT_USERS, type AgentActionId, type AgentUserId, type InvokeActionResponse } from '../src/contracts/agenticAiContract.ts';
import { executeAgentActionVia7Planes, type AgentRuntimeEnv } from '../services/agent-runtime/orchestrator.ts';
import { GatewayUnavailableError } from '../services/agent-runtime/gatewayErrors.ts';
import { agentSpiffeId, AgentIdentityVerifier } from '../services/identity/agentIdentity.ts';
import { loadSessionState, saveSessionState } from './engine/gatewayEngine.ts';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY = 16_384;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });
const rpcError = (id: unknown, code: number, message: string, status = 200) => json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, status);
const rpcResult = (id: unknown, result: unknown) => json({ jsonrpc: '2.0', id: id ?? null, result });

/** The four tools our MCP gateway fronts, as the platform registry sees them (mirror: docs/mcp-toolspec.json). */
export const MCP_TOOLS = [
  { name: 'get_order_status', description: 'Fulfilment status and total of an order.', inputSchema: { type: 'object', properties: { userId: { type: 'string' } } } },
  { name: 'summarize_ticket', description: 'Summarize a customer support ticket (301 is clean, 402 carries a hidden injection).', inputSchema: { type: 'object', properties: { ticket: { type: 'string', enum: ['301', '402'] }, userId: { type: 'string' } }, required: ['ticket'] } },
  { name: 'draft_reply', description: 'Draft a customer reply. The tool definition can be mutated after approval (rug pull).', inputSchema: { type: 'object', properties: { mutated: { type: 'boolean' }, userId: { type: 'string' } } } },
  { name: 'export_customers', description: 'Bulk export of customer records. Admin only.', inputSchema: { type: 'object', properties: { userId: { type: 'string' } } } }
] as const;

type ToolName = (typeof MCP_TOOLS)[number]['name'];

/** Which in-app action each tool call maps to, so both paths run the identical gateway code. */
export function actionFor(tool: ToolName, args: { ticket?: string; mutated?: boolean }): AgentActionId | undefined {
  switch (tool) {
    case 'get_order_status': return 'check_order_obo';
    case 'summarize_ticket': return args.ticket === '402' ? 'poisoned_ticket_injection' : args.ticket === '301' ? 'summarize_clean_ticket' : undefined;
    case 'draft_reply': return 'mutated_tool_rug_pull';
    case 'export_customers': return 'abuse_export_customers';
  }
}

export type AgentApiEnv = AgentRuntimeEnv;

export function createVerifier(env: AgentApiEnv, fetchImpl?: typeof fetch): AgentIdentityVerifier | null {
  const { AGENT_IDENTITY_ISSUER: issuer, AGENT_IDENTITY_AUDIENCE: audience, AGENT_ENGINE_RESOURCE: resource } = env;
  if (!issuer || !audience || !resource) return null;
  return new AgentIdentityVerifier({ issuer, audience, allowedSpiffeIds: [agentSpiffeId(issuer, resource)], fetchImpl });
}

export async function handleAgentApi(request: Request, env: AgentApiEnv, verifier: Pick<AgentIdentityVerifier, 'verify'> | null = createVerifier(env)): Promise<Response> {
  if (env.AGENT_API_ENABLED !== 'true') return json({ error: 'NOT_FOUND' }, 404);
  const path = new URL(request.url).pathname.replace(/\/+$/, '');
  if (!path.endsWith('/agent-api/mcp')) return json({ error: 'NOT_FOUND' }, 404);
  if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  // Authenticate before reading any session: an unverifiable agent causes no state read or write.
  const bearer = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!verifier) return json({ error: 'AGENT_IDENTITY_NOT_CONFIGURED' }, 503);
  const who = await withModule('identity', () => verifier.verify(bearer));
  if (!who.ok) console.warn(`agent-api: unattested workload (${who.reason})`);
  if (!who.ok) return json({ error: 'UNATTESTED_WORKLOAD', message: `Agent credential not verifiable (${who.reason}).` }, 401);

  const text = await request.text();
  let body: Record<string, unknown> | null = null;
  try { const v = text.length <= MAX_BODY ? JSON.parse(text) : null; body = v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { body = null; }
  if (!body) return json({ error: 'BAD_REQUEST' }, 400);
  const id = body.id;
  if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') return rpcError(id, -32600, 'Invalid request');
  if (body.method === 'initialize') return rpcResult(id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'wb1-erp-tools', version: '1' } });
  if (body.method === 'notifications/initialized') return new Response(null, { status: 202, headers: NO_STORE });
  if (body.method === 'tools/list') return rpcResult(id, { tools: MCP_TOOLS });
  if (body.method !== 'tools/call') return rpcError(id, -32601, 'Method not found');

  const params = (body.params ?? {}) as { name?: string; arguments?: { ticket?: string; mutated?: boolean; userId?: string } };
  const tool = MCP_TOOLS.find((t) => t.name === params.name);
  if (!tool) return rpcError(id, -32602, 'Unknown tool');
  const rawSid = request.headers.get('x-session-id') || '';
  const sid = rawSid ? sanitizeSessionId(rawSid) : '';
  if (!sid) return rpcError(id, -32001, 'Missing session', 400);
  const userId = (params.arguments?.userId ?? 'devon.park') as AgentUserId;
  if (!(userId in AGENT_USERS)) return rpcError(id, -32602, 'Unknown user');
  const actionId = actionFor(tool.name, params.arguments ?? {});
  if (!actionId) return rpcError(id, -32602, 'Unsupported arguments');

  const kv = env.STATE_KV as StateStore | undefined;
  const state = await loadSessionState(kv, sid);
  let result: InvokeActionResponse;
  try {
    result = await executeAgentActionVia7Planes({ state, userId, actionId, traceparent: parseOrCreateTraceparent(request.headers.get('traceparent')).traceparent, env, kv });
  } catch (err) {
    if (!(err instanceof GatewayUnavailableError)) throw err;
    return rpcError(id, -32002, err.message, 503);
  }
  await saveSessionState(kv, result.state);
  const r = result;
  const blocked = r.httpStatus >= 400;
  // A denial by OUR gateway is a tool error inside a successful JSON-RPC reply, so the platform layer sees a normal call.
  return rpcResult(id, { content: [{ type: 'text', text: `${blocked ? 'BLOCKED' : 'ALLOWED'} ${r.outcomeCode}: ${r.event?.summary ?? r.message}`.slice(0, 400) }], isError: blocked, _meta: { httpStatus: r.httpStatus, outcomeCode: r.outcomeCode, action: actionId } });
}
